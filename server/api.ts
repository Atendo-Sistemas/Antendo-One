import { Router, Request, Response, NextFunction } from 'express';
import { rateLimit } from 'express-rate-limit';
import { requestIpFrom } from './clientIp';
import { db, PUBLIC_DEMO_TENANT_ID, PUBLIC_DEMO_PRIMARY_USER_ID, encryptMfaSecret, decryptMfaSecret } from './db';
import { generateTotpSecret, totpProvisioningUri, verifyTotpCode } from './totp';
import { sqlAdapter } from './db/sqlAdapter';
import { runWithTenantDbContext } from './db/sqlAdapter';
import webpush from 'web-push';
import nodemailer from 'nodemailer';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import fs from 'fs';
import path from 'path';
import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { buildAtendoCrmCreateTenantRequest, externalTenantIdFromResponse } from './atendoCrmProvisioning';
import { sanitizeServerHtml } from './sanitizeHtml';
import { APP_VERSION } from '../src/version';
import { TRIAL_DAYS, canonicalPlan, cyclePrice, isPlanId, planLimitsFor, DEFAULT_NOTIFICATION_MODULE } from '../src/plans';
import { isValidCnpj, isValidCpf } from '../src/utils/documents';
import {
  User,
  FreightStatus,
  Freight,
  Tenant,
  Driver,
  Vehicle,
  FormDefinition,
  FormField,
  FormFieldType,
  FormResponse,
  UserRole,
  WhatsAppConfig,
  WhatsAppConnectionStatus,
  TripExpenseReport,
  TripExpenseItem,
  WebPage,
  BlogPost,
  DriverCompanyLink,
  FreightInterest,
  CompanyVehicle,
  PublicFreightSummary,
  NotificationModuleConfig,
  NotificationModulePlan,
  NotificationBillingStatus,
  NotificationModuleStatus,
  NotificationTemplate,
  BackupNotificationConfig,
  BackupStatusResponse,
  LegalDocumentVersion,
  ReportTemplateType,
  TenantReportTemplate,
  CompanyStop,
  LodgingPartner,
  Client,
  FreightAlertConfig,
  AdBanner,
  AdBannerFormat,
  AdBannerPlacement
} from '../src/types';


const JWT_SECRET = process.env.JWT_SECRET || (process.env.NODE_ENV !== 'production' ? 'dev_insecure_secret_for_local_testing' : undefined);
if (!JWT_SECRET) {
  console.error('FATAL ERROR: JWT_SECRET environment variable is missing or insecure.');
  process.exit(1);
}
const SAFE_JWT_SECRET = JWT_SECRET;

export const requestIp = (req: Request) => requestIpFrom(req as any);

const auditAuthFailure = (req: AuthenticatedRequest, action: string, email?: unknown, details = 'Falha de autenticação.') => {
  const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase().slice(0, 254) : '';
  db.addAuditLog({ ip: requestIp(req), tenantId: undefined, userId: 'anonymous', userName: normalizedEmail ? `email:${normalizedEmail}` : 'anonymous', userRole: 'USUARIO', action, entity: 'Auth', entityId: normalizedEmail || 'unknown', details });
};
export const apiRouter = Router();

const BACKUP_CONTROL_DIR = process.env.BACKUP_CONTROL_DIR || '/var/lib/elolog-backup';
const BACKUP_STATUS_FILE = process.env.BACKUP_STATUS_FILE || path.join(BACKUP_CONTROL_DIR, 'status.json');
const BACKUP_REQUEST_DIR = process.env.BACKUP_REQUEST_DIR || path.join(BACKUP_CONTROL_DIR, 'requests');
const BACKUP_EVENT_SECRET_FILE = process.env.BACKUP_EVENT_SECRET_FILE || '/run/secrets/elolog_backup_event_secret';
const BACKUP_EVENT_MAX_SKEW_MS = 10 * 60 * 1000;
const BACKUP_STATE_VALUES = new Set(['SUCCESS', 'ERROR', 'RUNNING', 'UNKNOWN', 'UNAVAILABLE']);
const BACKUP_ITEM_STATUS_VALUES = new Set(['SUCCESS', 'ERROR', 'RUNNING', 'UNKNOWN']);

const defaultBackupNotificationConfig = (): BackupNotificationConfig => ({
  enabled: true,
  whatsappEnabled: false,
  whatsappPhone: '',
  notifyOnFailure: true,
  notifyOnSuccess: false
});

const backupNotificationConfig = (): BackupNotificationConfig => ({
  ...defaultBackupNotificationConfig(),
  ...(db.saasGlobalConfig.backupNotifications || {})
});

const maskBackupPhone = (phone: string): string => {
  const digits = String(phone || '').replace(/\D/g, '');
  if (!digits) return '';
  return `${digits.slice(0, 4)}******${digits.slice(-2)}`;
};

const safeBackupNotifications = () => {
  const config = backupNotificationConfig();
  return {
    enabled: config.enabled,
    whatsappEnabled: config.whatsappEnabled,
    whatsappPhone: config.whatsappPhone ? '********' : '',
    whatsappPhoneMasked: maskBackupPhone(config.whatsappPhone),
    notifyOnFailure: config.notifyOnFailure,
    notifyOnSuccess: config.notifyOnSuccess,
    updatedAt: config.updatedAt
  };
};

const isSafeBackupName = (value: unknown): boolean => /^[A-Za-z0-9._-]{1,100}$/.test(String(value || ''));
const isSafeRunId = (value: unknown): boolean => /^[A-Za-z0-9._-]{1,100}$/.test(String(value || ''));
const normalizeBackupPhone = (value: unknown): string => {
  const digits = String(value || '').replace(/\D/g, '');
  if (!digits) return '';
  const candidate = digits.length === 10 || digits.length === 11 ? `55${digits}` : digits;
  if (!/^55\d{10,11}$/.test(candidate)) throw new Error('Informe um WhatsApp brasileiro válido com DDD.');
  return candidate;
};

const backupNotificationConfigFromInput = (input: any, current?: BackupNotificationConfig): BackupNotificationConfig => {
  const base = { ...defaultBackupNotificationConfig(), ...(current || {}) };
  const rawPhone = input?.whatsappPhone === '********' ? base.whatsappPhone : input?.whatsappPhone;
  return {
    enabled: input?.enabled === undefined ? base.enabled : Boolean(input.enabled),
    whatsappEnabled: input?.whatsappEnabled === undefined ? base.whatsappEnabled : Boolean(input.whatsappEnabled),
    whatsappPhone: rawPhone === undefined ? base.whatsappPhone : normalizeBackupPhone(rawPhone),
    notifyOnFailure: input?.notifyOnFailure === undefined ? base.notifyOnFailure : Boolean(input.notifyOnFailure),
    notifyOnSuccess: input?.notifyOnSuccess === undefined ? base.notifyOnSuccess : Boolean(input.notifyOnSuccess),
    updatedAt: new Date().toISOString()
  };
};

const readBackupStatus = async (): Promise<BackupStatusResponse> => {
  const notifications = safeBackupNotifications();
  const unavailable: BackupStatusResponse = {
    configured: false,
    state: 'UNAVAILABLE',
    lastSuccessAt: null,
    lastErrorAt: null,
    lastErrorMessage: 'O monitor de backup ainda não está disponível neste processo.',
    backups: [],
    manualRequestPending: false,
    retention: Number(process.env.ELOLOG_BACKUP_RETENTION || 3),
    schedule: 'Diário às 03:00 (America/Sao_Paulo)',
    notifications: {
      enabled: notifications.enabled,
      whatsappEnabled: notifications.whatsappEnabled,
      whatsappPhoneMasked: notifications.whatsappPhoneMasked,
      notifyOnFailure: notifications.notifyOnFailure,
      notifyOnSuccess: notifications.notifyOnSuccess
    }
  };
  try {
    const raw = await fs.promises.readFile(BACKUP_STATUS_FILE, 'utf8');
    const parsed = JSON.parse(raw) as any;
    const state = BACKUP_STATE_VALUES.has(parsed?.state) ? parsed.state : 'UNKNOWN';
    const backups = Array.isArray(parsed?.backups) ? parsed.backups.filter((item: any) => isSafeBackupName(item?.name)).slice(0, 3).map((item: any) => ({
      name: String(item.name),
      generatedAt: typeof item.generatedAt === 'string' ? item.generatedAt : null,
      sizeBytes: Number.isFinite(Number(item.sizeBytes)) ? Math.max(0, Number(item.sizeBytes)) : 0,
      verified: item.verified === true,
      status: BACKUP_ITEM_STATUS_VALUES.has(item.status) ? item.status : 'UNKNOWN'
    })) : [];
    let manualRequestPending = parsed?.manualRequestPending === true;
    try {
      const requests = await fs.promises.readdir(BACKUP_REQUEST_DIR);
      manualRequestPending = requests.some(name => /^manual-[A-Za-z0-9-]+\.request$/.test(name));
    } catch {
      // The request directory is optional until the host bridge is mounted.
    }
    return {
      configured: true,
      state,
      lastSuccessAt: typeof parsed?.lastSuccessAt === 'string' ? parsed.lastSuccessAt : null,
      lastErrorAt: typeof parsed?.lastErrorAt === 'string' ? parsed.lastErrorAt : null,
      lastErrorMessage: typeof parsed?.lastErrorMessage === 'string' ? parsed.lastErrorMessage.slice(0, 180) : null,
      backups,
      manualRequestPending,
      retention: Number.isInteger(Number(parsed?.retention)) ? Math.max(1, Number(parsed.retention)) : 3,
      schedule: typeof parsed?.schedule === 'string' ? parsed.schedule.slice(0, 100) : unavailable.schedule,
      notifications: unavailable.notifications
    };
  } catch (error: any) {
    if (error?.code !== 'ENOENT') return { ...unavailable, state: 'UNKNOWN', lastErrorMessage: 'Não foi possível ler o status do monitor de backup.' };
    return unavailable;
  }
};

const publicVapidKey = process.env.VAPID_PUBLIC_KEY;
const privateVapidKey = process.env.VAPID_PRIVATE_KEY;

if (publicVapidKey && privateVapidKey) {
  try {
    webpush.setVapidDetails(
      'mailto:contato@portaldefretes.com.br',
      publicVapidKey,
      privateVapidKey
    );
  } catch (e) {
    console.warn('VAPID setup warning:', e);
  }
} else {
  console.warn('VAPID keys are not configured; push notifications are disabled.');
}

let fcmAccessCache: { token: string; expiresAt: number } | null = null;
function fcmServiceAccount(): { project_id: string; client_email: string; private_key: string } | null {
  const raw = process.env.FCM_SERVICE_ACCOUNT_JSON;
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed?.project_id && parsed?.client_email && parsed?.private_key ? parsed : null;
  } catch { return null; }
}
async function fcmAccessToken(account: { client_email: string; private_key: string }): Promise<string> {
  if (fcmAccessCache && fcmAccessCache.expiresAt > Date.now() + 60_000) return fcmAccessCache.token;
  const assertion = jwt.sign({ scope: 'https://www.googleapis.com/auth/firebase.messaging' }, account.private_key, { algorithm: 'RS256', issuer: account.client_email, audience: 'https://oauth2.googleapis.com/token', expiresIn: 3600 });
  const response = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }) });
  if (!response.ok) throw Object.assign(new Error('FCM auth failed'), { statusCode: response.status });
  const data: any = await response.json();
  fcmAccessCache = { token: String(data.access_token), expiresAt: Date.now() + Number(data.expires_in || 3600) * 1000 };
  return fcmAccessCache.token;
}

export async function sendPushNotificationToUsers(recipients: User[], payload: any): Promise<{ sent: number; removed: number }> {
  const allowedRecipients = new Set(
    recipients.filter(user => Boolean(user?.id)).map(user => `${user.id}:${user.tenantId || ''}`)
  );
  const subs = (db as any).pushSubscriptions || [];
  if (!publicVapidKey || !privateVapidKey) {
    const hasExpoToken = subs.some((item: any) => (item?.kind === 'expo' || item?.kind === 'fcm') && allowedRecipients.has(`${String(item?.userId || '')}:${String(item?.tenantId || '')}`));
    if (!hasExpoToken) return { sent: 0, removed: 0 };
  }
  let sent = 0;
  let removed = 0;
  for (let i = subs.length - 1; i >= 0; i--) {
    const sub = subs[i];
    const subscriptionKey = `${String(sub?.userId || '')}:${String(sub?.tenantId || '')}`;
    if (!allowedRecipients.has(subscriptionKey)) continue;
    try {
      if (sub?.kind === 'expo') {
        const expoResponse = await fetch('https://exp.host/--/api/v2/push/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ to: sub.token, title: payload.title, body: payload.body, data: { url: payload.url, freightId: payload.freightId }, sound: 'default', channelId: 'fretes' })
        });
        if (!expoResponse.ok) throw Object.assign(new Error('Expo Push delivery failed'), { statusCode: expoResponse.status });
      } else if (sub?.kind === 'fcm') {
        const account = fcmServiceAccount();
        if (!account) continue;
        const accessToken = await fcmAccessToken(account);
        const fcmResponse = await fetch(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(account.project_id)}/messages:send`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + accessToken },
          body: JSON.stringify({ message: { token: sub.token, notification: { title: String(payload.title || ''), body: String(payload.body || '') }, data: { url: String(payload.url || ''), freightId: String(payload.freightId || '') }, android: { priority: 'HIGH', notification: { channel_id: 'fretes' } } } })
        });
        if (!fcmResponse.ok) throw Object.assign(new Error('FCM delivery failed'), { statusCode: fcmResponse.status === 400 || fcmResponse.status === 404 ? 404 : fcmResponse.status });
      } else {
        if (!publicVapidKey || !privateVapidKey) continue;
        const endpointHost = (() => { try { return new URL(String(sub?.endpoint || '')).hostname; } catch { return ''; } })();
        if (!endpointHost || await hostResolvesToPrivateAddress(endpointHost)) continue;
        await webpush.sendNotification(sub, JSON.stringify(payload));
      }
      sent++;
    } catch (err: any) {
      if (err.statusCode === 404 || err.statusCode === 410) {
        subs.splice(i, 1);
        removed++;
      }
    }
  }
  return { sent, removed };
}

// Middleware to extract user from Authorization header or session demo token
interface SupportSessionRecord {
  id: string;
  actorUserId: string;
  targetUserId: string;
  expiresAt: string;
}

const SUPPORT_SESSION_TTL_MS = 30 * 60 * 1000;
const USER_SESSION_TTL_MS = 10 * 60 * 1000;
const REFRESH_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const activeSupportSessions = new Map<string, SupportSessionRecord>();
const activeRefreshFamilies = new Map<string, string>();
const ACCESS_COOKIE = 'atendo_access';
const REFRESH_COOKIE = 'atendo_refresh';
const CSRF_COOKIE = 'atendo_csrf';

function parseCookies(req: Request): Record<string, string> {
  return Object.fromEntries(String(req.headers.cookie || '').split(';').map(item => {
    const index = item.indexOf('=');
    return index > 0 ? [item.slice(0, index).trim(), decodeURIComponent(item.slice(index + 1).trim())] : ['', ''];
  }).filter(([key]) => key));
}

function setSessionCookies(res: Response, token: string, refreshToken?: string): void {
  const forwardedProto = String(res.req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const requestIsHttps = forwardedProto === 'https' || res.req.secure;
  const configuredHttps = String(process.env.APP_URL || '').startsWith('https://');
  // Secure cookies are accepted only over HTTPS. Prefer the proxy's actual
  // protocol so local HTTP and misconfigured APP_URL values do not discard the
  // login response in the browser.
  const secure = requestIsHttps || process.env.NODE_ENV === 'production' || configuredHttps;
  const base = `Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
  res.append('Set-Cookie', `${ACCESS_COOKIE}=${encodeURIComponent(token)}; Max-Age=600; ${base}`);
  if (refreshToken) res.append('Set-Cookie', `${REFRESH_COOKIE}=${encodeURIComponent(refreshToken)}; Max-Age=${Math.floor(REFRESH_TOKEN_TTL_MS / 1000)}; ${base}`);
  // O token CSRF precisa ser legível pelo cliente para acompanhar as requisições mutáveis.
  const csrfSecure = secure ? '; Secure' : '';
  res.append('Set-Cookie', `${CSRF_COOKIE}=${encodeURIComponent(randomUUID())}; Max-Age=${Math.floor(REFRESH_TOKEN_TTL_MS / 1000)}; Path=/; SameSite=Lax${csrfSecure}`);
}

// Native beta clients cannot depend on browser cookie persistence. Tokens are
// returned only for the explicitly identified Atendo One Motorista client.
const isAtendoMotoristaMobileClient = (req: Request) => String(req.headers['x-atendo-client'] || '').trim() === 'atendo-one-motorista-beta';
const sessionResponseForClient = (req: Request, user: User, token: string, refreshToken?: string) => ({
  ...getSessionDataForUser(user),
  ...(isAtendoMotoristaMobileClient(req) ? { accessToken: token, refreshToken } : {})
});

function clearSessionCookies(res: Response): void {
  const forwardedProto = String(res.req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const secure = forwardedProto === 'https' || res.req.secure || process.env.NODE_ENV === 'production' || String(process.env.APP_URL || '').startsWith('https://');
  const suffix = secure ? '; Secure' : '';
  res.append('Set-Cookie', `${ACCESS_COOKIE}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax${suffix}`);
  res.append('Set-Cookie', `${REFRESH_COOKIE}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax${suffix}`);
  res.append('Set-Cookie', `${CSRF_COOKIE}=; Max-Age=0; Path=/; SameSite=Lax${suffix}`);
}

function issueUserSession(user: User) {
  const sessionId = randomUUID();
  const expiresAt = new Date(Date.now() + USER_SESSION_TTL_MS).toISOString();
  const refreshTokenId = randomUUID();
  const refreshFamilyId = activeRefreshFamilies.get(user.id) || randomUUID();
  activeRefreshFamilies.set(user.id, refreshFamilyId);
  user.activeSessionId = sessionId;
  user.activeSessionExpiresAt = expiresAt;
  const token = jwt.sign({ userId: user.id, sid: sessionId, typ: 'access' }, SAFE_JWT_SECRET, { expiresIn: '10m' });
  const refreshToken = jwt.sign({ userId: user.id, jti: refreshTokenId, familyId: refreshFamilyId, typ: 'refresh' }, SAFE_JWT_SECRET, { expiresIn: '7d' });
  db.saveAuthToken(token, user.id, new Date(expiresAt));
  db.saveRefreshToken(refreshTokenId, user.id, refreshFamilyId, new Date(Date.now() + REFRESH_TOKEN_TTL_MS));
  void db.persistNow();
  return { token, refreshToken, expiresAt };
}

// ---- Hardening PR2 (2026-12-17): constantes nomeadas ----
export const MIN_PASSWORD_LENGTH = 8;
export const OTP_DAILY_LIMIT_PER_PHONE = 15;
export const OTP_DAILY_WINDOW_MS = 24 * 60 * 60 * 1000;
export const PUBLIC_EXPENSE_EXPIRY_MS = 30 * 24 * 60 * 60 * 1000;
export const ASAAS_WEBHOOK_EVENT_RETENTION_MS = 180 * 24 * 60 * 60 * 1000;
export const ASAAS_WEBHOOK_EVENT_MAX_RECORDS = 5000;

const otpDailySends = new Map<string, number[]>();
const otpDailyCount = (cleanPhone: string): number => {
  const cutoff = Date.now() - OTP_DAILY_WINDOW_MS;
  const kept = (otpDailySends.get(cleanPhone) || []).filter(ts => ts > cutoff);
  if (kept.length) otpDailySends.set(cleanPhone, kept); else otpDailySends.delete(cleanPhone);
  return kept.length;
};
const otpDailyLimitReached = (cleanPhone: string): boolean => otpDailyCount(cleanPhone) >= OTP_DAILY_LIMIT_PER_PHONE;
const recordOtpSend = (cleanPhone: string): void => {
  otpDailyCount(cleanPhone);
  const list = otpDailySends.get(cleanPhone) || [];
  list.push(Date.now());
  otpDailySends.set(cleanPhone, list);
  if (otpDailySends.size > 10000) {
    const cutoff = Date.now() - OTP_DAILY_WINDOW_MS;
    for (const [key, timestamps] of otpDailySends) if (!timestamps.some(ts => ts > cutoff)) otpDailySends.delete(key);
  }
};

// Revoga sessao de acesso, refresh tokens e sessoes de suporte do usuario.
// Usado ao trocar senha e ao bloquear: token antigo nao continua valido.
function revokeUserSessions(user: User): void {
  delete (user as any).activeSessionId;
  delete (user as any).activeSessionExpiresAt;
  db.revokeRefreshTokensForUser(user.id);
  activeRefreshFamilies.delete(user.id);
  for (const [sessionId, session] of activeSupportSessions) {
    if (session.targetUserId === user.id) activeSupportSessions.delete(sessionId);
  }
}

// Prestacao publica expira 30 dias apos finalizacao (aprovacao) ou, sem
// aprovacao, apos a geracao. Derivado de campos persistidos (sem migracao).
const publicExpenseExpiresAt = (report: any): number => {
  const base = Date.parse(report?.approvedAt || '') || Date.parse(report?.createdAt || '') || 0;
  const explicit = Date.parse(report?.publicExpiresAt || '');
  return explicit || (base ? base + PUBLIC_EXPENSE_EXPIRY_MS : 0);
};
const publicExpenseLinkValid = (report: any): boolean => {
  const expiresAt = publicExpenseExpiresAt(report);
  return expiresAt > 0 && expiresAt > Date.now();
};

// ---- Upload: allowlist de tipo/extensao + assinatura do conteudo ----
const UPLOAD_ALLOWLIST: Record<string, { mime: string; magic?: (bytes: Buffer) => boolean }> = {
  pdf: { mime: 'application/pdf', magic: b => b.subarray(0, 5).toString('latin1') === '%PDF-' },
  jpg: { mime: 'image/jpeg', magic: b => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  jpeg: { mime: 'image/jpeg', magic: b => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  png: { mime: 'image/png', magic: b => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  webp: { mime: 'image/webp', magic: b => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' },
  gif: { mime: 'image/gif', magic: b => ['GIF87a', 'GIF89a'].includes(b.subarray(0, 6).toString('latin1')) },
  doc: { mime: 'application/msword', magic: b => b.subarray(0, 4).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0])) },
  xls: { mime: 'application/vnd.ms-excel', magic: b => b.subarray(0, 4).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0])) },
  docx: { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', magic: b => b[0] === 0x50 && b[1] === 0x4b },
  xlsx: { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', magic: b => b[0] === 0x50 && b[1] === 0x4b },
  txt: { mime: 'text/plain' },
  csv: { mime: 'text/csv' }
};
const SAFE_IMAGE_DATA_URL = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i;
const SAFE_FILE_DATA_URL = /^data:(?:image\/(?:png|jpeg|webp|gif)|application\/pdf);base64,[A-Za-z0-9+/=\s]+$/i;
const validateUploadedFile = (file: any): { name: string; mimeType: string; dataUrl: string } | null => {
  if (!file || typeof file.name !== 'string' || typeof file.dataUrl !== 'string' || file.dataUrl.length > 8_000_000) return null;
  const name = file.name.replace(/[\\/]+/g, '_').trim().slice(0, 180);
  const extension = name.split('.').pop()?.toLowerCase() || '';
  const allowed = UPLOAD_ALLOWLIST[extension];
  if (!allowed || !name.includes('.')) return null;
  const match = file.dataUrl.match(/^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!match || match[1].toLowerCase() !== allowed.mime) return null;
  let bytes: Buffer;
  try { bytes = Buffer.from(match[2], 'base64'); } catch { return null; }
  if (!bytes.length || bytes.length > 6_000_000) return null;
  if (allowed.magic && !allowed.magic(bytes)) return null;
  if (!allowed.magic && /<\s*(?:script|html|iframe|svg)\b/i.test(bytes.subarray(0, 4096).toString('utf8'))) return null;
  return { name, mimeType: allowed.mime, dataUrl: `data:${allowed.mime};base64,${match[2].replace(/\s+/g, '')}` };
};
// Varre respostas (inclusive aninhadas do checklist) atras de data: URLs
// executaveis (html/svg/script). Fotos/assinaturas legitimas sao imagem raster.
const containsUnsafeDataUrl = (value: unknown, depth = 0): boolean => {
  if (depth > 8) return false;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^data:/i.test(trimmed)) return !SAFE_FILE_DATA_URL.test(trimmed);
    return false;
  }
  if (Array.isArray(value)) return value.some(item => containsUnsafeDataUrl(item, depth + 1));
  if (value && typeof value === 'object') return Object.values(value as Record<string, unknown>).some(item => containsUnsafeDataUrl(item, depth + 1));
  return false;
};

// ---- SSRF: host publico (literal + resolucao DNS) ----
const publicHostCheckCache = new Map<string, { expiresAt: number; blocked: boolean }>();
async function hostResolvesToPrivateAddress(hostname: string): Promise<boolean> {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (isPrivateOrLocalHostname(host)) return true;
  const cached = publicHostCheckCache.get(host);
  if (cached && cached.expiresAt > Date.now()) return cached.blocked;
  let blocked = false;
  try {
    const addresses = await dnsLookup(host, { all: true, verbatim: true });
    blocked = addresses.length === 0 || addresses.some(entry => isPrivateOrLocalHostname(entry.address));
  } catch {
    // Falha de DNS nao bloqueia cadastro de provedor legitimo (o envio falha
    // sozinho); o bloqueio e para resolucao comprovadamente privada.
    blocked = false;
  }
  if (publicHostCheckCache.size > 1000) publicHostCheckCache.clear();
  publicHostCheckCache.set(host, { expiresAt: Date.now() + 5 * 60 * 1000, blocked });
  return blocked;
}

export interface AuthenticatedRequest extends Request {
  user?: User;
  tenant?: Tenant | null;
  supportSession?: SupportSessionRecord;
  authToken?: string;
}

const TENANT_ADMIN_ROLES: UserRole[] = ['EMPRESA_SUPER_ADMIN', 'ADMIN'];
const DIRECTORY_ADMIN_ROLES: UserRole[] = ['SUPER_ADMIN', 'EMPRESA_SUPER_ADMIN', 'ADMIN'];
const TENANT_USER_ROLES: UserRole[] = ['EMPRESA_SUPER_ADMIN', 'ADMIN', 'SUPERVISOR', 'USUARIO', 'MOTORISTA'];
const canManageTenantDirectory = (user: User | undefined): boolean => Boolean(user && DIRECTORY_ADMIN_ROLES.includes(user.role));
const canAssignUserRole = (actor: User | undefined, targetRole: unknown): targetRole is UserRole => {
  if (!actor || !TENANT_USER_ROLES.includes(targetRole as UserRole) && targetRole !== 'SUPER_ADMIN') return false;
  if (targetRole === 'SUPER_ADMIN') return actor.role === 'SUPER_ADMIN';
  if (targetRole === 'EMPRESA_SUPER_ADMIN') return actor.role === 'SUPER_ADMIN';
  return DIRECTORY_ADMIN_ROLES.includes(actor.role);
};

// Hierarquia de papéis para edição/bloqueio de usuários (PR segurança 2026-12-17):
// ADMIN não altera senha/papel/status nem bloqueia dono (EMPRESA_SUPER_ADMIN)
// ou nível >= ao dele; senha de terceiro só dono da empresa ou SUPER_ADMIN.
const ROLE_RANK: Record<string, number> = { MOTORISTA: 1, USUARIO: 1, SUPERVISOR: 2, ADMIN: 3, EMPRESA_SUPER_ADMIN: 4, SUPER_ADMIN: 5 };
const roleRank = (role: unknown): number => ROLE_RANK[String(role || '')] || 0;
// Comparação de tenant nunca casa null com null: usuário global (tenantId=null,
// ex.: motorista da vitrine) não pertence a nenhuma empresa.
const sameTenantId = (a: unknown, b: unknown): boolean => Boolean(a && b && a === b);

const VALID_STATUS_TRANSITIONS: Record<FreightStatus, FreightStatus[]> = {
  RASCUNHO: ['AGUARDANDO_APROVACAO', 'CANCELADO'],
  AGUARDANDO_APROVACAO: ['APROVADO', 'CANCELADO'],
  APROVADO: ['PUBLICADO', 'CANCELADO'],
  PUBLICADO: ['DISPONIVEL', 'RESERVADO', 'CANCELADO'],
  DISPONIVEL: ['RESERVADO', 'CANCELADO'],
  RESERVADO: ['EM_COLETA', 'DISPONIVEL', 'CANCELADO'],
  EM_COLETA: ['COLETADO', 'CANCELADO'],
  COLETADO: ['EM_TRANSITO', 'CANCELADO'],
  EM_TRANSITO: ['ENTREGUE', 'CANCELADO'],
  ENTREGUE: ['FINALIZADO', 'CANCELADO'],
  FINALIZADO: [],
  CANCELADO: []
};

// Auth / Identity Middleware
export function authMiddleware(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  const cookies = parseCookies(req);
  const authHeader = req.headers.authorization;
  const cookieToken = cookies[ACCESS_COOKIE];
  const suppliedToken = cookieToken || (authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : '');
  const path = req.path;

  // Explicit public / unauthenticated routes
  const publicPaths = [
    '/auth/login',
    '/auth/refresh',
    '/auth/request-otp',
    '/auth/verify-otp',
    '/auth/mfa/verify',
    '/auth/password-reset/request',
    '/auth/password-reset/confirm',
    '/auth/register-company',
    '/auth/verify-registration',
    '/auth/register-driver',
    '/public/drivers/register',
    '/auth/switch-demo',
    '/auth/demo-session',
    '/analytics/visit',
    '/health',
    '/public/mapbox/geocode',
    '/public/mapbox/client-config',
    '/public/cep',
    // Mapbox is called server-side and these GET endpoints return only route
    // results; keeping them public prevents a stale app session from blocking
    // address resolution and route calculation in the budget screen.
    '/mapbox/geocode',
    '/mapbox/geocode-tracking',
    '/mapbox/directions',
    '/mapbox/client-config',
    '/internal/backups/event'
  ];

  const isPublicExpensePath = req.method === 'GET' && /^\/public\/expenses\/[a-f0-9]{32,64}$/i.test(path);
  const isPublicRoute =
    publicPaths.includes(path) ||
    (req.method === 'GET' && /^\/public\/tracking\/[^/]+$/.test(path)) ||
    isPublicExpensePath ||
    (path === '/saas/config' && req.method === 'GET') ||
    (path === '/push/vapid-key' && req.method === 'GET');
  const routeExists = ((apiRouter as any).stack || []).some((layer: any) => {
    if (!layer.route || typeof layer.match !== 'function') return false;
    const methods = layer.route.methods || {};
    return Boolean(layer.match(path) && (methods[req.method.toLowerCase()] || methods._all));
  });
  if (!routeExists && !publicPaths.includes(path) && !isPublicExpensePath) {
    return res.status(404).json({ error: 'Rota não encontrada.' });
  }

  if (suppliedToken) {
    const token = suppliedToken;

    if (token) {
      // 1. Attempt JWT verification
      try {
                const decoded = jwt.verify(token, SAFE_JWT_SECRET) as {
          userId: string;
          support?: boolean;
          supportSessionId?: string;
          sid?: string;
          actorUserId?: string;
          targetUserId?: string;
        };
        const foundUser = db.users.find(u => u.id === decoded.userId);
        if (foundUser) {
          if (foundUser.status === 'BLOQUEADO' && decoded.support !== true && path !== '/auth/logout') {
            return res.status(403).json({ error: 'Sua conta está bloqueada. Entre em contato com o administrador.' });
          }
          if (decoded.support !== true && (!foundUser.activeSessionId || decoded.sid !== foundUser.activeSessionId || !foundUser.activeSessionExpiresAt || Date.parse(foundUser.activeSessionExpiresAt) <= Date.now())) {
            return res.status(401).json({ error: 'Sessão substituída, expirada ou revogada. Faça login novamente.' });
          }
          if (decoded.support === true) {
            const supportSession = decoded.supportSessionId ? activeSupportSessions.get(decoded.supportSessionId) : undefined;
            const actorUser = decoded.actorUserId ? db.users.find(u => u.id === decoded.actorUserId) : undefined;
            const validSupportSession = Boolean(
              supportSession &&
              actorUser?.role === 'SUPER_ADMIN' &&
              supportSession.actorUserId === actorUser.id &&
              supportSession.targetUserId === foundUser.id &&
              decoded.targetUserId === foundUser.id &&
              Date.parse(supportSession.expiresAt) > Date.now()
            );
            if (!validSupportSession) {
              if (decoded.supportSessionId) activeSupportSessions.delete(decoded.supportSessionId);
              return res.status(401).json({ error: 'Sessão de suporte inválida ou expirada.' });
            }
            req.supportSession = supportSession;
          }
          req.user = foundUser;
          req.authToken = token;
          if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !isPublicRoute && !isAtendoMotoristaMobileClient(req)) {
            const csrfCookie = cookies[CSRF_COOKIE] || '';
            const csrfHeader = String(req.headers['x-csrf-token'] || '');
            if (!csrfCookie || !csrfHeader || csrfCookie !== csrfHeader) return res.status(403).json({ error: 'Token CSRF ausente ou inválido.' });
          }
          req.tenant = foundUser.tenantId ? db.tenants.find(t => t.id === foundUser.tenantId) || null : null;
          return next();
        }
      } catch (err) {
        // Fall through to direct user id check
      }

      // Invalid JWTs are never accepted as user identifiers.
      // If token provided was invalid and route is not public, reject
      if (!isPublicRoute) {
        return res.status(401).json({ error: 'Token inválido ou expirado' });
      }
    }
  }

  // Allow public routes through without user
  if (isPublicRoute) {
    return next();
  }

  return res.status(401).json({ error: 'Não autenticado' });
}

// Helper to safely strip sensitive credentials before returning User object to client
export function sanitizeUser(user?: User | null): any {
  if (!user) return user;
  const { password, activeSessionId, activeSessionExpiresAt, mfaSecretEnc, mfaRecoveryCodeHashes, mfaLastUsedStep, ...safeUser } = user as any;
  safeUser.mfaEnabled = user.mfaEnabled === true;
  return safeUser;
}

function sanitizeDriver(driver?: Driver | null): any {
  if (!driver) return driver;
  const { bankName, bankAgency, bankAccount, pixKeyType, pixKey, notes, currentLocation, registrationPendingVerification, directoryConsentPending, ...safeDriver } = driver as any;
  return safeDriver;
}

// Sem vínculo aprovado com a empresa consultante, o lookup global só confirma
// a existência do cadastro: documentos e contato vão mascarados.
function sanitizeDriverLookupMasked(driver: Driver): any {
  const maskTail = (value: string) => value ? `***${String(value).replace(/\D/g, '').slice(-2)}` : '';
  return {
    id: driver.id,
    name: driver.name,
    phone: maskTail(driver.phone),
    email: '',
    cpf: maskTail(driver.cpf),
    rg: '',
    birthDate: '',
    address: '',
    zipCode: '',
    cnh: maskTail(driver.cnh),
    cnhCategory: driver.cnhCategory,
    cnhExpiresAt: '',
    city: driver.city,
    state: driver.state,
    status: driver.status,
    masked: true
  };
}

function sanitizeDriverLookup(driver: Driver): any {
  return {
    id: driver.id,
    name: driver.name,
    phone: driver.phone,
    email: driver.email,
    cpf: driver.cpf,
    rg: driver.rg,
    birthDate: driver.birthDate,
    address: driver.address,
    zipCode: driver.zipCode,
    cnh: driver.cnh,
    cnhCategory: driver.cnhCategory,
    cnhExpiresAt: driver.cnhExpiresAt,
    city: driver.city,
    state: driver.state,
    status: driver.status
  };
}

// Vínculo APROVADO é o único que libera cadastro completo do motorista para a
// empresa. Cadastro legado direto (driver.tenantId === empresa) só conta como
// aprovado quando não existe vínculo da empresa em outro estado (PENDENTE etc.).
function driverApprovedForTenant(driverId: string, tenantId: string, freightId?: string): boolean {
  if (!driverId || !tenantId) return false;
  if (db.hasDriverCompanyAccess(driverId, tenantId, false, freightId)) return true;
  const driver = db.drivers.find(item => item.id === driverId);
  if (!driver || driver.tenantId !== tenantId) return false;
  return !db.driverCompanyLinks.some(link => link.driverId === driverId && link.tenantId === tenantId && link.scope === 'EMPRESA' && link.status !== 'APROVADO');
}

function safeSupportIdentity(user: User): Pick<User, 'id' | 'name' | 'email' | 'role' | 'tenantId'> {
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    tenantId: user.tenantId
  };
}

function getSessionDataForUser(targetUser: User) {
  const targetTenant = targetUser.tenantId ? db.tenants.find(t => t.id === targetUser.tenantId) || null : null;
  let driver: Driver | undefined;
  let vehicles: Vehicle[] = [];
  if (targetUser.role === 'MOTORISTA' && targetUser.driverId) {
    driver = db.drivers.find(item => item.id === targetUser.driverId || item.userId === targetUser.id);
    if (driver) vehicles = db.vehicles.filter(vehicle => vehicle.driverId === driver!.id);
  }
  return {
    user: sanitizeUser(targetUser),
    tenant: targetTenant,
    driver,
    vehicles
  };
}

const CURRENT_LEGAL_VERSIONS = {
  terms: '2026-08-27.1',
  privacy: '2026-08-27.1'
};
const DEFAULT_FREIGHT_ALERT_CONFIG: FreightAlertConfig = {
  geographicFilterEnabled: true,
  radiusKm: 50,
  fallbackRegion: 'STATE',
  requireCurrentLocation: false,
  maxLocationAgeMinutes: 15,
  maxAccuracyMeters: 5000
};
const freightAlertConfigFor = (tenant?: Tenant | null): FreightAlertConfig => ({
  ...DEFAULT_FREIGHT_ALERT_CONFIG,
  ...(tenant?.freightAlertConfig || {})
});
const normalizeFreightAlertConfig = (input: any, current?: FreightAlertConfig): FreightAlertConfig => {
  const base = { ...DEFAULT_FREIGHT_ALERT_CONFIG, ...(current || {}) };
  const radiusKm = Number(input?.radiusKm ?? base.radiusKm);
  const maxLocationAgeMinutes = Number(input?.maxLocationAgeMinutes ?? base.maxLocationAgeMinutes);
  const maxAccuracyMeters = Number(input?.maxAccuracyMeters ?? base.maxAccuracyMeters);
  const fallbackRegion = String(input?.fallbackRegion ?? base.fallbackRegion).toUpperCase();
  if (!Number.isFinite(radiusKm) || radiusKm < 1 || radiusKm > 500) throw new Error('O raio deve estar entre 1 e 500 km.');
  if (!Number.isInteger(maxLocationAgeMinutes) || maxLocationAgeMinutes < 1 || maxLocationAgeMinutes > 1440) throw new Error('A validade da localização deve estar entre 1 e 1440 minutos.');
  if (!Number.isFinite(maxAccuracyMeters) || maxAccuracyMeters < 10 || maxAccuracyMeters > 50000) throw new Error('A precisão máxima deve estar entre 10 e 50000 metros.');
  if (!['CITY', 'STATE', 'NONE'].includes(fallbackRegion)) throw new Error('Fallback regional inválido.');
  return {
    geographicFilterEnabled: input?.geographicFilterEnabled === undefined ? base.geographicFilterEnabled : Boolean(input.geographicFilterEnabled),
    radiusKm: Math.round(radiusKm * 10) / 10,
    fallbackRegion: fallbackRegion as FreightAlertConfig['fallbackRegion'],
    requireCurrentLocation: input?.requireCurrentLocation === undefined ? base.requireCurrentLocation : Boolean(input.requireCurrentLocation),
    maxLocationAgeMinutes,
    maxAccuracyMeters: Math.round(maxAccuracyMeters),
    updatedAt: new Date().toISOString()
  };
};
const normalizeGeoText = (value: unknown): string => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toUpperCase();
const validGeoCoordinate = (lat: unknown, lng: unknown): boolean => Number.isFinite(Number(lat)) && Number.isFinite(Number(lng)) && Number(lat) >= -90 && Number(lat) <= 90 && Number(lng) >= -180 && Number(lng) <= 180;
const haversineKm = (lat1: number, lng1: number, lat2: number, lng2: number): number => {
  const toRad = (value: number) => value * Math.PI / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
};
const escapeEmailHtml = (value: string) => String(value || '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char] || char));
const interpolateNotification = (template: string, values: Record<string, any>) => String(template || '').replace(/\{([a-zA-Z0-9_]+)\}/g, (_match, key) => String(values[key] ?? ''));
const notificationTemplateFor = (eventKey: string): any => db.saasGlobalConfig.notificationTemplates?.find(template => template.eventKey === eventKey);
const LOGIN_OTP_EVENT_KEY = 'LOGIN_OTP';
const LOGIN_OTP_DEFAULT_BODY = '{nomePlataforma}: seu código de acesso é {codigo}. Válido por {validadeMinutos} minutos. Não compartilhe este código.';
const LOGIN_OTP_REQUIRED_VARIABLES = ['codigo', 'validadeMinutos'] as const;
const LOGIN_OTP_ALLOWED_VARIABLES = new Set(['nomePlataforma', 'codigo', 'validadeMinutos']);

const configuredPlatformName = (): string => {
  const configured = String(db.saasGlobalConfig.systemName || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  return configured || 'Atendo One';
};

const renderLoginOtpMessage = (code: string, validityMinutes: number, tenantId?: string | null): string => {
  const template = notificationTemplateForTenant(LOGIN_OTP_EVENT_KEY, tenantId);
  const candidate = typeof template?.whatsappBody === 'string' ? template.whatsappBody.trim() : '';
  const hasRequiredVariables = LOGIN_OTP_REQUIRED_VARIABLES.every(variable => candidate.includes(`{${variable}}`));
  const body = hasRequiredVariables && candidate ? candidate : LOGIN_OTP_DEFAULT_BODY;
  const tenant = tenantId ? db.tenants.find(item => item.id === tenantId) : undefined;
  return interpolateNotification(body, {
    nomePlataforma: configuredPlatformName(),
    nomeEmpresa: tenant?.name || '',
    empresa: tenant?.name || '',
    razaoSocial: tenant?.legalName || '',
    cnpjEmpresa: tenant?.cnpj || '',
    emailEmpresa: tenant?.email || '',
    telefoneEmpresa: tenant?.phone || '',
    cidadeEmpresa: tenant?.city || '',
    estadoEmpresa: tenant?.state || '',
    codigo: code,
    validadeMinutos: String(validityMinutes)
  }).trim();
};

// WhatsApp número próprio: incluído nos planos Profissional/Empresarial
// (tabela 2026-12-17) ou contratado como módulo avulso ativo.
const tenantOwnWhatsAppIncluded = (tenant?: Tenant | null): boolean =>
  Boolean(tenant && canonicalPlan(tenant.plan).ownWhatsAppIncluded);
const tenantOwnNumberActive = (tenantId?: string | null): boolean => {
  if (!tenantId) return false;
  const tenant = db.tenants.find(item => item.id === tenantId);
  return Boolean(tenantOwnWhatsAppIncluded(tenant)
    || (tenant?.notificationPlan === 'OWN_NUMBER' && tenant.notificationBillingStatus === 'ACTIVE'));
};

const notificationTemplateForTenant = (eventKey: string, tenantId?: string | null): NotificationTemplate | undefined => {
  const globalTemplate = notificationTemplateFor(eventKey) as NotificationTemplate | undefined;
  if (!globalTemplate || !tenantId) return globalTemplate;
  const tenantTemplate = db.tenantNotificationTemplates.get(String(tenantId))?.find(template => template.eventKey === eventKey);
  if (!tenantTemplate) return globalTemplate;
  return {
    ...globalTemplate,
    ...tenantTemplate,
    systemLocked: globalTemplate.systemLocked,
    channels: { ...globalTemplate.channels, ...tenantTemplate.channels },
    variables: [...globalTemplate.variables]
  };
};

const notificationTemplatesForTenant = (tenantId: string): Array<NotificationTemplate & { source: 'GLOBAL' | 'TENANT' }> => {
  const overrides = db.tenantNotificationTemplates.get(tenantId) || [];
  return (db.saasGlobalConfig.notificationTemplates || []).map(template => {
    const override = overrides.find(item => item.eventKey === template.eventKey);
    return {
      ...template,
      ...(override || {}),
      source: override ? 'TENANT' : 'GLOBAL',
      systemLocked: template.systemLocked,
      channels: { ...template.channels, ...(override?.channels || {}) },
      variables: [...template.variables]
    };
  });
};

const notificationValuesForTenant = (tenantId: string | null | undefined, values: Record<string, any>): Record<string, any> => {
  const tenant = tenantId ? db.tenants.find(item => item.id === tenantId) : undefined;
  return {
    ...values,
    nomePlataforma: configuredPlatformName(),
    empresa: values.empresa || tenant?.name || '',
    nomeEmpresa: values.nomeEmpresa || tenant?.name || '',
    razaoSocial: values.razaoSocial || tenant?.legalName || '',
    cnpjEmpresa: values.cnpjEmpresa || tenant?.cnpj || '',
    emailEmpresa: values.emailEmpresa || tenant?.email || '',
    telefoneEmpresa: values.telefoneEmpresa || tenant?.phone || '',
    cidadeEmpresa: values.cidadeEmpresa || tenant?.city || '',
    estadoEmpresa: values.estadoEmpresa || tenant?.state || ''
  };
};

const notificationValuesFor = (user: User, values: Record<string, any>): Record<string, any> => notificationValuesForTenant(user.tenantId, values);

const notificationTemplateTextIsSafe = (value: unknown, allowedVariables: string[]): boolean => {
  const text = String(value ?? '');
  const referencedVariables = Array.from(text.matchAll(/\{([a-zA-Z0-9_]+)\}/g), match => match[1]);
  return text.trim().length > 0 && text.length <= 1000 && referencedVariables.every(variable => allowedVariables.includes(variable));
};

const notificationTypeFor = (eventKey: string): any => eventKey === 'FRETE_ACEITO' ? 'FRETE_ACEITO' : eventKey === 'STATUS_ATUALIZADO' ? 'STATUS_ATUALIZADO' : eventKey === 'INTERESSE_FRETE' ? 'INTERESSE_FRETE' : 'SISTEMA';
const notificationConsentFor = (user: User) => ({
  email: user.notificationConsents?.email !== false,
  whatsapp: user.notificationConsents?.whatsapp === true
});
const addIgnoredNotificationDelivery = (eventKey: string, tenantId: string | null, userId: string, channel: 'email' | 'whatsapp', subject: string, reason = 'Sem consentimento do destinatário para este canal.') => {
  db.addNotificationDelivery({ eventKey, tenantId, userId, channel, status: 'IGNORADO', subject, attempts: 0, errorMessage: reason });
};
// Anti-spam do alerta de frete (Fase 1): teto diário por motorista, janela de
// horário comercial estendido e espaçamento entre envios ao gateway, para o
// número (da plataforma ou da empresa) não tomar bloqueio por rajada.
export const FREIGHT_ALERT_DAILY_CAP = 5;
export const FREIGHT_ALERT_WINDOW_START_HOUR = 6;
export const FREIGHT_ALERT_WINDOW_END_HOUR = 22;
export const FREIGHT_ALERT_MAX_MESSAGES_PER_WINDOW = 2;
export const FREIGHT_ALERT_RATE_WINDOW_MS = 70_000;
const saoPauloParts = (date = new Date()) => {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(date);
  const get = (type: string) => parts.find(part => part.type === type)?.value || '';
  return { day: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')) % 24 };
};
export const freightAlertWindowOpen = (date = new Date()): boolean => {
  const { hour } = saoPauloParts(date);
  return hour >= FREIGHT_ALERT_WINDOW_START_HOUR && hour < FREIGHT_ALERT_WINDOW_END_HOUR;
};
const freightAlertsSentToday = (userId: string): number => {
  const today = saoPauloParts().day;
  return db.notificationDeliveries.filter(delivery =>
    delivery.eventKey === 'FRETE_PUBLICADO' && delivery.channel === 'whatsapp' && delivery.userId === userId
    && ['ENVIADO', 'PENDENTE'].includes(delivery.status)
    && saoPauloParts(new Date(delivery.createdAt)).day === today
  ).length;
};
// Redações variadas do alerta de frete (texto padrão da plataforma): mesmos
// dados, frases diferentes, sorteadas a cada envio sem repetir a anterior
// para o mesmo motorista. Template personalizado da empresa (ou do super
// admin) é respeitado e não entra no sorteio.
export const FRETE_PUBLICADO_DEFAULT_WHATSAPP_BODY = 'ATENDO ONE: novo frete {codigoFrete} disponível de {origem} para {destino}. Valor: {valor}.';
export const FRETE_PUBLICADO_WHATSAPP_VARIATIONS = [
  'Olá! Tem frete novo perto de você: {codigoFrete}, de {origem} para {destino}, veículo {veiculo}, carga {carga}. Valor: {valor}. Veja no Atendo One: {link}',
  'Frete disponível na sua região 🚚 {origem} → {destino} ({codigoFrete}). Veículo: {veiculo}. Carga: {carga}. Valor: {valor}. Detalhes no aplicativo: {link}',
  'A {empresa} publicou um frete para {veiculo}: {codigoFrete}, saindo de {origem} com destino a {destino}. Carga: {carga}. Valor: {valor}. Confira: {link}',
  'Novo frete {codigoFrete} aguardando motorista: coleta em {origem}, entrega em {destino}. Precisa de {veiculo}, carga {carga}, valor de {valor}. Acesse: {link}',
  'Oportunidade de frete para você: {origem} para {destino}, código {codigoFrete}. Veículo {veiculo}, carga {carga}, valor {valor}. Veja e manifeste interesse: {link}',
  'Frete {codigoFrete} acabou de ficar disponível: {origem} → {destino}. Veículo: {veiculo}. Carga: {carga}. Valor: {valor}. Abra no Atendo One: {link}',
  'Tem carga esperando em {origem} com destino a {destino} ({codigoFrete}). Veículo {veiculo}, carga {carga}, valor de {valor}. Detalhes: {link}',
  'Alerta de frete da {empresa}: {codigoFrete}, de {origem} para {destino}, para {veiculo}. Carga: {carga}. Valor: {valor}. Confira no aplicativo: {link}'
];
const lastFreightAlertVariationByUser = new Map<string, number>();
const pickFreightAlertVariation = (userId: string): string => {
  const last = lastFreightAlertVariationByUser.get(userId);
  let index = Math.floor(Math.random() * FRETE_PUBLICADO_WHATSAPP_VARIATIONS.length);
  if (FRETE_PUBLICADO_WHATSAPP_VARIATIONS.length > 1 && index === last) {
    index = (index + 1 + Math.floor(Math.random() * (FRETE_PUBLICADO_WHATSAPP_VARIATIONS.length - 1))) % FRETE_PUBLICADO_WHATSAPP_VARIATIONS.length;
  }
  lastFreightAlertVariationByUser.set(userId, index);
  return FRETE_PUBLICADO_WHATSAPP_VARIATIONS[index];
};
const freightAlertWhatsAppBody = (template: any, tenantId: string | null, user: User, recipientValues: Record<string, any>): string => {
  const tenantOverride = tenantId ? db.tenantNotificationTemplates.get(String(tenantId))?.some(item => item.eventKey === 'FRETE_PUBLICADO') : false;
  const isPlatformDefault = !tenantOverride && String(template?.whatsappBody || '').trim() === FRETE_PUBLICADO_DEFAULT_WHATSAPP_BODY;
  const body = isPlatformDefault ? pickFreightAlertVariation(user.id) : template.whatsappBody;
  return interpolateNotification(body, recipientValues);
};
// Fila separada só dos alertas de frete (transacionais urgentes como OTP não
// passam por ela e nunca esperam atrás de alerta): no máximo
// FREIGHT_ALERT_MAX_MESSAGES_PER_WINDOW mensagens a cada
// FREIGHT_ALERT_RATE_WINDOW_MS, sem travar a criação/publicação do frete —
// o disparo já é assíncrono (void) e a fila roda em segundo plano.
let freightAlertWhatsAppQueue: Promise<unknown> = Promise.resolve();
const freightAlertSendTimestamps: number[] = [];
const enqueueFreightAlertWhatsApp = <T,>(send: () => Promise<T>): Promise<T> => {
  const run = freightAlertWhatsAppQueue.then(async () => {
    for (;;) {
      const cutoff = Date.now() - FREIGHT_ALERT_RATE_WINDOW_MS;
      while (freightAlertSendTimestamps.length && freightAlertSendTimestamps[0] <= cutoff) freightAlertSendTimestamps.shift();
      if (freightAlertSendTimestamps.length < FREIGHT_ALERT_MAX_MESSAGES_PER_WINDOW) break;
      const waitMs = freightAlertSendTimestamps[0] + FREIGHT_ALERT_RATE_WINDOW_MS - Date.now();
      await new Promise(resolve => setTimeout(resolve, Math.max(50, waitMs)));
    }
    freightAlertSendTimestamps.push(Date.now());
    return send();
  });
  freightAlertWhatsAppQueue = run.catch(() => undefined);
  return run;
};
async function sendConfiguredEmail(user: User, subject: string, body: string, tenantId?: string | null): Promise<'SENT' | 'NOT_CONFIGURED'> {
  const config: any = (tenantId && db.tenantEmailConfigs.get(tenantId)) || (user.tenantId && db.tenantEmailConfigs.get(user.tenantId)) || db.saasGlobalConfig.emailConfig;
  if (!user.email || !config?.isActive || !config.host || !config.user || !config.password) return 'NOT_CONFIGURED';
  if (await hostResolvesToPrivateAddress(String(config.host))) return 'NOT_CONFIGURED';
  const transporter = nodemailer.createTransport({
    host: config.host,
    port: Number(config.port || 587),
    secure: Number(config.port || 587) === 465,
    auth: { user: config.user, pass: config.password }
  });
  await transporter.sendMail({
    from: config.senderEmail || config.user,
    to: user.email,
    subject: subject.slice(0, 180),
    text: body,
    html: `<div style="font-family:Arial,sans-serif;white-space:pre-line">${escapeEmailHtml(body)}</div>`
  });
  return 'SENT';
}
export async function dispatchConfiguredNotification(eventKey: string, recipients: User[], values: Record<string, any>): Promise<void> {
  const sourceTenantId = typeof values.tenantId === 'string' && values.tenantId.trim() ? values.tenantId.trim() : null;
  const eligibleDriverIds = new Set(Array.isArray(values.eligibleDriverIds) ? values.eligibleDriverIds.map(value => String(value)) : []);
  const uniqueRecipients = Array.from(new Map(
    recipients
      .filter(Boolean)
      .filter(user => {
        if (!sourceTenantId) return user.role === 'SUPER_ADMIN' || Boolean(user.tenantId);
        return user.role === 'SUPER_ADMIN' || user.tenantId === sourceTenantId || (user.role === 'MOTORISTA' && Boolean(user.driverId) && eligibleDriverIds.has(String(user.driverId)));
      })
      .map(user => [user.id, user])
  ).values());
  for (const user of uniqueRecipients) {
    // Config, template e valores são sempre da empresa de origem do evento
    // (ex.: empresa do frete), nunca da empresa do motorista destinatário.
    const tenantId = sourceTenantId || user.tenantId || null;
    const template = notificationTemplateForTenant(eventKey, tenantId);
    if (!template || !template.enabled) continue;
    const recipientValues = notificationValuesForTenant(tenantId, { ...values, tenantId });
    const title = interpolateNotification(template.emailSubject || template.label, recipientValues);
    const inAppMessage = interpolateNotification(template.emailBody || template.label, recipientValues);
    if (template.channels?.inApp) {
      db.addNotification({
        // A notificação interna fica no tenant do destinatário para ele
        // conseguir lê-la; config/template/canal são da empresa de origem.
        tenantId: user.tenantId ?? tenantId,
        userId: user.id,
        freightId: recipientValues.freightId,
        type: notificationTypeFor(eventKey),
        title,
        message: inAppMessage
      });
      db.addNotificationDelivery({ eventKey, tenantId, userId: user.id, channel: 'inApp', status: 'ENVIADO', subject: title, attempts: 1, sentAt: new Date().toISOString() });
    }
    if (template.channels?.email && notificationConsentFor(user).email) {
      const delivery = db.addNotificationDelivery({ eventKey, tenantId, userId: user.id, channel: 'email', status: 'PENDENTE', subject: title, attempts: 0 });
      try {
        const emailOutcome = await sendConfiguredEmail(user, title, inAppMessage, tenantId);
        if (emailOutcome === 'SENT') {
          db.updateNotificationDelivery(delivery.id, { status: 'ENVIADO', attempts: 1, sentAt: new Date().toISOString() });
        } else {
          db.updateNotificationDelivery(delivery.id, { status: 'IGNORADO', attempts: 0, errorMessage: 'SMTP não configurado ou inativo para esta empresa.' });
        }
      } catch (error: any) {
        db.updateNotificationDelivery(delivery.id, { status: 'FALHOU', attempts: 1, errorMessage: 'Falha no envio de e-mail.' });
        db.addErrorLog({ service: 'smtp', route: 'notification-dispatch', method: 'SMTP', event: 'EMAIL_NOTIFICATION_FAILED', message: 'Falha no envio de notificação por e-mail.', tenantId: user.tenantId || undefined, userId: user.id });
        console.warn('[Notification] email dispatch failed', { eventKey, userId: user.id, status: String(error?.code || 'SMTP_ERROR') });
      }
    }
    if (template.channels?.email && !notificationConsentFor(user).email) {
      addIgnoredNotificationDelivery(eventKey, tenantId, user.id, 'email', title);
    }
    if (template.channels?.whatsapp === true && notificationConsentFor(user).whatsapp && eventKey === 'FRETE_PUBLICADO' && !freightAlertWindowOpen()) {
      addIgnoredNotificationDelivery(eventKey, tenantId, user.id, 'whatsapp', title, `Fora da janela de alertas de frete (${FREIGHT_ALERT_WINDOW_START_HOUR}h–${FREIGHT_ALERT_WINDOW_END_HOUR}h, America/Sao_Paulo).`);
    } else if (template.channels?.whatsapp === true && notificationConsentFor(user).whatsapp && eventKey === 'FRETE_PUBLICADO' && freightAlertsSentToday(user.id) >= FREIGHT_ALERT_DAILY_CAP) {
      addIgnoredNotificationDelivery(eventKey, tenantId, user.id, 'whatsapp', title, `Teto diário de ${FREIGHT_ALERT_DAILY_CAP} alertas de frete por motorista atingido.`);
    } else if (template.channels?.whatsapp === true && notificationConsentFor(user).whatsapp) {
      const notificationWhatsAppTenantId = user.role === 'SUPER_ADMIN' ? undefined : tenantId || undefined;
      const config = resolveWhatsAppConfig(notificationWhatsAppTenantId);
      const delivery = db.addNotificationDelivery({ eventKey, tenantId, userId: user.id, channel: 'whatsapp', status: 'PENDENTE', subject: title, attempts: 0 });
      try {
        const sendWhatsApp = () => sendToWhatsAppGateway(config, {
          number: user.phone,
          body: eventKey === 'FRETE_PUBLICADO' ? freightAlertWhatsAppBody(template, tenantId, user, recipientValues) : interpolateNotification(template.whatsappBody, recipientValues),
          externalKey: `${eventKey}-${randomUUID()}`
        });
        const result = eventKey === 'FRETE_PUBLICADO' ? await enqueueFreightAlertWhatsApp(sendWhatsApp) : await sendWhatsApp();
        const providerMessageId = String((result as any)?.messageId || (result as any)?.id || '') || undefined;
        db.updateNotificationDelivery(delivery.id, result.success ? { status: 'ENVIADO', attempts: 1, providerMessageId, sentAt: new Date().toISOString() } : { status: 'FALHOU', attempts: 1, providerMessageId, errorMessage: 'Gateway recusou a mensagem.' });
        if (!result.success) console.warn('[Notification] WhatsApp gateway rejected message', { eventKey, userId: user.id });
      } catch (error: any) {
        db.updateNotificationDelivery(delivery.id, { status: 'FALHOU', attempts: 1, errorMessage: 'Falha no gateway WhatsApp.' });
        db.addErrorLog({ service: 'whatsapp', route: 'notification-dispatch', method: 'POST', event: 'WHATSAPP_NOTIFICATION_FAILED', message: 'Falha no envio de notificação por WhatsApp.', tenantId: user.tenantId || undefined, userId: user.id });
        console.warn('[Notification] WhatsApp dispatch failed', { eventKey, userId: user.id, status: 'GATEWAY_ERROR' });
      }
    }
    if (template.channels?.whatsapp === true && !notificationConsentFor(user).whatsapp) {
      addIgnoredNotificationDelivery(eventKey, tenantId, user.id, 'whatsapp', title);
    }
  }
  void db.persistNow();
}

// Asaas webhook: public endpoint protected by the configured asaas-access-token.
apiRouter.post('/webhooks/asaas', async (req: AuthenticatedRequest, res: Response) => {
  const configuredToken = db.saasGlobalConfig.asaasConfig?.webhookToken || '';
  const receivedToken = String(req.header('asaas-access-token') || '');
  const configuredTokenBuffer = Buffer.from(String(configuredToken), 'utf8');
  const receivedTokenBuffer = Buffer.from(receivedToken, 'utf8');
  const tokenMatches = configuredTokenBuffer.length > 0 && configuredTokenBuffer.length === receivedTokenBuffer.length && timingSafeEqual(configuredTokenBuffer, receivedTokenBuffer);
  if (!tokenMatches) return res.status(401).json({ error: 'Webhook Asaas não autorizado' });
  const eventId = String(req.body?.id || '');
  const event = String(req.body?.event || '');
  let payment = req.body?.payment || {};
  let subscriptionPayload = req.body?.subscription || {};
  if (!eventId || !event) return res.status(400).json({ error: 'Evento Asaas inválido' });
  // Idempotência durável além dos últimos 50 por registro: ids processados
  // persistem no snapshot com retenção de 180 dias (teto de registros).
  if (!Array.isArray(db.asaasWebhookEvents)) db.asaasWebhookEvents = [];
  const retentionCutoff = Date.now() - ASAAS_WEBHOOK_EVENT_RETENTION_MS;
  db.asaasWebhookEvents = db.asaasWebhookEvents.filter(item => Date.parse(item.processedAt || '') > retentionCutoff).slice(-ASAAS_WEBHOOK_EVENT_MAX_RECORDS);
  const duplicate = db.asaasWebhookEvents.some(item => item.id === eventId)
    || db.asaasPayments.some((item: any) => item.webhookEventIds?.includes(eventId))
    || db.asaasSubscriptions.some((item: any) => item.webhookEventIds?.includes(eventId));
  // Reconsulta autoritativa quando há credencial configurada: o status que
  // vale é o do Asaas, não o do payload. Sem credencial (sandbox) ou se a
  // reconsulta falhar, processa o payload como antes, sem quebrar o fluxo.
  const asaasApiKey = String(db.saasGlobalConfig.asaasConfig?.apiKey || '');
  if (!duplicate && asaasApiKey && (payment.id || subscriptionPayload.id)) {
    const baseUrl = db.saasGlobalConfig.asaasConfig?.environment === 'production' ? 'https://api.asaas.com/v3' : 'https://api-sandbox.asaas.com/v3';
    const headers = { 'Content-Type': 'application/json', access_token: asaasApiKey };
    try {
      if (payment.id) {
        const response = await fetch(`${baseUrl}/payments/${encodeURIComponent(String(payment.id))}`, { headers, signal: AbortSignal.timeout(8000) });
        if (response.ok) {
          const authoritative: any = await response.json().catch(() => null);
          if (authoritative?.id) payment = { ...payment, status: authoritative.status || payment.status, subscription: authoritative.subscription || payment.subscription, value: authoritative.value ?? payment.value, externalReference: authoritative.externalReference || payment.externalReference };
        }
      }
      if (subscriptionPayload.id) {
        const response = await fetch(`${baseUrl}/subscriptions/${encodeURIComponent(String(subscriptionPayload.id))}`, { headers, signal: AbortSignal.timeout(8000) });
        if (response.ok) {
          const authoritative: any = await response.json().catch(() => null);
          if (authoritative?.id) subscriptionPayload = { ...subscriptionPayload, status: authoritative.status || subscriptionPayload.status, value: authoritative.value ?? subscriptionPayload.value, cycle: authoritative.cycle || subscriptionPayload.cycle, nextDueDate: authoritative.nextDueDate || subscriptionPayload.nextDueDate, externalReference: authoritative.externalReference || subscriptionPayload.externalReference };
        }
      }
    } catch {
      db.addErrorLog({ service: 'asaas-webhook', route: 'webhooks/asaas', method: 'POST', event: 'ASAAS_WEBHOOK_RECONSULT_FAILED', message: 'Reconsulta ao Asaas falhou; evento processado pelo payload recebido.' });
    }
  }
  if (!duplicate) {
    if (payment.id || payment.subscription) {
      let paymentRecord = db.asaasPayments.find((item: any) => item.asaasPaymentId === payment.id);
      if (!paymentRecord) {
        paymentRecord = { asaasPaymentId: payment.id || `event-${eventId}`, tenantId: undefined, planId: undefined, subscriptionId: payment.subscription || undefined, createdAt: new Date().toISOString(), webhookEventIds: [] };
        db.asaasPayments.push(paymentRecord);
      }
      paymentRecord.status = payment.status || event;
      paymentRecord.subscriptionId = payment.subscription || paymentRecord.subscriptionId;
      paymentRecord.updatedAt = new Date().toISOString();
      paymentRecord.webhookEventIds = [...(paymentRecord.webhookEventIds || []), eventId].slice(-50);
      const subscription = paymentRecord.subscriptionId ? db.asaasSubscriptions.find((item: any) => item.asaasSubscriptionId === paymentRecord.subscriptionId) : undefined;
      if (subscription) {
        subscription.tenantId = subscription.tenantId || paymentRecord.tenantId || String(subscription.externalReference || '').split(':')[0] || undefined;
        subscription.status = event === 'PAYMENT_RECEIVED' ? 'ACTIVE' : (event === 'PAYMENT_OVERDUE' ? 'OVERDUE' : (payment.status || subscription.status || event));
        subscription.lastPaymentStatus = payment.status || event;
        subscription.lastPaymentId = payment.id || subscription.lastPaymentId;
        subscription.updatedAt = new Date().toISOString();
        subscription.webhookEventIds = [...(subscription.webhookEventIds || []), eventId].slice(-50);
        const tenant = db.tenants.find(item => item.id === subscription.tenantId);
        if (tenant) {
          if (isNotificationSubscription(subscription)) {
            tenant.notificationSubscriptionId = subscription.asaasSubscriptionId;
            tenant.notificationBillingStatus = event === 'PAYMENT_RECEIVED' ? 'ACTIVE' : (event === 'PAYMENT_OVERDUE' ? 'OVERDUE' : ((payment.status || '').includes('CANCELED') ? 'CANCELED' : (tenant.notificationBillingStatus || 'PENDING')));
            if (event === 'PAYMENT_RECEIVED') tenant.notificationPlan = 'OWN_NUMBER';
            tenant.notificationBillingNextDueDate = subscription.nextDueDate;
          } else {
            (tenant as any).asaasSubscriptionId = subscription.asaasSubscriptionId;
            (tenant as any).billingStatus = event === 'PAYMENT_RECEIVED' ? 'ACTIVE' : (event === 'PAYMENT_OVERDUE' ? 'OVERDUE' : ((payment.status || '').includes('CANCELED') ? 'CANCELED' : ((tenant as any).billingStatus || 'PENDING')));
            if (event === 'PAYMENT_RECEIVED' && subscription.planId) tenant.plan = subscription.planId;
          }
          tenant.updatedAt = new Date().toISOString();
        }
      }
    }
    if (subscriptionPayload.id) {
      let subscription = db.asaasSubscriptions.find((item: any) => item.asaasSubscriptionId === subscriptionPayload.id);
      if (!subscription) {
        subscription = { asaasSubscriptionId: subscriptionPayload.id, tenantId: undefined, planId: undefined, webhookEventIds: [] };
        db.asaasSubscriptions.push(subscription);
      }
      subscription.status = subscriptionPayload.status || event;
      subscription.value = subscriptionPayload.value ?? subscription.value;
      subscription.cycle = subscriptionPayload.cycle || subscription.cycle;
      subscription.nextDueDate = subscriptionPayload.nextDueDate || subscription.nextDueDate;
      subscription.updatedAt = new Date().toISOString();
      subscription.webhookEventIds = [...(subscription.webhookEventIds || []), eventId].slice(-50);
      const externalReference = String(subscriptionPayload.externalReference || '');
      const tenantId = subscription.tenantId || externalReference.split(':')[0];
      if (tenantId) {
        subscription.tenantId = tenantId;
        const tenant = db.tenants.find(item => item.id === tenantId);
        if (tenant) {
          if (isNotificationSubscription(subscription) || externalReference.includes(':WHATSAPP_OWN_NUMBER')) {
            tenant.notificationSubscriptionId = subscription.asaasSubscriptionId;
            tenant.notificationBillingStatus = ['SUBSCRIPTION_INACTIVATED', 'SUBSCRIPTION_DELETED'].includes(event) ? 'INACTIVE' : (subscriptionPayload.status === 'OVERDUE' ? 'OVERDUE' : (tenant.notificationBillingStatus || 'PENDING'));
            tenant.notificationPlan = 'OWN_NUMBER';
            tenant.notificationBillingNextDueDate = subscription.nextDueDate;
          } else {
            (tenant as any).asaasSubscriptionId = subscription.asaasSubscriptionId;
            (tenant as any).billingStatus = ['SUBSCRIPTION_INACTIVATED', 'SUBSCRIPTION_DELETED'].includes(event) ? 'INACTIVE' : ((tenant as any).billingStatus || 'PENDING');
            (tenant as any).billingNextDueDate = subscription.nextDueDate;
          }
          tenant.updatedAt = new Date().toISOString();
        }
      }
    }
    db.asaasWebhookEvents.push({ id: eventId, processedAt: new Date().toISOString() });
    db.addAuditLog({ ip: requestIp(req), tenantId: undefined, userId: 'asaas-webhook', userName: 'Asaas Webhook', userRole: 'SUPER_ADMIN', action: 'ASAAS_WEBHOOK', entity: payment.id ? 'AsaasPayment' : 'AsaasSubscription', entityId: String(payment.id || subscriptionPayload.id || eventId), details: `Evento ${event} recebido e processado de forma idempotente.` });
    await db.persistNow();
  }
  return res.status(200).json({ received: true, duplicate });
});

// Public SEO/content endpoints. Only globally published content is exposed.
const publicSeoConfig = () => {
  const canonicalUrl = safePublicUrl(db.saasGlobalConfig.seo?.canonicalUrl || process.env.APP_URL) || 'https://gestor.atendo.log.br';
  return {
    siteName: String(db.saasGlobalConfig.seo?.siteName || db.saasGlobalConfig.systemName || 'Atendo One').trim().slice(0, 200),
    title: String(db.saasGlobalConfig.seo?.title || `${db.saasGlobalConfig.systemName || 'Atendo One'} — Gestão e publicação de fretes`).trim().slice(0, 200),
    description: String(db.saasGlobalConfig.seo?.description || 'Plataforma de gestão logística para transportadoras, motoristas e operações de fretes.').trim().slice(0, 2000),
    keywords: String(db.saasGlobalConfig.seo?.keywords || '').trim().slice(0, 1000),
    canonicalUrl,
    ogImageUrl: safePublicUrl(db.saasGlobalConfig.seo?.ogImageUrl) || `${canonicalUrl}/og-default.svg`,
    locale: /^[a-z]{2}(?:_[A-Z]{2}|-[A-Z]{2})?$/.test(String(db.saasGlobalConfig.seo?.locale || '')) ? String(db.saasGlobalConfig.seo?.locale) : 'pt_BR',
    allowIndexing: db.saasGlobalConfig.seo?.allowIndexing !== false
  };
};
const sanitizePublicContent = (value: unknown) => sanitizeServerHtml(value);
const registrationOnlyContentSlugs = new Set(['termos-de-uso', 'politica-de-privacidade']);
const isRegistrationOnlySlug = (value: unknown) => registrationOnlyContentSlugs.has(String(value || '').trim().toLowerCase());
const publicContentItems = () => [
  ...db.pages.filter(page => page.tenantId === null && page.isPublished && page.isIndexable !== false && !isRegistrationOnlySlug(page.slug)).map(page => ({ ...page, kind: 'page' as const })),
  ...db.posts.filter(post => post.tenantId === null && post.isPublished && post.isIndexable !== false && !isRegistrationOnlySlug(post.slug)).map(post => ({ ...post, kind: 'post' as const }))
];
const publicContentBrand = (value: unknown) => String(value || '').replace(/Elo Log|Atendo One/gi, publicSeoConfig().siteName);
const publicContentCanonical = (item: any) => {
  const configuredCanonical = safePublicUrl(item.canonicalUrl);
  if (configuredCanonical) return configuredCanonical;
  const section = item.publicPath === 'elo-log' ? 'elo-log' : 'conteudo';
  const itemPath = section === 'elo-log' && item.slug === 'elo-log' ? section : `${section}/${encodeURIComponent(item.slug)}`;
  return `${publicSeoConfig().canonicalUrl}/${itemPath}`;
};
const publicContentPayload = (item: any) => ({
  ...item,
  title: publicContentBrand(item.title),
  excerpt: publicContentBrand(item.excerpt),
  metaTitle: publicContentBrand(item.metaTitle),
  metaDescription: publicContentBrand(item.metaDescription),
  author: publicContentBrand(item.author),
  canonicalUrl: publicContentCanonical(item),
  content: sanitizePublicContent(item.content)
});
apiRouter.post('/analytics/visit', (req: AuthenticatedRequest, res: Response) => {
  const body = req.body || {};
  const referrer = String(body.referrer || '').trim().slice(0, 120);
  const host = referrer ? (() => { try { return new URL(referrer).hostname.toLowerCase(); } catch { return ''; } })() : '';
  const source = String(body.source || (host.includes('google.') ? 'Google' : host.includes('bing.') ? 'Bing' : /facebook|instagram|linkedin|tiktok|youtube/.test(host) ? 'Rede social' : host ? host : 'Acesso direto')).slice(0, 80);
  const medium = String(body.medium || (host ? 'referência web' : 'direto')).slice(0, 40);
  const campaign = String(body.campaign || '').slice(0, 120);
  const device = String(body.device || 'desconhecido').slice(0, 30);
  const path = String(body.path || '/').replace(/[^\w\-./?=&%]/g, '').slice(0, 160) || '/';
  db.recordVisit({ date: new Date().toISOString().slice(0, 10), path, source, medium, campaign, referrer: host, device, country: '' });
  return res.status(204).end();
});
apiRouter.get('/public/seo', (req: AuthenticatedRequest, res: Response) => {
  res.json({ seo: publicSeoConfig(), content: publicContentItems().map(item => ({
    kind: item.kind,
    slug: item.slug,
    title: publicContentBrand(item.title),
    excerpt: publicContentBrand(item.excerpt || ''),
    updatedAt: item.updatedAt,
    canonicalUrl: publicContentCanonical(item),
    publicPath: (item as any).publicPath === 'elo-log' ? 'elo-log' : 'conteudo'
  })) });
});
apiRouter.get('/public/content', (req: AuthenticatedRequest, res: Response) => {
  res.json(publicContentItems().map(publicContentPayload));
});
apiRouter.get('/public/content/:slug', (req: AuthenticatedRequest, res: Response) => {
  const item = publicContentItems().find(content => content.slug === req.params.slug);
  if (!item) return res.status(404).json({ error: 'Conteúdo público não encontrado.' });
  const requestedSection = String(req.query.section || '').trim();
  const itemSection = (item as any).publicPath === 'elo-log' ? 'elo-log' : 'conteudo';
  if (requestedSection && ['conteudo', 'elo-log'].includes(requestedSection) && requestedSection !== itemSection) {
    return res.status(404).json({ error: 'Conteúdo público não encontrado nesta seção.' });
  }
  res.json(publicContentPayload(item));
});
apiRouter.get('/public/registration-content/:slug', (req: AuthenticatedRequest, res: Response) => {
  const slug = String(req.params.slug || '').trim().toLowerCase();
  if (!registrationOnlyContentSlugs.has(slug)) return res.status(404).json({ error: 'Conteúdo disponível somente no cadastro não encontrado.' });
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
  const item = [...db.pages, ...db.posts].find(content => content.tenantId === null && content.slug === slug && content.isPublished);
  if (!item) return res.status(404).json({ error: 'Conteúdo legal ainda não foi publicado.' });
  res.json({ ...item, content: sanitizePublicContent(item.content) });
});

const normalizePublicPlate = (value: unknown) => String(value || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
const normalizePublicIdentity = (value: unknown) => String(value || '').replace(/\D/g, '');
const BRAZILIAN_UFS = new Set(['AC', 'AL', 'AP', 'AM', 'BA', 'CE', 'DF', 'ES', 'GO', 'MA', 'MT', 'MS', 'MG', 'PA', 'PB', 'PR', 'PE', 'PI', 'RJ', 'RN', 'RS', 'RO', 'RR', 'SC', 'SP', 'SE', 'TO']);
const normalizePublicUf = (value: unknown, city?: unknown) => {
  const raw = String(value || '').trim().toUpperCase();
  if (BRAZILIAN_UFS.has(raw)) return raw;
  // Legacy records may contain the beginning of “São...” due to a UTF-8/legacy encoding mismatch.
  if (/^SÃ/.test(raw) || raw === 'SAO' || String(city || '').toUpperCase().includes('RIO PRETO')) return 'SP';
  return raw.slice(0, 2);
};
const publicFreightSummary = (freight: Freight): PublicFreightSummary => ({
  id: freight.id,
  code: freight.code,
  operationType: freight.operationType || 'CARGA_GERAL',
  originCity: freight.origin.city,
  originState: normalizePublicUf(freight.origin.state, freight.origin.city),
  destinationCity: freight.destination.city,
  destinationState: normalizePublicUf(freight.destination.state, freight.destination.city),
  date: freight.origin.date,
  pickupTimeWindow: freight.origin.timeWindow || undefined,
  cargoType: freight.cargo.description,
  weightKg: freight.cargo.weightKg,
  vehicleType: freight.requirements.vehicleType,
  bodyType: freight.requirements.bodyTypeRequired,
  minCapacityKg: freight.requirements.minCapacityKg,
  interestEnabled: freight.publicInterestEnabled !== false,
  publishedAt: freight.publicPublishedAt,
  routeAvailable: Boolean(freight.routeGeometry && Number(freight.distanceKm) > 0),
  distanceKm: Number(freight.distanceKm) > 0 ? freight.distanceKm : undefined
});
const driverCanSeeFreightPrice = (driverId: string | undefined, freight: Freight) => {
  if (!driverId) return false;
  return db.driverCompanyLinks.some(link => link.driverId === driverId && link.tenantId === freight.tenantId && link.status === 'APROVADO' && (link.scope === 'EMPRESA' || (link.scope === 'FRETE' && link.freightId === freight.id && freight.publicPriceVisibleToRegistered === true)));
};
// Formato redigido do frete para motorista: nunca receita do cliente, margem,
// notas internas nem financeiro do orçamento. Contatos de coleta/entrega só
// depois do aceite/atribuição a ele. Empresa/admin continuam vendo completo.
const redactDriverFreightPayment = (freight: Freight, driverId: string | undefined): Freight => {
  const assignedToDriver = Boolean(driverId && freight.assignedDriverId === driverId);
  const canSeePrice = driverCanSeeFreightPrice(driverId, freight);
  const stripContact = (location: Freight['origin']) => assignedToDriver ? { ...location } : { ...location, contactName: undefined, contactPhone: undefined };
  const customData = freight.customData ? Object.fromEntries(Object.entries(freight.customData).filter(([key]) => !/budget(financials|taxes|expenses)|margin|margem|lucro|profit|clientrevenue|receita|internal|interna/i.test(key))) : freight.customData;
  return {
    ...freight,
    origin: stripContact(freight.origin),
    destination: stripContact(freight.destination),
    cargo: { ...freight.cargo, notes: undefined },
    payment: {
      ...freight.payment,
      price: canSeePrice ? freight.payment.price : undefined,
      driverCost: canSeePrice ? freight.payment.driverCost : undefined,
      clientRevenue: undefined,
      notes: undefined
    },
    statusHistory: (freight.statusHistory || []).map(entry => ({ ...entry, notes: undefined })),
    customData,
    assignedDriverPhone: assignedToDriver ? freight.assignedDriverPhone : undefined,
    targetedDriverPhone: freight.targetedDriverId === driverId ? freight.targetedDriverPhone : undefined,
    publicTrackingToken: undefined,
    publicTrackingExpiresAt: undefined,
    publicTrackingRevokedAt: undefined
  } as any;
};
// Motorista só enxerga frete DISPONIVEL (com vínculo aprovado) ou atribuído a ele.
const driverCanViewFreight = (driverId: string | undefined, freight: Freight): boolean => Boolean(driverId) && (
  freight.assignedDriverId === driverId ||
  (freight.status === 'DISPONIVEL' && db.hasDriverCompanyAccess(driverId!, freight.tenantId, false, freight.id))
);
const isPublicFreight = (freight: Freight) => {
  const expiresAt = freight.origin.date ? new Date(`${freight.origin.date}T23:59:59`) : null;
  return freight.publicListingEnabled === true && ['DISPONIVEL', 'PUBLICADO'].includes(freight.status) && (!expiresAt || expiresAt.getTime() >= Date.now());
};
const cnhCategoryRank: Record<string, number> = { B: 1, C: 2, D: 3, E: 4 };
const normalizeAlertText = (value: unknown): string => String(value || '').trim().toUpperCase();
const driverCanReceiveFreightAlert = (driver: Driver, user: User | undefined, freight: Freight, bypassGeographicFilter = false): boolean => {
  if (!user || user.status !== 'ATIVO' || driver.status !== 'DISPONIVEL') return false;
  const tenantId = freight.tenantId;
  const blocked = db.driverCompanyLinks.some(link => link.driverId === driver.id && link.tenantId === tenantId && link.scope === 'EMPRESA' && link.status === 'BLOQUEADO');
  const approved = driver.tenantId === tenantId || db.hasDriverCompanyAccess(driver.id, tenantId, false);
  if (blocked || !approved) return false;
  const requiredCnh = cnhCategoryRank[normalizeAlertText(freight.requirements.cnhMinCategory)] || 0;
  const driverCnh = cnhCategoryRank[normalizeAlertText(driver.cnhCategory)] || 0;
  if (driverCnh < requiredCnh) return false;
  const requirement = freight.requirements;
  const compatibleVehicle = db.vehicles.some(vehicle => {
    if (vehicle.driverId !== driver.id || vehicle.status !== 'ATIVO') return false;
    if (normalizeAlertText(vehicle.type) !== normalizeAlertText(requirement.vehicleType)) return false;
    if (Number(vehicle.capacityKg || 0) < Number(requirement.minCapacityKg || 0)) return false;
    if (requirement.bodyTypeRequired && normalizeAlertText(vehicle.bodyType) !== normalizeAlertText(requirement.bodyTypeRequired)) return false;
    if (requirement.vehicleBrand && normalizeAlertText(vehicle.brand) !== normalizeAlertText(requirement.vehicleBrand)) return false;
    if (requirement.trackerRequired && vehicle.trackerInstalled === false) return false;
    return true;
  });
  if (!compatibleVehicle || bypassGeographicFilter) return compatibleVehicle;
  const tenant = db.tenants.find(item => item.id === tenantId);
  const config = freightAlertConfigFor(tenant);
  if (!config.geographicFilterEnabled) return true;
  const originHasCoordinates = validGeoCoordinate(freight.origin.lat, freight.origin.lng);
  const location = driver.currentLocation;
  const locationDate = location?.recordedAt ? new Date(location.recordedAt).getTime() : NaN;
  const locationFresh = Number.isFinite(locationDate) && Date.now() - locationDate <= config.maxLocationAgeMinutes * 60 * 1000;
  const locationAccurate = Number(location?.accuracyMeters || 0) <= config.maxAccuracyMeters;
  if (originHasCoordinates && location && validGeoCoordinate(location.lat, location.lng) && locationFresh && locationAccurate) {
    const distance = haversineKm(Number(location.lat), Number(location.lng), Number(freight.origin.lat), Number(freight.origin.lng));
    return distance <= config.radiusKm + Number(location.accuracyMeters || 0) / 1000;
  }
  if (config.requireCurrentLocation) return false;
  if (config.fallbackRegion === 'NONE') return false;
  if (config.fallbackRegion === 'CITY') return normalizeGeoText(driver.city) !== '' && normalizeGeoText(driver.city) === normalizeGeoText(freight.origin.city) && normalizeGeoText(driver.state) === normalizeGeoText(freight.origin.state);
  return normalizeGeoText(driver.state) !== '' && normalizeGeoText(driver.state) === normalizeGeoText(freight.origin.state);
};

// Vitrine inteligente: localização ordena e destaca, nunca esconde frete.
// Personalização calculada no servidor; o cliente recebe só distância
// arredondada e selos — nenhuma coordenada (do frete ou do motorista) sai daqui.
export const SHOWCASE_NEAR_YOU_KM = 50;
export const SHOWCASE_LOCATION_MAX_AGE_MINUTES = 60;
export const SHOWCASE_LOCATION_MAX_ACCURACY_METERS = 10000;
const driverVehicleCompatibleForShowcase = (driver: Driver, freight: Freight): boolean => {
  const requiredCnh = cnhCategoryRank[normalizeAlertText(freight.requirements.cnhMinCategory)] || 0;
  const driverCnh = cnhCategoryRank[normalizeAlertText(driver.cnhCategory)] || 0;
  if (driverCnh < requiredCnh) return false;
  const requirement = freight.requirements;
  // Sem exigir vínculo com a empresa: na vitrine o selo vale para qualquer
  // motorista logado (diferente do alerta, que é só para vinculados).
  return db.vehicles.some(vehicle => {
    if (vehicle.driverId !== driver.id || vehicle.status !== 'ATIVO') return false;
    if (normalizeAlertText(vehicle.type) !== normalizeAlertText(requirement.vehicleType)) return false;
    if (Number(vehicle.capacityKg || 0) < Number(requirement.minCapacityKg || 0)) return false;
    if (requirement.bodyTypeRequired && normalizeAlertText(vehicle.bodyType) !== normalizeAlertText(requirement.bodyTypeRequired)) return false;
    if (requirement.vehicleBrand && normalizeAlertText(vehicle.brand) !== normalizeAlertText(requirement.vehicleBrand)) return false;
    if (requirement.trackerRequired && vehicle.trackerInstalled === false) return false;
    return true;
  });
};
// Autenticação opcional da vitrine: sessão válida personaliza; visitante,
// sessão expirada ou inválida recebe a vitrine pública normal, sem erro.
const optionalShowcaseUser = (req: AuthenticatedRequest): User | undefined => {
  try {
    const cookies = parseCookies(req);
    const authHeader = req.headers.authorization;
    const suppliedToken = cookies[ACCESS_COOKIE] || (authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : '');
    if (!suppliedToken) return undefined;
    const decoded = jwt.verify(suppliedToken, SAFE_JWT_SECRET) as { userId: string; support?: boolean; sid?: string };
    if (decoded.support === true) return undefined;
    const user = db.users.find(item => item.id === decoded.userId);
    if (!user || user.status === 'BLOQUEADO') return undefined;
    if (!user.activeSessionId || decoded.sid !== user.activeSessionId || !user.activeSessionExpiresAt || Date.parse(user.activeSessionExpiresAt) <= Date.now()) return undefined;
    return user;
  } catch {
    return undefined;
  }
};
const publicFreightSummaryForViewer = (freight: Freight, viewer: User | undefined): PublicFreightSummary => {
  const summary = publicFreightSummary(freight);
  const driver = viewer?.driverId ? db.drivers.find(item => item.id === viewer.driverId || item.userId === viewer.id) : undefined;
  if (!driver) return summary;
  const hasActiveVehicle = db.vehicles.some(vehicle => vehicle.driverId === driver.id && vehicle.status === 'ATIVO');
  if (hasActiveVehicle) summary.vehicleCompatible = driverVehicleCompatibleForShowcase(driver, freight);
  // Distância só com o interruptor de localização ligado (consentimento que
  // já existe para alertas e agora também cobre ordenar a vitrine). Sem
  // interruptor, nenhuma localização nova é usada nem persistida.
  const location = driver.proximityAlertsEnabled ? driver.currentLocation : undefined;
  const locationDate = location?.recordedAt ? new Date(location.recordedAt).getTime() : NaN;
  const locationFresh = Number.isFinite(locationDate) && Date.now() - locationDate <= SHOWCASE_LOCATION_MAX_AGE_MINUTES * 60 * 1000;
  const locationAccurate = Number(location?.accuracyMeters || 0) <= SHOWCASE_LOCATION_MAX_ACCURACY_METERS;
  if (location && locationFresh && locationAccurate && validGeoCoordinate(location.lat, location.lng) && validGeoCoordinate(freight.origin.lat, freight.origin.lng)) {
    const distanceKm = haversineKm(Number(location.lat), Number(location.lng), Number(freight.origin.lat), Number(freight.origin.lng));
    summary.viewerDistanceKm = Math.round(distanceKm);
    summary.nearYou = distanceKm <= SHOWCASE_NEAR_YOU_KM;
    return summary;
  }
  // Sem GPS fresco: selo pela cidade/UF do cadastro, sem esconder nada.
  const sameCity = normalizeGeoText(driver.city) !== '' && normalizeGeoText(driver.city) === normalizeGeoText(freight.origin.city) && normalizeGeoText(driver.state) === normalizeGeoText(freight.origin.state);
  const sameState = normalizeGeoText(driver.state) !== '' && normalizeGeoText(driver.state) === normalizeGeoText(freight.origin.state);
  if (sameCity) summary.inYourCity = true;
  else if (sameState) summary.inYourState = true;
  return summary;
};
// Ponto único de alerta "frete ficou disponível" (Fase 1): criação imediata,
// mudança de status para DISPONIVEL/PUBLICADO, edição que publica e conversão
// de orçamento passam por aqui. Trava anti-duplicidade persistida por
// frete×motorista: o mesmo motorista nunca é realertado pelo mesmo frete.
export const notifyFreightAvailable = (freight: Freight, targetedDriver?: Driver): void => {
  if (!['DISPONIVEL', 'PUBLICADO'].includes(freight.status)) return;
  const tenantId = freight.tenantId;
  const candidates = targetedDriver ? [targetedDriver] : db.drivers.filter(d => d.tenantId === tenantId || db.hasDriverCompanyAccess(d.id, tenantId, false));
  const eligibleDrivers = candidates
    .filter(driver => driverCanReceiveFreightAlert(driver, db.users.find(user => user.id === driver.userId), freight, Boolean(targetedDriver)))
    .filter(driver => !db.freightAlertDispatches.some(entry => entry.freightId === freight.id && entry.driverId === driver.id));
  if (!eligibleDrivers.length) return;
  const now = new Date().toISOString();
  for (const driver of eligibleDrivers) {
    db.freightAlertDispatches.unshift({ id: randomUUID(), freightId: freight.id, driverId: driver.id, userId: driver.userId, tenantId, createdAt: now });
  }
  if (db.freightAlertDispatches.length > 10000) db.freightAlertDispatches.length = 10000;
  const driverUsers = eligibleDrivers
    .map(driver => db.users.find(user => user.id === driver.userId))
    .filter((user): user is User => Boolean(user));
  void dispatchConfiguredNotification('FRETE_PUBLICADO', driverUsers, {
    codigoFrete: freight.code,
    origem: `${freight.origin.city}/${freight.origin.state}`,
    destino: `${freight.destination.city}/${freight.destination.state}`,
    valor: `R$ ${freight.payment.price.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}`,
    veiculo: freight.requirements.vehicleType,
    carga: freight.cargo.description || freight.cargo.type,
    empresa: freight.tenantName,
    tenantId: freight.tenantId,
    freightId: freight.id,
    eligibleDriverIds: eligibleDrivers.map(driver => driver.id),
    link: process.env.APP_URL || '',
    url: `/freights?frete=${encodeURIComponent(freight.id)}`
  });
  void sendPushNotificationToUsers(driverUsers, {
    title: '🚚 Novo Frete Disponível no Atendo One!',
    body: `${freight.origin.city}/${freight.origin.state} ➡️ ${freight.destination.city}/${freight.destination.state} | R$ ${freight.payment.price.toLocaleString('pt-BR', { minimumFractionDigits: 2 })}`,
    url: `/freights?frete=${encodeURIComponent(freight.id)}`,
    freightId: freight.id,
    tag: `freight-${freight.id}`
  }).catch(() => undefined);
  void db.persistNow();
};
const isPublicTrackingFreight = (freight: Freight) => freight.publicTrackingEnabled !== false && !['RASCUNHO', 'CANCELADO'].includes(freight.status);
// Expiração padrão do token público: fim da entrega + 7 dias. Antes da entrega
// não expira por padrão; expiração explícita gravada continua valendo.
const PUBLIC_TRACKING_EXPIRY_AFTER_DELIVERY_MS = 7 * 24 * 60 * 60 * 1000;
const publicTrackingExpiresAtMs = (freight: Freight): number | null => {
  if (freight.publicTrackingExpiresAt) {
    const explicit = new Date(freight.publicTrackingExpiresAt).getTime();
    return Number.isFinite(explicit) ? explicit : null;
  }
  const deliveredAt = freight.deliveredAt || freight.completedAt;
  if (!deliveredAt) return null;
  const deliveredMs = new Date(deliveredAt).getTime();
  return Number.isFinite(deliveredMs) ? deliveredMs + PUBLIC_TRACKING_EXPIRY_AFTER_DELIVERY_MS : null;
};
const publicTrackingTokenValid = (freight: Freight): boolean => {
  if (freight.publicTrackingRevokedAt) return false;
  const expiresAtMs = publicTrackingExpiresAtMs(freight);
  return expiresAtMs === null || expiresAtMs > Date.now();
};
const trackingSubscribers = new Map<string, Set<Response>>();
// Proxies Mapbox públicos: limite dedicado por IP bem menor que o limite
// geral da API (240/min) + cache de respostas repetidas (acerto de cache não
// consome limite nem chama o Mapbox).
const PUBLIC_MAPBOX_RATE_LIMIT_PER_MINUTE = 30;
const PUBLIC_MAPBOX_CACHE_TTL_MS = 10 * 60 * 1000;
const publicMapboxCache = new Map<string, { expiresAt: number; value: unknown }>();
const publicMapboxRate = new Map<string, { windowStart: number; count: number }>();
const publicMapboxCacheGet = (key: string): unknown | undefined => {
  const entry = publicMapboxCache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) { publicMapboxCache.delete(key); return undefined; }
  return entry.value;
};
const publicMapboxCacheSet = (key: string, value: unknown) => {
  if (publicMapboxCache.size >= 1000) {
    const now = Date.now();
    for (const [cacheKey, entry] of publicMapboxCache) if (entry.expiresAt <= now) publicMapboxCache.delete(cacheKey);
    if (publicMapboxCache.size >= 1000) publicMapboxCache.delete(publicMapboxCache.keys().next().value as string);
  }
  publicMapboxCache.set(key, { expiresAt: Date.now() + PUBLIC_MAPBOX_CACHE_TTL_MS, value });
};
const publicMapboxRateLimited = (req: Request): boolean => {
  const ip = requestIp(req) || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const current = publicMapboxRate.get(ip);
  if (!current || now - current.windowStart >= 60_000) {
    publicMapboxRate.set(ip, { windowStart: now, count: 1 });
    if (publicMapboxRate.size > 10000) for (const [key, value] of publicMapboxRate) if (now - value.windowStart >= 60_000) publicMapboxRate.delete(key);
    return false;
  }
  current.count += 1;
  return current.count > PUBLIC_MAPBOX_RATE_LIMIT_PER_MINUTE;
};
const mapboxRateLimitResponse = (res: Response) => res.status(429).json({ error: 'Muitas consultas de endereço/rota nesta conexão. Aguarde um minuto e tente novamente.' });
  const normalizeMapboxFeatures = (features: any[]) => features.filter((item: any) => {
    const coordinates = item.geometry?.coordinates || item.center;
    return Array.isArray(coordinates) && coordinates.length >= 2 && Number.isFinite(Number(coordinates[0])) && Number.isFinite(Number(coordinates[1]));
  }).map((item: any) => {
    const properties = item.properties || {};
    const context = properties.context || item.context || {};
    const getContext = (key: string, legacyPrefix: string) => {
      if (Array.isArray(context)) return context.find((entry: any) => entry.id?.startsWith(legacyPrefix))?.text;
      return context[key]?.name || context[key]?.text || context[key]?.address;
    };
    const coordinates = item.geometry?.coordinates || item.center;
    const address = properties.address || item.address || properties.name || item.text || item.place_name || properties.full_address;
    return {
      id: item.id || properties.mapbox_id,
      placeName: properties.full_address || item.place_name || address,
      address,
      number: (typeof properties.address === 'string' ? properties.address : '')?.match(/\d+/)?.[0] || (typeof item.address === 'string' ? item.address : '')?.match(/\d+/)?.[0],
      neighborhood: getContext('neighborhood', 'neighborhood') || getContext('locality', 'locality'),
      zipCode: getContext('postcode', 'postcode'),
      city: getContext('place', 'place') || getContext('district', 'district'),
      state: getContext('region', 'region'),
      lng: Number(properties.coordinates?.longitude ?? coordinates[0]),
      lat: Number(properties.coordinates?.latitude ?? coordinates[1])
    };
  });

  const geocodeWithMapbox = async (query: string, token: string) => {
    const encodedQuery = encodeURIComponent(query);
    const params = `country=br&language=pt-BR&limit=5&access_token=${encodeURIComponent(token)}`;

    // The v5 endpoint is stable for address autocomplete. The former v6 URL
    // used the query as a path segment and could return an empty 200 response,
    // which made the UI silently hide all suggestions.
    const v5Response = await fetch(`https://api.mapbox.com/geocoding/v5/mapbox.places/${encodedQuery}.json?${params}`);
    const v5Data = await v5Response.json().catch(() => ({}));
    if (v5Response.ok) {
      const results = normalizeMapboxFeatures(v5Data.features || []);
      if (results.length > 0) return results;
    }

    // Keep a correctly-shaped v6 fallback for accounts where v5 is disabled.
    const v6Response = await fetch(`https://api.mapbox.com/search/geocode/v6/forward?q=${encodedQuery}&${params}`);
    const v6Data = await v6Response.json().catch(() => ({}));
    if (v6Response.ok) return normalizeMapboxFeatures(v6Data.features || []);
    throw new Error('Mapbox geocoding request failed');
  };

  const handleGeocode = async (req: AuthenticatedRequest, res: Response) => {
    const query = String(req.query.q || '').trim().slice(0, 180);
    if (query.length < 3) return res.json([]);
    const cacheKey = `geocode:${query.toLowerCase()}`;
    const cached = publicMapboxCacheGet(cacheKey);
    if (cached !== undefined) return res.json(cached);
    if (publicMapboxRateLimited(req)) return mapboxRateLimitResponse(res);
    const token = db.saasGlobalConfig.mapboxConfig?.apiKey || process.env.MAPBOX_ACCESS_TOKEN || '';
    if (!token) return res.status(503).json({ error: 'Mapbox não configurado.' });
    try {
      const results = await geocodeWithMapbox(query, token);
      publicMapboxCacheSet(cacheKey, results);
      return res.json(results);
    } catch {
      return res.status(502).json({ error: 'Falha de comunicação com o Mapbox.' });
    }
  };

  apiRouter.get('/mapbox/geocode', handleGeocode);
  apiRouter.get('/mapbox/geocode-tracking', handleGeocode);
apiRouter.get('/mapbox/directions', async (req: AuthenticatedRequest, res: Response) => {
  const origin = String(req.query.origin || '').split(',').map(Number); const destination = String(req.query.destination || '').split(',').map(Number);
  const token = db.saasGlobalConfig.mapboxConfig?.apiKey || process.env.MAPBOX_ACCESS_TOKEN || '';
  if (origin.length !== 2 || destination.length !== 2 || origin.some(Number.isNaN) || destination.some(Number.isNaN)) return res.status(400).json({ error: 'Coordenadas de origem e destino inválidas.' });
  const cacheKey = `directions:${origin.map(value => value.toFixed(5)).join(',')};${destination.map(value => value.toFixed(5)).join(',')}`;
  const cached = publicMapboxCacheGet(cacheKey);
  if (cached !== undefined) return res.json(cached);
  if (publicMapboxRateLimited(req)) return mapboxRateLimitResponse(res);
  if (!token) return res.status(503).json({ error: 'Mapbox não configurado.' });
  try { const response = await fetch(`https://api.mapbox.com/directions/v5/mapbox/driving/${origin.join(',')};${destination.join(',')}?overview=full&geometries=geojson&access_token=${encodeURIComponent(token)}`); const data: any = await response.json().catch(() => ({})); if (!response.ok || !data.routes?.[0]) return res.status(502).json({ error: 'Não foi possível calcular a rota no Mapbox.' }); const route = data.routes[0]; const payload = { distanceKm: Number(route.distance || 0) / 1000, estimatedMinutes: Number(route.duration || 0) / 60, geometry: route.geometry || null, source: 'MAPBOX' }; publicMapboxCacheSet(cacheKey, payload); return res.json(payload); } catch { return res.status(502).json({ error: 'Falha de comunicação com o Mapbox.' }); }
  });
apiRouter.get('/public/mapbox/geocode', async (req: AuthenticatedRequest, res: Response) => {
  const query = String(req.query.q || '').trim().slice(0, 180);
  const token = db.saasGlobalConfig.mapboxConfig?.apiKey || process.env.MAPBOX_ACCESS_TOKEN || '';
  if (query.length < 3) return res.json([]);
  const cacheKey = `public-geocode:${query.toLowerCase()}`;
  const cached = publicMapboxCacheGet(cacheKey);
  if (cached !== undefined) return res.json(cached);
  if (publicMapboxRateLimited(req)) return mapboxRateLimitResponse(res);
  if (!token) return res.status(503).json({ error: 'Mapbox não configurado.' });
  try {
    const response = await fetch(`https://api.mapbox.com/geocoding/v5/mapbox.places/${encodeURIComponent(query)}.json?country=br&language=pt-BR&limit=5&access_token=${encodeURIComponent(token)}`);
    if (!response.ok) return res.status(502).json({ error: 'Não foi possível consultar o Mapbox.' });
    const data = await response.json() as { features?: Array<{ id: string; place_name: string; center?: [number, number]; text?: string; address?: string; properties?: { address?: string }; context?: Array<{ id: string; text: string }> }> };
    const results = (data.features || []).filter(item => item.center).map(item => {
      const context = item.context || [];
      const find = (prefix: string) => context.find(c => c.id.startsWith(prefix))?.text;
      // In Mapbox v5, `address` is often only the house number and `text` is
      // the street. Keep both so selecting "Rua ... 193" never loses 193.
      const rawNumber = item.address || item.properties?.address || '';
      const number = rawNumber.match(/^\d+[A-Za-z]?(?:[-/]\d+[A-Za-z]?)?/)?.[0]
        || item.place_name.match(/(?:^|,\s*|\s)(\d+[A-Za-z]?(?:[-/]\d+[A-Za-z]?)?)(?:\s|,|$)/)?.[1];
      const street = item.text || item.place_name.split(',')[0] || item.place_name;
      const streetParts = street.split(/\s+/).map(part => part.replace(/[,.]$/, ''));
      const address = number && !streetParts.includes(number) ? `${street} ${number}` : street;
      return { id: item.id, placeName: item.place_name, address, number, neighborhood: find('neighborhood') || find('locality'), zipCode: find('postcode'), city: find('place') || find('district'), state: find('region'), lng: item.center![0], lat: item.center![1] };
    });
    publicMapboxCacheSet(cacheKey, results);
    return res.json(results);
  } catch {
    return res.status(502).json({ error: 'Falha de comunicação com o Mapbox.' });
  }
});
apiRouter.get('/mapbox/client-config', (req: AuthenticatedRequest, res: Response) => {
  const token = db.saasGlobalConfig.mapboxConfig?.apiKey || process.env.MAPBOX_ACCESS_TOKEN || '';
  const isPublicToken = token.startsWith('pk.');
  return res.json({ enabled: Boolean(db.saasGlobalConfig.mapboxConfig?.enabled && isPublicToken), apiKey: isPublicToken ? token : '', defaultStyle: db.saasGlobalConfig.mapboxConfig?.defaultStyle || 'streets-v12', defaultZoom: db.saasGlobalConfig.mapboxConfig?.defaultZoom || 12 });
});
apiRouter.get('/public/mapbox/client-config', (_req: AuthenticatedRequest, res: Response) => {
  const token = db.saasGlobalConfig.mapboxConfig?.apiKey || process.env.MAPBOX_ACCESS_TOKEN || '';
  const isPublicToken = token.startsWith('pk.');
  return res.json({ enabled: Boolean(db.saasGlobalConfig.mapboxConfig?.enabled && isPublicToken), apiKey: isPublicToken ? token : '', defaultStyle: db.saasGlobalConfig.mapboxConfig?.defaultStyle || 'streets-v12', defaultZoom: db.saasGlobalConfig.mapboxConfig?.defaultZoom || 12 });
});
apiRouter.get('/public/cep', async (req: AuthenticatedRequest, res: Response) => {
  const cep = String(req.query.cep || '').replace(/\D/g, '').slice(0, 8);
  if (cep.length !== 8) return res.status(400).json({ error: 'Informe um CEP válido com 8 dígitos.' });
  try {
    const response = await fetch(`https://viacep.com.br/ws/${cep}/json/`, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
    if (!response.ok) return res.status(502).json({ error: 'Não foi possível consultar o CEP.' });
    const data: any = await response.json();
    if (data.erro) return res.status(404).json({ error: 'CEP não encontrado.' });
    return res.json({ zipCode: cep, address: data.logradouro || '', neighborhood: data.bairro || '', city: data.localidade || '', state: data.uf || '', complement: data.complemento || '' });
  } catch {
    return res.status(502).json({ error: 'Serviço de CEP indisponível no momento.' });
  }
});
apiRouter.get('/public/freights', (req: AuthenticatedRequest, res: Response) => {
  // Vitrine aberta a todos; motorista logado recebe distância/selos.
  // Nenhum frete é filtrado por localização — ela só ordena e destaca.
  const viewer = optionalShowcaseUser(req);
  res.setHeader('Cache-Control', 'private, no-store');
  res.json(db.freights.filter(isPublicFreight).map(freight => publicFreightSummaryForViewer(freight, viewer)));
});
const publicTrackingPayload = (freight: Freight) => {
  const policy = db.tenants.find(tenant => tenant.id === freight['tenant' + 'Id'])?.publicTracking || db.saasGlobalConfig.publicTracking || { enabled: true, precision: 'APPROXIMATE' as const, allowedFields: ['route', 'status', 'vehicle', 'driver', 'location', 'stops'] as const };
  const allowed = new Set(policy.allowedFields);
  const location = freight.currentLocation && allowed.has('location') ? {
    ...freight.currentLocation,
    lat: policy.precision === 'EXACT' ? freight.currentLocation.lat : Number(freight.currentLocation.lat.toFixed(2)),
    lng: policy.precision === 'EXACT' ? freight.currentLocation.lng : Number(freight.currentLocation.lng.toFixed(2))
  } : undefined;
  return {
    id: freight.id,
    code: freight.code,
    tenantName: freight.tenantName,
    origin: allowed.has('route') ? { city: freight.origin.city, state: freight.origin.state, address: freight.origin.address, date: freight.origin.date, timeWindow: freight.origin.timeWindow } : undefined,
    destination: allowed.has('route') ? { city: freight.destination.city, state: freight.destination.state, address: freight.destination.address, date: freight.destination.date, timeWindow: freight.destination.timeWindow } : undefined,
    distanceKm: freight.distanceKm,
    cargo: { description: freight.cargo.description, type: freight.cargo.type, weightKg: freight.cargo.weightKg, volumeCount: freight.cargo.volumeCount },
    status: allowed.has('status') ? freight.status : undefined,
    assignedDriverName: allowed.has('driver') ? freight.assignedDriverName : undefined,
    assignedVehiclePlate: allowed.has('vehicle') ? freight.assignedVehiclePlate : undefined,
    assignedVehicleModel: allowed.has('vehicle') ? freight.assignedVehicleModel : undefined,
    currentLocation: location,
    trackingStops: allowed.has('stops') ? (freight.trackingStops || [
      { id: `${freight.id}-origin`, type: 'ORIGEM', city: freight.origin.city, state: freight.origin.state, status: ['EM_TRANSITO', 'ENTREGUE', 'FINALIZADO'].includes(freight.status) ? 'CONCLUIDA' : 'EM_ANDAMENTO' },
      { id: `${freight.id}-destination`, type: 'DESTINO', city: freight.destination.city, state: freight.destination.state, status: ['ENTREGUE', 'FINALIZADO'].includes(freight.status) ? 'CONCLUIDA' : 'PENDENTE' }
    ]) : [],
    statusUpdatedAt: freight.updatedAt
  };
};
// Mesma política para GET e SSE: token válido, não revogado/expirado e
// rastreamento público ligado na empresa (ou no padrão global).
const resolvePublicTrackingFreight = (token: string): Freight | undefined => {
  if (!/^[a-f0-9]{32}$/i.test(token)) return undefined;
  const freight = db.freights.find(item => (isPublicFreight(item) || isPublicTrackingFreight(item)) && item.publicTrackingToken === token && publicTrackingTokenValid(item));
  if (!freight) return undefined;
  const tenantPolicy = db.tenants.find(tenant => tenant.id === freight.tenantId)?.publicTracking;
  if (tenantPolicy?.enabled === false || (!tenantPolicy && db.saasGlobalConfig.publicTracking?.enabled === false)) return undefined;
  return freight;
};
apiRouter.get('/public/tracking/:token', (req: AuthenticatedRequest, res: Response) => {
  const token = String(req.params.token || '').trim();
  const freight = resolvePublicTrackingFreight(token);
  if (!freight) return res.status(404).json({ error: 'Rastreamento público não encontrado ou encerrado.' });
  return res.json(publicTrackingPayload(freight));
});
apiRouter.get('/public/tracking/:token/events', (req: AuthenticatedRequest, res: Response) => {
  const token = String(req.params.token || '').trim();
  const freight = resolvePublicTrackingFreight(token);
  if (!freight) return res.status(404).json({ error: 'Rastreamento público não encontrado ou encerrado.' });
  res.setHeader('Content-Type', 'text/event-stream'); res.setHeader('Cache-Control', 'no-cache, no-transform'); res.setHeader('Connection', 'keep-alive'); res.flushHeaders?.();
  const listeners = trackingSubscribers.get(token) || new Set<Response>(); listeners.add(res); trackingSubscribers.set(token, listeners);
  res.write(`event: tracking\ndata: ${JSON.stringify(publicTrackingPayload(freight))}\n\n`);
  const heartbeat = setInterval(() => { try { res.write(': heartbeat\\n\\n'); } catch { clearInterval(heartbeat); } }, 25000);
  req.on('close', () => { clearInterval(heartbeat); listeners.delete(res); if (!listeners.size) trackingSubscribers.delete(token); });
});
apiRouter.get('/public/expenses/:token', (req: AuthenticatedRequest, res: Response) => {
  const token = String(req.params.token || '').trim();
  if (!/^[a-f0-9]{32,64}$/i.test(token)) return res.status(404).json({ error: 'Documento não encontrado.' });
  const report = (db.tripExpenses || []).find(reportItem => reportItem.publicToken === token && !reportItem.archivedAt && publicExpenseLinkValid(reportItem));
  if (!report) return res.status(404).json({ error: 'Documento não encontrado ou indisponível.' });
  const reportTenant = (report as any)['tenant' + 'Id'];
  const company = reportTenant ? db.tenants.find(tenantRecord => tenantRecord.id === reportTenant) : undefined;
  return res.json({
    publicCode: report.publicCode,
    companyName: company?.name || db.saasGlobalConfig.systemName || 'Atendo One',
    companyCnpj: company?.cnpj || '',
    driverName: report.driverName,
    vehiclePlate: report.vehiclePlate || '',
    freightCode: report.freightCode || 'Avulso',
    startDate: report.startDate,
    endDate: report.endDate,
    tripDays: report.tripDays,
    totalKm: report.totalKm,
    initialKm: report.initialKm,
    finalKm: report.finalKm,
    averageKmPerLiter: report.averageKmPerLiter,
    advanceAmount: report.advanceAmount,
    totalExpenses: report.totalExpenses,
    balanceAmount: report.balanceAmount,
    balanceStatus: report.balanceStatus,
    status: report.status,
    items: (report.items || []).map(item => ({ category: item.category, date: item.date, description: item.description, establishmentName: item.establishmentName, amount: item.amount })),
    createdAt: report.createdAt
  });
});
// Interesse público em frete: NADA é criado (conta, motorista, interesse ou
// vínculo) antes do OTP verificado. A solicitação fica pendente só em memória;
// a materialização acontece no /auth/verify-otp, com rollback se falhar.
const PUBLIC_INTEREST_RATE_WINDOW_MS = 10 * 60 * 1000;
const publicFreightInterestIpLimiter = rateLimit({
  windowMs: PUBLIC_INTEREST_RATE_WINDOW_MS,
  limit: 5,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Muitas solicitações de interesse nesta conexão. Aguarde alguns minutos antes de tentar novamente.' }
});
interface PendingFreightInterest {
  freightId: string;
  name: string;
  phone: string;
  code: string;
  expiresAt: number;
  failedAttempts: number;
}
const pendingFreightInterests = new Map<string, PendingFreightInterest>();

// Cria conta/vínculo/interesse após OTP verificado. Não sobrescreve nome de
// cadastro existente. Em qualquer falha, desfaz o que foi criado (rollback).
function materializeFreightInterest(pending: PendingFreightInterest, ip?: string): { user: User } | { error: string; status: number } {
  const freight = db.freights.find(item => item.id === pending.freightId);
  if (!freight || !isPublicFreight(freight) || freight.publicInterestEnabled === false) {
    return { error: 'Frete público não encontrado ou interesse encerrado.', status: 409 };
  }
  const cleanPhone = normalizePhoneForLookup(pending.phone);
  const phoneMatches = db.users.filter(user => normalizePhoneForLookup(user.phone) === cleanPhone);
  if (phoneMatches.length > 1) return { error: 'Este telefone está associado a mais de uma conta. Solicite suporte para evitar uma vinculação incorreta.', status: 409 };
  const existingUser = phoneMatches[0];
  if (existingUser && existingUser.role !== 'MOTORISTA') return { error: 'Este telefone já está associado a outro tipo de conta e não pode ser duplicado como motorista.', status: 409 };
  if (existingUser?.status === 'BLOQUEADO') return { error: 'Sua conta está bloqueada. Entre em contato com o administrador.', status: 403 };
  let driver = existingUser?.driverId ? db.drivers.find(item => item.id === existingUser!.driverId || item.userId === existingUser!.id) : undefined;
  if (existingUser && !driver) return { error: 'Este telefone está associado a uma conta de motorista sem perfil completo. Solicite suporte.', status: 409 };
  if (driver) {
    const existingInterest = db.freightInterests.find(item => item.freightId === freight.id && item.driverId === driver!.id && ['PENDENTE', 'APROVADO'].includes(item.status));
    if (existingInterest) return { error: existingInterest.status === 'APROVADO' ? 'Este motorista já foi aprovado para o frete.' : 'Já existe uma solicitação pendente para este frete.', status: 409 };
    const companyLink = db.getDriverCompanyLink(driver.id, freight.tenantId);
    const freightLink = db.getDriverCompanyLink(driver.id, freight.tenantId, freight.id);
    if (companyLink?.status === 'BLOQUEADO' || freightLink?.status === 'BLOQUEADO') return { error: 'A empresa bloqueou novas solicitações deste motorista.', status: 403 };
  }
  const now = new Date().toISOString();
  let createdUser: User | undefined;
  let createdDriver: Driver | undefined;
  let createdInterest: FreightInterest | undefined;
  let createdLinkId: string | undefined;
  const previousLink = driver ? db.getDriverCompanyLink(driver.id, freight.tenantId, freight.id) : undefined;
  const previousLinkSnapshot = previousLink ? { ...previousLink } : undefined;
  try {
    let user = existingUser;
    if (!user) {
      const userId = `user-driver-public-${randomUUID()}`;
      const driverId = `driver-public-${randomUUID()}`;
      createdUser = { id: userId, tenantId: null, name: pending.name, email: '', phone: pending.phone, role: 'MOTORISTA', status: 'PENDENTE', accountType: 'REAL', readOnly: false, driverId, lastLoginAt: null, createdAt: now } as User;
      createdDriver = { id: driverId, userId, tenantId: null, name: pending.name, cpf: '', rg: '', birthDate: '', phone: pending.phone, email: '', zipCode: '', address: '', city: '', state: '', cnh: '', cnhCategory: 'B', cnhExpiresAt: '', status: 'PENDENTE', rating: 0, completedTrips: 0, vehiclesCount: 0, createdAt: now } as Driver;
      db.users.push(createdUser);
      db.drivers.push(createdDriver);
      user = createdUser;
      driver = createdDriver;
    } else if (driver && !driver.name) {
      driver.name = pending.name;
    }
    if (!driver || !user) throw new Error('Não foi possível preparar o cadastro do motorista.');
    createdInterest = { id: `freight-interest-${randomUUID()}`, freightId: freight.id, driverId: driver.id, userId: user.id, tenantId: freight.tenantId, status: 'PENDENTE', profileCompleted: false, createdAt: now, updatedAt: now };
    db.freightInterests.unshift(createdInterest);
    const link = db.upsertDriverCompanyLink({ driverId: driver.id, tenantId: freight.tenantId, status: 'PENDENTE', scope: 'FRETE', source: 'FREIGHT_INTEREST', freightId: freight.id });
    if (!previousLink) createdLinkId = link.id;
    db.addAuditLog({ ip, tenantId: freight.tenantId, userId: user.id, userName: user.name, userRole: 'MOTORISTA', action: 'INTERESSE_FRETE', entity: 'FreightInterest', entityId: createdInterest.id, details: `Solicitação de interesse no frete ${freight.code} criada após validação do telefone para análise da empresa.` });
    return { user };
  } catch (error) {
    // Rollback completo do que esta chamada criou.
    if (createdInterest) db.freightInterests = db.freightInterests.filter(item => item.id !== createdInterest!.id);
    if (createdLinkId) db.driverCompanyLinks = db.driverCompanyLinks.filter(item => item.id !== createdLinkId);
    else if (previousLink && previousLinkSnapshot) Object.assign(previousLink, previousLinkSnapshot);
    if (createdDriver) db.drivers = db.drivers.filter(item => item.id !== createdDriver!.id);
    if (createdUser) db.users = db.users.filter(item => item.id !== createdUser!.id);
    return { error: 'Não foi possível concluir a solicitação de interesse. Tente novamente.', status: 500 };
  }
}

apiRouter.post('/public/freights/:id/interest', publicFreightInterestIpLimiter, async (req: AuthenticatedRequest, res: Response) => {
  const freight = db.freights.find(item => item.id === req.params.id);
  if (!freight || !isPublicFreight(freight)) return res.status(404).json({ error: 'Frete público não encontrado ou encerrado.' });
  if (freight.publicInterestEnabled === false) return res.status(403).json({ error: 'A empresa encerrou as solicitações de interesse neste frete.' });
  const name = String(req.body?.name || '').trim().slice(0, 160);
  const phone = String(req.body?.phone || '').trim();
  if (name.length < 5 || normalizePublicIdentity(phone).length < 10) return res.status(400).json({ error: 'Informe nome completo e telefone válido.' });
  if (req.body?.termsAccepted !== true || req.body?.privacyAccepted !== true) return res.status(400).json({ error: 'É necessário aceitar os Termos de Uso e a Política de Privacidade.' });
  const cleanPhone = normalizePhoneForLookup(phone);
  if (!isValidBrazilianLoginPhone(cleanPhone)) return res.status(400).json({ error: 'Informe um telefone brasileiro válido com DDD.' });
  const lastInterestAttempt = publicInterestAttempts.get(cleanPhone);
  if (lastInterestAttempt && Date.now() - lastInterestAttempt < PUBLIC_INTEREST_RATE_WINDOW_MS) return res.status(429).json({ error: 'Já recebemos uma solicitação para este telefone. Aguarde alguns minutos antes de tentar novamente.' });
  if (otpDailyLimitReached(cleanPhone)) return res.status(429).json({ error: 'Limite diário de códigos para este telefone atingido. Tente novamente amanhã.' });
  // Pré-checagens sem mutar nada (nome de cadastro existente nunca é tocado).
  const phoneMatches = db.users.filter(user => normalizePhoneForLookup(user.phone) === cleanPhone);
  const phoneOwner = phoneMatches[0];
  const existingDriver = phoneOwner?.driverId ? db.drivers.find(item => item.id === phoneOwner!.driverId || item.userId === phoneOwner!.id) : undefined;
  const existingInterest = existingDriver ? db.freightInterests.find(item => item.freightId === freight.id && item.driverId === existingDriver.id && ['PENDENTE', 'APROVADO'].includes(item.status)) : undefined;
  const companyLink = existingDriver ? db.getDriverCompanyLink(existingDriver.id, freight.tenantId) : undefined;
  const freightLink = existingDriver ? db.getDriverCompanyLink(existingDriver.id, freight.tenantId, freight.id) : undefined;
  const interestBlocked = phoneMatches.length > 1
    || (phoneOwner && phoneOwner.role !== 'MOTORISTA')
    || (phoneOwner && !existingDriver)
    || Boolean(existingInterest)
    || companyLink?.status === 'BLOQUEADO' || freightLink?.status === 'BLOQUEADO'
    || phoneOwner?.status === 'BLOQUEADO';
  if (interestBlocked) {
    // Resposta idêntica à de sucesso, sem enviar código e sem revelar se o
    // telefone já tem conta, interesse ou bloqueio. Cooldown evita sondagem.
    publicInterestAttempts.set(cleanPhone, Date.now());
    return res.status(201).json({ success: true, message: 'Se os dados estiverem corretos, você receberá um código pelo WhatsApp para continuar.' });
  }
  publicInterestAttempts.set(cleanPhone, Date.now());
  if (publicInterestAttempts.size > 10000) { for (const [key, timestamp] of publicInterestAttempts) if (Date.now() - timestamp >= PUBLIC_INTEREST_RATE_WINDOW_MS) publicInterestAttempts.delete(key); }
  const code = randomInt(100000, 1000000).toString();
  recordOtpSend(cleanPhone);
  pendingFreightInterests.set(cleanPhone, { freightId: freight.id, name, phone, code, expiresAt: Date.now() + 5 * 60 * 1000, failedAttempts: 0 });
  const waResult = await sendToWhatsAppGateway(resolveWhatsAppConfig(freight.tenantId), { number: cleanPhone, body: `Atendo One: seu código para concluir o cadastro de interesse no frete ${freight.code} é ${code}. Válido por 5 minutos.`, externalKey: `freight-interest-${randomUUID()}` });
  if (!waResult.success) {
    // Rollback: nenhuma conta/vínculo foi criado e a pendência é descartada.
    pendingFreightInterests.delete(cleanPhone);
    publicInterestAttempts.delete(cleanPhone);
    return res.status(502).json({ error: 'Não foi possível enviar o código pelo WhatsApp. Solicite novamente em alguns instantes.' });
  }
  res.status(201).json({ success: true, message: 'Se os dados estiverem corretos, você receberá um código pelo WhatsApp para continuar.' });
});
const publicDriverRegistrationLimiter = rateLimit({
  windowMs: PUBLIC_INTEREST_RATE_WINDOW_MS,
  limit: 5,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Muitos cadastros iniciados nesta conexão. Aguarde alguns minutos antes de tentar novamente.' }
});
apiRouter.post('/public/drivers/register', publicDriverRegistrationLimiter, async (req: AuthenticatedRequest, res: Response) => {
  const name = String(req.body?.name || '').trim();
  const email = String(req.body?.email || '').trim().toLowerCase();
  const phone = String(req.body?.phone || '').trim();
  const cpf = normalizePublicIdentity(req.body?.cpf);
  const cnh = normalizePublicIdentity(req.body?.cnh);
  const city = String(req.body?.city || '').trim();
  const state = String(req.body?.state || '').trim().toUpperCase();
  const category = String(req.body?.cnhCategory || '').trim().toUpperCase();
  const cnhExpiresAt = String(req.body?.cnhExpiresAt || '').trim();
  const cleanPhone = normalizePhoneForLookup(phone);
  const emailAtIndex = email.indexOf('@');
  const emailDomainDot = email.indexOf('.', emailAtIndex + 1);
  const emailLooksValid = email.length <= 254 && emailAtIndex > 0 && emailAtIndex === email.lastIndexOf('@') && emailDomainDot > emailAtIndex + 1 && emailDomainDot < email.length - 1 && !email.includes(' ');
  if (name.length < 5 || name.length > 160 || !emailLooksValid || !isValidBrazilianLoginPhone(cleanPhone) || !isValidCpf(cpf) || cnh.length < 9 || cnh.length > 20 || city.length < 2 || city.length > 120 || !BRAZILIAN_UFS.has(state) || !['B', 'C', 'D', 'E'].includes(category) || !cnhExpiresAt) return res.status(400).json({ error: 'Preencha corretamente nome, e-mail, telefone, CPF, CNH, categoria, validade, cidade e UF.' });
  if (req.body?.termsAccepted !== true || req.body?.privacyAccepted !== true) return res.status(400).json({ error: 'É necessário aceitar os Termos de Uso e a Política de Privacidade.' });
  const lastAttempt = publicDriverRegistrationAttempts.get(cleanPhone);
  if (lastAttempt && Date.now() - lastAttempt < PUBLIC_INTEREST_RATE_WINDOW_MS) return res.status(429).json({ error: 'Já recebemos um cadastro para este telefone. Aguarde alguns minutos antes de tentar novamente.' });
  if (otpDailyLimitReached(cleanPhone)) return res.status(429).json({ error: 'Limite diário de códigos para este telefone atingido. Tente novamente amanhã.' });
  const duplicateRegistration = db.users.some(user => user.email?.trim().toLowerCase() === email || normalizePhoneForLookup(user.phone) === cleanPhone)
    || db.drivers.some(driver => normalizePublicIdentity(driver.cpf) === cpf || normalizePublicIdentity(driver.cnh) === cnh);
  if (duplicateRegistration) {
    // Mesma resposta do sucesso, sem criar conta nem enviar código: não
    // revela se e-mail/telefone/CPF/CNH já possuem cadastro.
    publicDriverRegistrationAttempts.set(cleanPhone, Date.now());
    return res.status(201).json({ success: true, message: 'Se os dados estiverem corretos, você receberá um código pelo WhatsApp para concluir o cadastro.' });
  }
  publicDriverRegistrationAttempts.set(cleanPhone, Date.now());
  const now = new Date().toISOString();
  const userId = `user-driver-directory-${randomUUID()}`;
  const driverId = `driver-directory-${randomUUID()}`;
  const newUser: User = { id: userId, tenantId: null, name, email, phone, role: 'MOTORISTA', status: 'PENDENTE', accountType: 'REAL', readOnly: false, driverId, lastLoginAt: null, createdAt: now, termsAcceptedAt: now, privacyAcceptedAt: now, termsVersion: CURRENT_LEGAL_VERSIONS.terms, privacyVersion: CURRENT_LEGAL_VERSIONS.privacy };
  const newDriver: Driver = { id: driverId, userId, tenantId: null, name, cpf, rg: '', birthDate: '', phone, email, zipCode: '', address: '', city, state, cnh, cnhCategory: category as Driver['cnhCategory'], cnhExpiresAt, status: 'PENDENTE', rating: 0, completedTrips: 0, vehiclesCount: 0, directoryVisible: false, createdAt: now };
  db.users.push(newUser);
  db.drivers.push(newDriver);
  newDriver.registrationPendingVerification = true;
  newDriver.directoryConsentPending = req.body?.directoryConsent === true;
  const code = randomInt(100000, 1000000).toString();
  const expiresAt = Date.now() + 5 * 60 * 1000;
  recordOtpSend(cleanPhone);
  activeOTPs.set(cleanPhone, { code, expiresAt, failedAttempts: 0 });
  activeOTPs.set(userId, { code, expiresAt, failedAttempts: 0 });
  const waResult = await sendToWhatsAppGateway(resolveWhatsAppConfig(), { number: cleanPhone, body: `Atendo One: seu código para concluir o cadastro de motorista é ${code}. Válido por 5 minutos.`, externalKey: `driver-directory-${randomUUID()}` });
  if (!waResult.success) {
    db.users = db.users.filter(item => item.id !== userId);
    db.drivers = db.drivers.filter(item => item.id !== driverId);
    activeOTPs.delete(cleanPhone);
    activeOTPs.delete(userId);
    publicDriverRegistrationAttempts.delete(cleanPhone);
    await db.persistNow();
    return res.status(502).json({ error: 'Não foi possível enviar o código pelo WhatsApp. Tente novamente em alguns instantes.' });
  }
  await db.persistNow();
  return res.status(201).json({ success: true, message: 'Se os dados estiverem corretos, você receberá um código pelo WhatsApp para concluir o cadastro.' });
});
// Apply auth middleware to all authenticated /api routes.
apiRouter.use(authMiddleware);
// Every PostgreSQL query started by a request receives a server-derived tenant context.
// Super-admin global access is granted only to explicit global API namespaces.
apiRouter.use((req: AuthenticatedRequest, _res: Response, next: NextFunction) => {
  const globalSuperAdminRoute = req.user?.role === 'SUPER_ADMIN' && (
    req.path.startsWith('/saas/') ||
    req.path.startsWith('/tenants') ||
    req.path.startsWith('/analytics/') ||
    req.path === '/health/detailed' ||
    req.path.startsWith('/expenses')
  );
  runWithTenantDbContext({
    tenantId: req.user?.tenantId || null,
    isSuperAdmin: Boolean(globalSuperAdminRoute)
  }, next);
});
apiRouter.get('/health/detailed', async (req: AuthenticatedRequest, res: Response) => {
  if (req.user?.role !== 'SUPER_ADMIN') return res.status(403).json({ error: 'Apenas Super Admin.' });
  const sqlStatus = await sqlAdapter.getStatus();
  const postgresConnected = sqlAdapter.isEnabled() && sqlStatus.status === 'CONNECTED';
  return res.json({ status: 'ok', version: process.env.APP_VERSION || APP_VERSION, uptimeSeconds: Math.floor(process.uptime()), counts: { tenants: db.tenants.length, users: db.users.length, freights: db.freights.length, budgets: db.budgets.length, clients: db.clients.length, gpsLocations: db.freightLocations.length, notifications: db.notifications.length }, integrations: { mapboxConfigured: Boolean(db.saasGlobalConfig.mapboxConfig?.apiKey), cnpjWsConfigured: true, postgresConfigured: postgresConnected }, persistence: { mode: postgresConnected ? 'postgresql' : 'memory-with-snapshot', lastCheckedAt: new Date().toISOString() }, domainIsolation: { mode: process.env.RLS_DOMAIN_MODE === 'active' && process.env.NORMALIZED_DOMAIN_RLS === 'true' ? 'normalized-rls-active' : 'snapshot-transition', transactionalContext: true, appStateProtectedByRls: false }, generatedAt: new Date().toISOString() });
});
apiRouter.post('/freights/:id/public-tracking/revoke', async (req: AuthenticatedRequest, res: Response) => {
  const freight = db.freights.find(item => item['id'] === req.params.id);
  if (!freight) return res.status(404).json({ error: 'Frete não encontrado.' });
  if (req.user?.role !== 'SUPER_ADMIN' && freight.tenantId !== req.user?.tenantId) return res.status(403).json({ error: 'Acesso não autorizado.' });
  freight.publicTrackingRevokedAt = req.body?.revoked === false ? undefined : new Date().toISOString();
  freight.publicTrackingEnabled = req.body?.revoked === false;
  freight.updatedAt = new Date().toISOString(); await db.persistNow();
  return res.json({ success: true, revoked: Boolean(freight.publicTrackingRevokedAt), freightId: freight.id });
});

// Keep analytics after authMiddleware so req.user is available for the Super Admin check.
apiRouter.get('/analytics/visits', (req: AuthenticatedRequest, res: Response) => {
  if (req.user?.role !== 'SUPER_ADMIN') return res.status(403).json({ error: 'Apenas o Super Admin pode consultar analytics.' });
  const requestedDays = Number(req.query.days || 30);
  res.json(db.getVisitAnalytics(Number.isFinite(requestedDays) ? requestedDays : 30));
});

const readBackupEventSecret = (): string => {
  try {
    return fs.readFileSync(BACKUP_EVENT_SECRET_FILE, 'utf8').trim();
  } catch {
    return '';
  }
};

const verifyBackupEvent = (body: any, signatureHeader: unknown): boolean => {
  const secret = readBackupEventSecret();
  const state = String(body?.state || '');
  const timestamp = Number(body?.timestamp);
  const runId = String(body?.runId || '');
  const signature = String(signatureHeader || '').replace(/^sha256=/, '').trim().toLowerCase();
  if (!secret || !BACKUP_STATE_VALUES.has(state) || !Number.isSafeInteger(timestamp) || !isSafeRunId(runId) || !/^[0-9a-f]{64}$/.test(signature)) return false;
  if (Math.abs(Date.now() - timestamp * 1000) > BACKUP_EVENT_MAX_SKEW_MS) return false;
  const signingInput = `${timestamp}.${state}.${runId}`;
  const expected = createHmac('sha256', secret).update(signingInput).digest('hex');
  try {
    return timingSafeEqual(Buffer.from(signature, 'utf8'), Buffer.from(expected, 'utf8'));
  } catch {
    return false;
  }
};

const sendBackupWhatsAppAlert = async (state: 'SUCCESS' | 'ERROR', backupName: string, errorCode: string, runId: string): Promise<{ sent: boolean; message: string }> => {
  const config = backupNotificationConfig();
  const shouldSend = config.enabled && config.whatsappEnabled && Boolean(config.whatsappPhone) && (state === 'ERROR' ? config.notifyOnFailure : config.notifyOnSuccess);
  if (!shouldSend) return { sent: false, message: 'Alerta WhatsApp desativado para este evento.' };
  const when = new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
  const body = state === 'ERROR'
    ? `Atendo One: o backup diário apresentou falha em ${when}. Código: ${errorCode || 'BACKUP_FAILED'}. Consulte o painel Super Admin.`
    : `Atendo One: o backup diário foi concluído em ${when}. Cópia: ${backupName}. Retenção local validada.`;
  try {
    const result = await sendToWhatsAppGateway(resolveWhatsAppConfig(), {
      number: config.whatsappPhone,
      body,
      externalKey: `backup-alert-${state.toLowerCase()}-${runId}`
    });
    if (!result.success) return { sent: false, message: 'Gateway WhatsApp recusou o alerta de backup.' };
    return { sent: true, message: 'Alerta WhatsApp enviado.' };
  } catch {
    return { sent: false, message: 'Falha ao enviar o alerta WhatsApp de backup.' };
  }
};

apiRouter.post('/internal/backups/event', async (req: AuthenticatedRequest, res: Response) => {
  if (!verifyBackupEvent(req.body, req.headers['x-backup-signature'])) return res.status(401).json({ error: 'Evento de backup não autorizado.' });
  const state = String(req.body?.state || '');
  if (!['SUCCESS', 'ERROR'].includes(state)) return res.status(400).json({ error: 'Estado de backup inválido.' });
  const backupName = String(req.body?.backupName || '');
  const errorCode = String(req.body?.errorCode || '').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 40);
  const runId = String(req.body?.runId || '');
  if (backupName && !isSafeBackupName(backupName)) return res.status(400).json({ error: 'Nome de backup inválido.' });
  const alert = await sendBackupWhatsAppAlert(state as 'SUCCESS' | 'ERROR', backupName, errorCode, runId);
  if (state === 'ERROR') {
    db.addErrorLog({ service: 'backup', route: 'internal/backups/event', method: 'POST', event: 'BACKUP_FAILED', message: 'O backup local informou uma falha; consulte o monitor do Super Admin.' });
  }
  console.info('[Backup] Evento recebido', { state, alertSent: alert.sent });
  return res.json({ received: true, alertSent: alert.sent });
});

apiRouter.get('/notification-consent', (req: AuthenticatedRequest, res: Response) => {
  if (!req.user) return res.status(401).json({ error: 'Não autenticado.' });
  const consent = req.user.notificationConsents || { email: true, whatsapp: false };
  return res.json({ email: consent.email !== false, whatsapp: consent.whatsapp === true, updatedAt: consent.updatedAt || null });
});

apiRouter.put('/notification-consent', async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user) return res.status(401).json({ error: 'Não autenticado.' });
  if (isPublicDemoUser(req.user)) return res.status(403).json({ code: 'DEMO_FEATURE_RESTRICTED', error: 'O ambiente de demonstração não permite alterar preferências de comunicação.' });
  const current = req.user.notificationConsents || { email: true, whatsapp: false };
  const consent = {
    email: req.body?.email === undefined ? current.email !== false : Boolean(req.body.email),
    whatsapp: req.body?.whatsapp === true,
    updatedAt: new Date().toISOString(),
    source: 'USER' as const
  };
  req.user.notificationConsents = consent;
  db.addAuditLog({ ip: requestIp(req), tenantId: req.user.tenantId || undefined, userId: req.user.id, userName: req.user.name, userRole: req.user.role, action: 'ATUALIZAR_CONSENTIMENTO_NOTIFICACOES', entity: 'User', entityId: req.user.id, details: `Preferências de canal alteradas: e-mail ${consent.email ? 'ativo' : 'inativo'}; WhatsApp ${consent.whatsapp ? 'autorizado' : 'não autorizado'}.` });
  await db.persistNow();
  return res.json({ email: consent.email, whatsapp: consent.whatsapp, updatedAt: consent.updatedAt });
});

// Read-only / Test account Middleware
apiRouter.use((req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    const excludePaths = [
      '/auth/login',
      '/auth/logout',
      '/auth/request-otp',
      '/auth/verify-otp',
      '/auth/mfa/verify',
      '/auth/password-reset/request',
      '/auth/password-reset/confirm',
      '/auth/register-company',
      '/auth/verify-registration',
      '/auth/register-driver'
    ];
    if (excludePaths.includes(req.path)) {
      return next();
    }

    if (isTestOrDemoUser(req.user)) {
      return res.status(403).json({
        code: 'READ_ONLY_TEST_ACCOUNT',
        error: 'Esta conta de teste é somente leitura. Perfis criados para teste ou demonstração não possuem permissão para realizar operações de gravação ou alteração no sistema.'
      });
    }
  }
  next();
});

// Demo accounts may operate only on the fictional tenant; sensitive platform controls stay server-side blocked.
apiRouter.use((req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  if (req.user && isPublicDemoUser(req.user)) {
    const restrictedPrefixes = ['/billing/asaas', '/admin/backups', '/integrations/whatsapp', '/saas/config', '/saas/notification-templates', '/saas/ad-banners', '/tenant/notification-templates', '/tenant/report-templates', '/error-logs'];
    if (restrictedPrefixes.some(prefix => req.path === prefix || req.path.startsWith(`${prefix}/`))) {
      return res.status(403).json({ code: 'DEMO_FEATURE_RESTRICTED', error: 'Esta função não está disponível no ambiente de demonstração.' });
    }
  }
  next();
});

apiRouter.get('/admin/backups/status', async (req: AuthenticatedRequest, res: Response) => {
  if (req.user?.role !== 'SUPER_ADMIN') return res.status(403).json({ error: 'Acesso restrito ao Super Administrador.' });
  res.set('Cache-Control', 'no-store');
  return res.json(await readBackupStatus());
});

apiRouter.put('/admin/backups/notifications', async (req: AuthenticatedRequest, res: Response) => {
  if (req.user?.role !== 'SUPER_ADMIN') return res.status(403).json({ error: 'Acesso restrito ao Super Administrador.' });
  if (isTestOrDemoUser(req.user)) return res.status(403).json({ error: 'Perfis de teste não podem alterar alertas operacionais.' });
  const previousBackupNotifications = db.saasGlobalConfig.backupNotifications;
  try {
    const next = backupNotificationConfigFromInput(req.body, backupNotificationConfig());
    db.saasGlobalConfig.backupNotifications = next;
    db.addAuditLog({ ip: requestIp(req), tenantId: undefined, userId: req.user.id, userName: req.user.name, userRole: req.user.role, action: 'BACKUP_ALERT_CONFIG_UPDATED', entity: 'BackupNotificationConfig', entityId: 'global-backup-alerts', details: `Alertas de backup atualizados; WhatsApp ${next.whatsappEnabled && next.whatsappPhone ? 'habilitado' : 'desabilitado'}; falhas ${next.notifyOnFailure ? 'ativas' : 'inativas'}; sucessos ${next.notifyOnSuccess ? 'ativos' : 'inativos'}.` });
    await db.persistNow();
    return res.json({ success: true, notifications: safeBackupNotifications() });
  } catch (error: any) {
    db.saasGlobalConfig.backupNotifications = previousBackupNotifications;
    return res.status(400).json({ error: error?.message || 'Preferências de alerta de backup inválidas.' });
  }
});

apiRouter.post('/admin/backups/run', async (req: AuthenticatedRequest, res: Response) => {
  if (req.user?.role !== 'SUPER_ADMIN') return res.status(403).json({ error: 'Acesso restrito ao Super Administrador.' });
  if (isTestOrDemoUser(req.user)) return res.status(403).json({ error: 'Perfis de teste não podem iniciar backups.' });
  try {
    await fs.promises.mkdir(BACKUP_REQUEST_DIR, { recursive: true, mode: 0o700 });
    const pending = (await fs.promises.readdir(BACKUP_REQUEST_DIR)).some(name => /^manual-[A-Za-z0-9-]+\.request$/.test(name));
    const current = await readBackupStatus();
    if (pending || current.state === 'RUNNING') return res.status(409).json({ error: 'Já existe um backup manual ou diário em andamento.' });
    const requestId = randomUUID();
    const target = path.join(BACKUP_REQUEST_DIR, `manual-${requestId}.request`);
    const temporary = path.join(BACKUP_REQUEST_DIR, `.manual-${requestId}.tmp`);
    await fs.promises.writeFile(temporary, JSON.stringify({ requestedAt: new Date().toISOString() }), { encoding: 'utf8', mode: 0o600 });
    await fs.promises.rename(temporary, target);
    db.addAuditLog({ ip: requestIp(req), tenantId: undefined, userId: req.user.id, userName: req.user.name, userRole: req.user.role, action: 'BACKUP_MANUAL_REQUESTED', entity: 'BackupJob', entityId: requestId, details: 'Solicitou uma execução manual do backup local pelo painel Super Admin.' });
    await db.persistNow();
    return res.status(202).json({ success: true, requestId, status: 'QUEUED', message: 'Backup manual enfileirado. O status será atualizado pelo serviço de backup.' });
  } catch {
    return res.status(503).json({ error: 'O controle do backup não está disponível neste processo.' });
  }
});

apiRouter.post('/admin/backups/whatsapp-test', async (req: AuthenticatedRequest, res: Response) => {
  if (req.user?.role !== 'SUPER_ADMIN') return res.status(403).json({ error: 'Acesso restrito ao Super Administrador.' });
  if (isTestOrDemoUser(req.user)) return res.status(403).json({ error: 'Perfis de teste não podem enviar alertas operacionais.' });
  const config = backupNotificationConfig();
  if (!config.whatsappEnabled || !config.whatsappPhone) return res.status(400).json({ error: 'Cadastre e ative um WhatsApp de alerta antes do teste.' });
  try {
    const result = await sendToWhatsAppGateway(resolveWhatsAppConfig(), {
      number: config.whatsappPhone,
      body: `Atendo One: teste de alerta do backup realizado pelo painel Super Admin em ${new Date().toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' })}.`,
      externalKey: `backup-alert-test-${randomUUID()}`
    });
    db.addAuditLog({ ip: requestIp(req), tenantId: undefined, userId: req.user.id, userName: req.user.name, userRole: req.user.role, action: result.success ? 'BACKUP_ALERT_TEST_SENT' : 'BACKUP_ALERT_TEST_FAILED', entity: 'BackupNotificationConfig', entityId: 'global-backup-alerts', details: result.success ? 'Teste de alerta WhatsApp de backup enviado.' : 'Gateway recusou o teste de alerta WhatsApp de backup.' });
    await db.persistNow();
    return res.status(result.success ? 200 : 502).json({ success: result.success, message: result.success ? 'Mensagem de teste enviada.' : 'O gateway não confirmou a mensagem de teste.' });
  } catch {
    return res.status(502).json({ error: 'Não foi possível enviar a mensagem de teste pelo gateway WhatsApp.' });
  }
});

apiRouter.get('/public/freights/:id', (req: AuthenticatedRequest, res: Response) => {
  const freight = db.freights.find(item => item.id === req.params.id);
  if (!freight || !isPublicFreight(freight)) return res.status(404).json({ error: 'Frete público não encontrado ou encerrado.' });
  if (!req.user) return res.status(401).json({ error: 'Cadastre-se e valide seu telefone para consultar o valor.' });
  const interest = req.user.driverId ? db.freightInterests.find(item => item.freightId === freight.id && item.userId === req.user?.id && ['PENDENTE', 'APROVADO'].includes(item.status)) : undefined;
  const hasApprovedCompanyLink = db.driverCompanyLinks.some(item => item.driverId === req.user?.driverId && item.tenantId === freight.tenantId && item.scope === 'EMPRESA' && item.status === 'APROVADO');
  if (!hasApprovedCompanyLink && (!interest || interest.profileCompleted !== true)) return res.status(403).json({ error: 'É necessário concluir o cadastro do motorista antes de consultar este valor.' });
  if (!hasApprovedCompanyLink && freight.publicPriceVisibleToRegistered === false) return res.json({ ...publicFreightSummary(freight), price: null, priceAvailable: false, message: 'A empresa optou por não exibir o valor publicamente.' });
  return res.json({ ...publicFreightSummary(freight), price: freight.payment.price, priceAvailable: true });
});
apiRouter.post('/public/freights/:id/interest/complete', async (req: AuthenticatedRequest, res: Response) => {
  const user = req.user;
  if (!user || user.role !== 'MOTORISTA' || !user.driverId) return res.status(403).json({ error: 'Somente o motorista autenticado pode concluir este cadastro.' });
  const freight = db.freights.find(item => item.id === req.params.id);
  const driver = db.drivers.find(item => item.id === user.driverId || item.userId === user.id);
  if (!freight || !driver) return res.status(404).json({ error: 'Solicitação ou motorista não encontrado.' });
  const interest = db.freightInterests.find(item => item.freightId === freight.id && item.driverId === driver.id && item.status === 'PENDENTE');
  if (!interest) return res.status(404).json({ error: 'Solicitação pendente não encontrada.' });
  const body = req.body || {};
  const required = ['email', 'cpf', 'cnh', 'cnhCategory', 'cnhExpiresAt', 'city', 'state'];
  if (required.some(key => !String(body[key] || '').trim())) return res.status(400).json({ error: 'Conclua todas as informações obrigatórias do motorista.' });
  const vehicleKeys = ['vehicleType', 'vehicleBrand', 'vehicleModel', 'vehicleYear', 'vehiclePlate', 'capacityKg'];
  const hasVehicleData = vehicleKeys.some(key => String(body[key] || '').trim());
  if (hasVehicleData && vehicleKeys.some(key => !String(body[key] || '').trim())) return res.status(400).json({ error: 'Se iniciar o cadastro de veículo, preencha todos os dados do veículo ou deixe todos em branco.' });
  const cleanCpf = normalizePublicIdentity(body.cpf);
  const cleanCnh = normalizePublicIdentity(body.cnh);
  const cleanEmail = String(body.email).trim().toLowerCase();
  const duplicateDriver = db.drivers.find(item => item.id !== driver.id && ((cleanCpf && normalizePublicIdentity(item.cpf) === cleanCpf) || (cleanCnh && normalizePublicIdentity(item.cnh) === cleanCnh)));
  const duplicateEmailUser = db.users.find(item => item.id !== user.id && item.email && item.email.trim().toLowerCase() === cleanEmail);
  const duplicateEmailDriver = db.drivers.find(item => item.userId !== user.id && item.email && item.email.trim().toLowerCase() === cleanEmail);
  if (duplicateDriver) return res.status(409).json({ error: 'CPF ou CNH já cadastrada em outro motorista. Verifique os dados ou solicite suporte.' });
  if (duplicateEmailUser || duplicateEmailDriver) return res.status(409).json({ error: 'Este e-mail já está associado a outro cadastro. Use outro e-mail ou solicite suporte.' });
  const hasApprovedLink = db.driverCompanyLinks.some(item => item.driverId === driver.id && item.status === 'APROVADO');
  const nextDriverStatus = hasApprovedLink && driver.status !== 'INATIVO' ? driver.status : 'PENDENTE';
  const nextUserStatus = hasApprovedLink && user.status !== 'BLOQUEADO' ? user.status : 'PENDENTE';
  // Validar tudo (inclusive placa de outro veículo) antes de mutar qualquer
  // registro: erro aqui não pode deixar cadastro meio atualizado.
  const vehiclePlateNormalized = hasVehicleData ? normalizePublicPlate(body.vehiclePlate) : '';
  if (hasVehicleData && db.vehicles.some(item => normalizePublicPlate(item.plate) === vehiclePlateNormalized && item.driverId !== driver.id)) {
    return res.status(409).json({ error: 'Esta placa já está vinculada a outro veículo. Verifique os dados.' });
  }
  const completedAt = new Date().toISOString();
  Object.assign(driver, { name: String(body.name || driver.name).trim(), email: cleanEmail, phone: user.phone, cpf: String(body.cpf).trim(), cnh: String(body.cnh).trim(), cnhCategory: String(body.cnhCategory), cnhExpiresAt: String(body.cnhExpiresAt), city: String(body.city).trim(), state: String(body.state).trim().toUpperCase(), status: nextDriverStatus, updatedAt: completedAt });
  user.name = driver.name; user.email = driver.email; user.status = nextUserStatus; user.termsAcceptedAt = completedAt; user.privacyAcceptedAt = completedAt; user.termsVersion = CURRENT_LEGAL_VERSIONS.terms; user.privacyVersion = CURRENT_LEGAL_VERSIONS.privacy; user.updatedAt = completedAt;
  if (hasVehicleData) {
    const existingDriverVehicle = db.vehicles.find(item => item.driverId === driver.id);
    if (existingDriverVehicle) Object.assign(existingDriverVehicle, { type: String(body.vehicleType), brand: String(body.vehicleBrand).trim(), model: String(body.vehicleModel).trim(), year: Number(body.vehicleYear), plate: String(body.vehiclePlate).trim().toUpperCase(), capacityKg: Number(body.capacityKg), bodyType: String(body.bodyType || 'BAU'), renavam: String(body.vehicleRenavam || existingDriverVehicle.renavam || ''), status: 'ATIVO' });
    else db.vehicles.push({ id: `vehicle-public-${randomUUID()}`, driverId: driver.id, tenantId: null, type: String(body.vehicleType), brand: String(body.vehicleBrand).trim(), model: String(body.vehicleModel).trim(), year: Number(body.vehicleYear), plate: String(body.vehiclePlate).trim().toUpperCase(), renavam: String(body.vehicleRenavam || ''), capacityKg: Number(body.capacityKg), bodyType: String(body.bodyType || 'BAU'), status: 'ATIVO', createdAt: new Date().toISOString() } as Vehicle);
  }
  interest.profileCompleted = true;
  interest.updatedAt = completedAt;
  await db.recordLegalConsent({ userId: user.id, tenantId: freight.tenantId, termsVersion: CURRENT_LEGAL_VERSIONS.terms, privacyVersion: CURRENT_LEGAL_VERSIONS.privacy, acceptedAt: completedAt });
  db.addAuditLog({ ip: requestIp(req), tenantId: freight.tenantId, userId: user.id, userName: user.name, userRole: 'MOTORISTA', action: 'CONCLUIR_CADASTRO_INTERESSE', entity: 'FreightInterest', entityId: interest.id, details: `Cadastro complementar concluído; aguardando aprovação da empresa para o frete ${freight.code}.` });
  const companyAdmins = db.users.filter(item => item.tenantId === freight.tenantId && ['EMPRESA_SUPER_ADMIN', 'ADMIN', 'SUPERVISOR'].includes(item.role));
  void dispatchConfiguredNotification('MOTORISTA_CADASTRADO', [user, ...companyAdmins], { nome: user.name, empresa: db.tenants.find(item => item.id === freight.tenantId)?.name || '', status: user.status, freightCode: freight.code, tenantId: freight.tenantId, link: process.env.APP_URL || '' });
  await db.persistNow();
  res.json({ success: true, status: 'PENDENTE', message: 'Cadastro concluído e enviado para análise da empresa.' });
});
apiRouter.get('/driver-company-links', (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || (!['SUPER_ADMIN', 'EMPRESA_SUPER_ADMIN', 'ADMIN'].includes(req.user.role))) return res.status(403).json({ error: 'Somente administradores podem consultar documentos e vínculos de motoristas.' });
  const tenantId = req.user?.role === 'SUPER_ADMIN' ? String(req.query.tenantId || '') || undefined : req.user?.tenantId || undefined;
  if (req.user?.role !== 'SUPER_ADMIN' && !tenantId) return res.status(403).json({ error: 'Empresa não identificada.' });
  const links = db.getCompanyDriverLinks(tenantId).map(link => {
    const sourceDriver = db.drivers.find(item => item.id === link.driverId);
    // Vínculo não aprovado (PENDENTE/RECUSADO/BLOQUEADO): só dados mascarados,
    // como no lookup global. Cadastro completo só com vínculo APROVADO.
    const fullDriverAccess = req.user?.role === 'SUPER_ADMIN' || link.status === 'APROVADO';
    const driver = sourceDriver ? (fullDriverAccess ? {
      name: sourceDriver.name,
      phone: sourceDriver.phone,
      email: sourceDriver.email,
      cpf: sourceDriver.cpf,
      rg: sourceDriver.rg,
      city: sourceDriver.city,
      state: sourceDriver.state,
      cnh: sourceDriver.cnh,
      cnhCategory: sourceDriver.cnhCategory,
      cnhExpiresAt: sourceDriver.cnhExpiresAt,
      status: sourceDriver.status,
      vehiclesCount: sourceDriver.vehiclesCount
    } : { ...sanitizeDriverLookupMasked(sourceDriver), vehiclesCount: sourceDriver.vehiclesCount }) : undefined;
    const freight = link.freightId ? db.freights.find(item => item.id === link.freightId) : undefined;
    return { ...link, tenantName: db.tenants.find(item => item.id === link.tenantId)?.name || 'Empresa não identificada', driver, freightCode: freight?.code, originCity: freight?.origin.city, destinationCity: freight?.destination.city };
  });
  res.json(links);
});
apiRouter.put('/driver-company-links/:id/status', (req: AuthenticatedRequest, res: Response) => {
  if (!canManageTenantDirectory(req.user) || isTestOrDemoUser(req.user)) return res.status(403).json({ error: 'Somente administradores reais podem alterar aprovações de motoristas.' });
  const link = db.driverCompanyLinks.find(item => item.id === req.params.id);
  if (!link) return res.status(404).json({ error: 'Vínculo não encontrado.' });
  if (req.user?.role !== 'SUPER_ADMIN' && link.tenantId !== req.user?.tenantId) return res.status(403).json({ error: 'Este vínculo pertence a outra empresa.' });
  const status = String(req.body?.status || '');
  const requestedScope = String(req.body?.scope || '');
  if (!['APROVADO', 'RECUSADO', 'BLOQUEADO'].includes(status)) return res.status(400).json({ error: 'Status de vínculo inválido.' });
  if (requestedScope && !['FRETE', 'EMPRESA'].includes(requestedScope)) return res.status(400).json({ error: 'Escopo de vínculo inválido.' });
  const now = new Date().toISOString();
  const driver = db.drivers.find(item => item.id === link.driverId);
  const driverUser = driver ? db.users.find(item => item.id === driver.userId) : undefined;
  const isCompanyDecision = requestedScope === 'EMPRESA' || (link.scope === 'EMPRESA' && !link.freightId);
  let companyLink: DriverCompanyLink | undefined;
  if (isCompanyDecision && driver) {
    companyLink = db.upsertDriverCompanyLink({ driverId: link.driverId, tenantId: link.tenantId, status: status as any, scope: 'EMPRESA', source: link.source, ...(status === 'APROVADO' ? { approvedAt: now, approvedByUserId: req.user?.id } : { rejectedAt: now, rejectionReason: String(req.body?.reason || '') }) });
  }
  // A company-wide decision never changes the existing FRETE link into an EMPRESA link.
  // If the request originated from a freight interest, approval also releases that freight.
  if (!isCompanyDecision || link.scope === 'FRETE') {
    link.status = status as any;
    link.updatedAt = now;
    link.approvedAt = status === 'APROVADO' ? now : link.approvedAt;
    link.approvedByUserId = status === 'APROVADO' ? req.user?.id : link.approvedByUserId;
    link.rejectedAt = status !== 'APROVADO' ? now : link.rejectedAt;
    link.rejectionReason = status !== 'APROVADO' ? String(req.body?.reason || '') : undefined;
  }
  const interest = link.freightId ? db.freightInterests.find(item => item.driverId === link.driverId && item.freightId === link.freightId) : undefined;
  if (interest && (!isCompanyDecision || status === 'APROVADO')) {
    interest.status = status === 'APROVADO' ? 'APROVADO' : 'RECUSADO';
    interest.updatedAt = now;
    interest.reviewedAt = now;
    interest.reviewedByUserId = req.user?.id;
  }
  if (driver && status === 'APROVADO' && !isCompanyDecision) {
    driver.status = 'DISPONIVEL';
    if (driverUser) driverUser.status = 'ATIVO';
  }
  db.addAuditLog({ ip: requestIp(req), tenantId: link.tenantId, userId: req.user?.id || 'system', userName: req.user?.name || 'Sistema', userRole: req.user?.role || 'ADMIN', action: 'ATUALIZAR_VINCULO_MOTORISTA', entity: 'DriverCompanyLink', entityId: companyLink?.id || link.id, details: `Vínculo do motorista atualizado para ${status} no escopo ${isCompanyDecision ? 'EMPRESA' : 'FRETE'}. A decisão é exclusiva desta empresa.` });
  const linkedFreight = link.freightId ? db.freights.find(item => item.id === link.freightId) : undefined;
  if (driverUser && !isCompanyDecision) void dispatchConfiguredNotification('INTERESSE_FRETE', [driverUser], { nome: driverUser.name, empresa: req.tenant?.name || 'empresa responsável', status, codigoFrete: linkedFreight?.code || '', link: process.env.APP_URL || '' });
  return res.json({ success: true, link, companyLink });
});
apiRouter.delete('/driver-company-links/:id', async (req: AuthenticatedRequest, res: Response) => {
  if (!canManageTenantDirectory(req.user) || isTestOrDemoUser(req.user)) return res.status(403).json({ error: 'Somente administradores reais podem remover vínculos de motoristas.' });
  const link = db.driverCompanyLinks.find(item => item.id === req.params.id);
  if (!link || link.scope !== 'EMPRESA') return res.status(404).json({ error: 'Vínculo com a empresa não encontrado.' });
  if (req.user?.role !== 'SUPER_ADMIN' && link.tenantId !== req.user?.tenantId) return res.status(403).json({ error: 'Este vínculo pertence a outra empresa.' });
  if (link.status !== 'REMOVIDO') {
    link.status = 'REMOVIDO';
    link.updatedAt = new Date().toISOString();
    db.addAuditLog({
      ip: requestIp(req),
      tenantId: link.tenantId,
      userId: req.user?.id || 'system',
      userName: req.user?.name || 'Sistema',
      userRole: req.user?.role || 'ADMIN',
      action: 'REMOVER_VINCULO_MOTORISTA_EMPRESA',
      entity: 'DriverCompanyLink',
      entityId: link.id,
      details: `Vínculo do motorista ${link.driverId} removido desta empresa; cadastro global e vínculos com outras empresas preservados.`
    });
  }
  await db.persistNow();
  return res.json({ success: true });
});
// Persist every successful write after the route has completed. This protects
// existing CRUD routes as well as newly added modules from restart data loss.
apiRouter.use((req: AuthenticatedRequest, res: Response, next: NextFunction) => {
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    res.on('finish', () => {
      if (res.statusCode >= 200 && res.statusCode < 400) void db.persistNow();
    });
  }
  next();
});
const getAsaasBaseUrl = () => db.saasGlobalConfig.asaasConfig?.environment === 'production'
  ? 'https://api.asaas.com/v3'
  : 'https://api-sandbox.asaas.com/v3';
const getAsaasHeaders = () => ({
  'Content-Type': 'application/json',
  'User-Agent': `EloLog/${process.env.npm_package_version || '1.2.7'} (Node.js; production)`,
  access_token: db.saasGlobalConfig.asaasConfig?.apiKey || ''
});
const asaasEnabled = () => Boolean(db.saasGlobalConfig.asaasConfig?.enabled && db.saasGlobalConfig.asaasConfig?.apiKey);
const asaasCycles = new Set(['WEEKLY', 'BIWEEKLY', 'MONTHLY', 'QUARTERLY', 'SEMIANNUALLY', 'YEARLY']);
  const asaasBillingTypes = new Set(['PIX', 'BOLETO', 'CREDIT_CARD']);
  const asaasOpenSubscriptionStatuses = new Set(['ACTIVE', 'PENDING', 'OVERDUE']);
  const normalizeAsaasPhone = (value: unknown): string | undefined => {
    const digits = String(value || '').replace(/\D/g, '');
    if (!digits) return undefined;
    const candidate = digits.startsWith('55') ? digits : `55${digits}`;
    return /^55\d{10,11}$/.test(candidate) ? candidate : undefined;
  };
  const buildAsaasCustomerPayload = (tenant: Tenant, externalReference = tenant.id): Record<string, unknown> => {
    const payload: Record<string, unknown> = {
      name: tenant.legalName || tenant.name,
      email: tenant.email,
      externalReference
    };
    const cpfCnpj = String(tenant.cnpj || '').replace(/\D/g, '');
    if ([11, 14].includes(cpfCnpj.length)) payload.cpfCnpj = cpfCnpj;
    const mobilePhone = normalizeAsaasPhone(tenant.phone);
    if (mobilePhone) payload.mobilePhone = mobilePhone;
    return payload;
  };
  const asaasSafeError = (body: any, fallback: string): string => {
    const code = String(body?.errors?.[0]?.code || '').replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 80);
    return code ? `${fallback} (código ${code}).` : fallback;
  };
  const isOpenAsaasSubscription = (subscription: any): boolean => {
    const status = String(subscription?.status || '').toUpperCase();
    return Boolean(subscription?.id) && (!status || asaasOpenSubscriptionStatuses.has(status));
  };
  const findAsaasSubscriptionByExternalReference = async (externalReference: string): Promise<any | undefined> => {
    const response = await fetch(`${getAsaasBaseUrl()}/subscriptions?externalReference=${encodeURIComponent(externalReference)}&limit=20`, { headers: getAsaasHeaders() });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error('ASAAS_SUBSCRIPTION_LOOKUP_FAILED');
    const subscriptions = Array.isArray(body?.data) ? body.data : [];
    return subscriptions.find((item: any) => String(item?.externalReference || '') === externalReference && isOpenAsaasSubscription(item));
  };
  const findOpenAsaasSubscriptionForTenant = async (tenantId: string, customerId: string): Promise<any | undefined> => {
    const response = await fetch(`${getAsaasBaseUrl()}/subscriptions?customer=${encodeURIComponent(customerId)}&limit=100`, { headers: getAsaasHeaders() });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error('ASAAS_SUBSCRIPTION_LOOKUP_FAILED');
    const prefix = `${tenantId}:`;
    const subscriptions = Array.isArray(body?.data) ? body.data : [];
    return subscriptions.find((item: any) => String(item?.externalReference || '').startsWith(prefix) && isOpenAsaasSubscription(item));
  };

const DEFAULT_NOTIFICATION_MODULE_CONFIG: NotificationModuleConfig = { ...DEFAULT_NOTIFICATION_MODULE };
const getNotificationModuleConfig = (): NotificationModuleConfig => ({
  ...DEFAULT_NOTIFICATION_MODULE_CONFIG,
  ...(db.saasGlobalConfig.notificationModule || {})
});
const getBillingTenant = (req: AuthenticatedRequest, rawTenantId?: unknown): Tenant | undefined => {
  const requestedTenantId = req.user?.role === 'SUPER_ADMIN'
    ? String(rawTenantId || '').trim()
    : String(req.user?.tenantId || '').trim();
  return requestedTenantId ? db.tenants.find(item => item.id === requestedTenantId) : undefined;
};
const canManageNotificationBilling = (req: AuthenticatedRequest, tenant: Tenant | undefined): boolean => {
  if (!req.user || !tenant) return false;
  if (req.user.role === 'SUPER_ADMIN') return true;
  return ['ADMIN', 'EMPRESA_SUPER_ADMIN'].includes(req.user.role) && req.user.tenantId === tenant.id;
};
const planLimitsFromConfig = (plan: any) => {
  const canonical = planLimitsFor(plan?.id);
  return {
    maxUsers: Number(plan?.maxUsers) || canonical.maxUsers,
    maxDrivers: Number(plan?.maxDrivers) || canonical.maxDrivers,
    maxFreightsMonthly: Number(plan?.maxFreightsMonthly) || canonical.maxFreightsMonthly,
    customForms: canonical.customForms,
    exportReports: canonical.exportReports,
    prioritySupport: canonical.prioritySupport
  };
};
const applyPlanConfigToTenant = (tenant: Tenant, plan: any) => {
  tenant.plan = plan.id;
  tenant.planLimits = planLimitsFromConfig(plan);
};
const stableSubscriptionReference = (tenantId: string) => `${tenantId}:subscription`;
const notificationStatusForTenant = (tenant: Tenant): NotificationModuleStatus => {
  const plan: NotificationModulePlan = tenant.notificationPlan || 'SAAS_FREE';
  const billingStatus: NotificationBillingStatus = plan === 'SAAS_FREE'
    ? 'NOT_REQUIRED'
    : (tenant.notificationBillingStatus || 'PENDING');
  return {
    tenantId: tenant.id,
    plan,
    billingStatus,
    subscriptionId: tenant.notificationSubscriptionId,
    nextDueDate: tenant.notificationBillingNextDueDate,
    canUseOwnNumber: tenantOwnWhatsAppIncluded(tenant) || (plan === 'OWN_NUMBER' && billingStatus === 'ACTIVE'),
    config: getNotificationModuleConfig()
  };
};
const isNotificationSubscription = (subscription: any): boolean => {
  return subscription?.product === 'NOTIFICATION_MODULE'
    || subscription?.feature === 'WHATSAPP_OWN_NUMBER'
    || String(subscription?.externalReference || '').includes(':WHATSAPP_OWN_NUMBER');
};
async function ensureAsaasCustomer(tenant: Tenant): Promise<{ id?: string; error?: string }> {
  const knownId = String((tenant as any).asaasCustomerId || '');
  if (knownId) return { id: knownId };
  const base = getAsaasBaseUrl();
  const query = await fetch(`${base}/customers?externalReference=${encodeURIComponent(tenant.id)}&limit=1`, { headers: getAsaasHeaders() });
  const listed = await query.json().catch(() => ({}));
  if (!query.ok) return { error: asaasSafeError(listed, 'Falha ao consultar cliente Asaas.') };
  const existing = Array.isArray(listed?.data) ? listed.data[0] : undefined;
  if (existing?.id) return { id: String(existing.id) };
  const response = await fetch(`${base}/customers`, {
    method: 'POST', headers: getAsaasHeaders(),
    body: JSON.stringify(buildAsaasCustomerPayload(tenant))
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) return { error: asaasSafeError(body, 'Falha ao criar cliente Asaas.') };
  return { id: body.id ? String(body.id) : undefined, error: body.id ? undefined : 'Cliente Asaas não retornou identificador.' };
}

apiRouter.post('/billing/asaas/test', async (req: AuthenticatedRequest, res: Response) => {
  if (req.user?.role !== 'SUPER_ADMIN') return res.status(403).json({ error: 'Apenas o Super Admin pode testar o Asaas.' });
  if (!asaasEnabled()) return res.status(400).json({ error: 'Asaas está desativado ou sem API Key.' });
  try {
    const response = await fetch(`${getAsaasBaseUrl()}/myAccount`, { headers: getAsaasHeaders() });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) return res.status(response.status).json({ error: asaasSafeError(body, 'Falha na autenticação Asaas.') });
    return res.json({ success: true, accountName: body.name || body.companyName || 'Conta Asaas autenticada', environment: db.saasGlobalConfig.asaasConfig?.environment });
  } catch (_error) {
    return res.status(502).json({ error: 'Não foi possível acessar o Asaas.' });
  }
});

apiRouter.post('/billing/asaas/checkout', async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || !['SUPER_ADMIN', 'EMPRESA_SUPER_ADMIN', 'ADMIN'].includes(req.user.role)) return res.status(403).json({ error: 'Permissão insuficiente para contratar plano.' });
  if (!asaasEnabled()) return res.status(400).json({ error: 'Asaas está desativado ou sem API Key.' });
  const requestedTenantId = req.user.role === 'SUPER_ADMIN' ? req.body?.tenantId : req.user.tenantId;
  const tenant = db.tenants.find(t => t.id === requestedTenantId);
  const plan = db.saasGlobalConfig.plans.find(p => p.id === req.body?.planId);
  if (!tenant || !plan) return res.status(400).json({ error: 'Empresa ou plano não encontrado.' });
  const dueDate = req.body?.dueDate || new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
  try {
    const customer = await ensureAsaasCustomer(tenant);
    if (!customer.id) return res.status(502).json({ error: customer.error || 'Não foi possível preparar o cliente Asaas.' });
    const customerId = customer.id;
    if (!customerId) return res.status(400).json({ error: 'Não foi possível obter o cliente Asaas.' });
    const paymentResponse = await fetch(`${getAsaasBaseUrl()}/payments`, {
      method: 'POST', headers: getAsaasHeaders(),
      body: JSON.stringify({ customer: customerId, billingType: req.body?.billingType || 'PIX', value: Number(plan.price), dueDate, description: `Plano ${plan.name} — ${tenant.name}`, externalReference: `${tenant.id}:${plan.id}` })
    });
    const paymentBody = await paymentResponse.json().catch(() => ({}));
    if (!paymentResponse.ok) return res.status(paymentResponse.status).json({ error: asaasSafeError(paymentBody, 'Falha ao criar cobrança Asaas.') });
    db.asaasPayments.unshift({ asaasPaymentId: paymentBody.id, tenantId: tenant.id, planId: plan.id, value: plan.price, status: paymentBody.status, invoiceUrl: paymentBody.invoiceUrl, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), webhookEventIds: [] });
    void dispatchConfiguredNotification('PAGAMENTO_CRIADO', db.users.filter(user => user.tenantId === tenant.id && ['EMPRESA_SUPER_ADMIN', 'ADMIN'].includes(user.role)), {
      nome: req.user.name,
      empresa: tenant.name,
      plano: plan.name,
      valor: `R$ ${plan.price.toFixed(2)}`,
      tenantId: tenant.id,
      link: paymentBody.invoiceUrl || ''
    });
    db.addAuditLog({ ip: requestIp(req), tenantId: tenant.id, userId: req.user.id, userName: req.user.name, userRole: req.user.role, action: 'ASAAS_PAYMENT_CREATED', entity: 'AsaasPayment', entityId: paymentBody.id, details: `Cobrança do plano ${plan.id} criada no ambiente ${db.saasGlobalConfig.asaasConfig?.environment}` });
    await db.persistNow();
    return res.status(201).json({ id: paymentBody.id, status: paymentBody.status, invoiceUrl: paymentBody.invoiceUrl, bankSlipUrl: paymentBody.bankSlipUrl, value: paymentBody.value, dueDate: paymentBody.dueDate });
  } catch (_error) {
    return res.status(502).json({ error: 'Não foi possível criar a cobrança Asaas.' });
  }
});

apiRouter.post('/billing/asaas/subscribe', async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || !['SUPER_ADMIN', 'EMPRESA_SUPER_ADMIN', 'ADMIN'].includes(req.user.role)) return res.status(403).json({ error: 'Permissão insuficiente para contratar plano.' });
  if (!asaasEnabled()) return res.status(400).json({ error: 'Asaas está desativado ou sem API Key.' });
  const requestedTenantId = req.user.role === 'SUPER_ADMIN' ? req.body?.tenantId : req.user.tenantId;
  const tenant = db.tenants.find(item => item.id === requestedTenantId);
  const plan = db.saasGlobalConfig.plans.find(item => item.id === req.body?.planId);
  const cycle = String(req.body?.cycle || 'MONTHLY').toUpperCase();
  const billingType = String(req.body?.billingType || 'PIX').toUpperCase();
  if (!tenant || !plan) return res.status(400).json({ error: 'Empresa ou plano não encontrado.' });
  if (!asaasCycles.has(cycle) || !asaasBillingTypes.has(billingType)) return res.status(400).json({ error: 'Ciclo ou forma de cobrança Asaas inválidos.' });
  if (billingType === 'CREDIT_CARD') return res.status(400).json({ error: 'Cartão de crédito deve ser processado pelo Checkout Asaas ou por tokenização; esta rota não recebe número, validade ou CVV.' });
  const dueDate = String(req.body?.nextDueDate || new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10));
  let customer: { id?: string; error?: string };
  try {
    customer = await ensureAsaasCustomer(tenant);
  } catch (_error) {
    return res.status(502).json({ error: 'Não foi possível consultar o cliente Asaas.' });
  }
  if (!customer.id) return res.status(502).json({ error: customer.error || 'Não foi possível preparar o cliente Asaas.' });
  const externalReference = stableSubscriptionReference(tenant.id);
  try {
    const existingExternal = await findOpenAsaasSubscriptionForTenant(tenant.id, customer.id)
      || await findAsaasSubscriptionByExternalReference(externalReference)
      || await findAsaasSubscriptionByExternalReference(`${tenant.id}:${plan.id}:subscription`);
    if (existingExternal?.id) {
      const now = new Date().toISOString();
      const existingLocal = db.asaasSubscriptions.find((item: any) => item.asaasSubscriptionId === String(existingExternal.id));
      if (!existingLocal) {
        db.asaasSubscriptions.unshift({ asaasSubscriptionId: String(existingExternal.id), tenantId: tenant.id, planId: plan.id, value: Number(existingExternal.value || plan.price), billingType: existingExternal.billingType || billingType, cycle: existingExternal.cycle || cycle, status: existingExternal.status || 'PENDING', nextDueDate: existingExternal.nextDueDate || dueDate, externalReference, webhookEventIds: [], createdAt: now, updatedAt: now });
      }
      (tenant as any).asaasCustomerId = customer.id;
      (tenant as any).asaasSubscriptionId = String(existingExternal.id);
      (tenant as any).billingStatus = existingExternal.status || 'PENDING';
      (tenant as any).billingCycle = existingExternal.cycle || cycle;
      (tenant as any).billingNextDueDate = existingExternal.nextDueDate || dueDate;
      db.addAuditLog({ ip: requestIp(req), tenantId: tenant.id, userId: req.user.id, userName: req.user.name, userRole: req.user.role, action: 'ASAAS_SUBSCRIPTION_RECONCILED', entity: 'AsaasSubscription', entityId: String(existingExternal.id), details: `Assinatura existente do plano ${plan.id} reconciliada por referência externa no ambiente ${db.saasGlobalConfig.asaasConfig?.environment}.` });
      await db.persistNow();
      return res.status(200).json({ id: String(existingExternal.id), status: existingExternal.status || 'PENDING', cycle: existingExternal.cycle || cycle, nextDueDate: existingExternal.nextDueDate || dueDate, value: existingExternal.value || Number(plan.price), reconciled: true });
    }
  } catch (_error) {
    return res.status(502).json({ error: 'Não foi possível verificar uma assinatura Asaas existente.' });
  }
  try {
    const response = await fetch(`${getAsaasBaseUrl()}/subscriptions`, {
      method: 'POST', headers: getAsaasHeaders(),
      body: JSON.stringify({ customer: customer.id, billingType, nextDueDate: dueDate, value: cyclePrice(Number(plan.price), cycle), cycle, description: `Plano ${plan.name} — ${tenant.name}`, externalReference })
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) return res.status(response.status).json({ error: asaasSafeError(body, 'Falha ao criar assinatura Asaas.') });
    const now = new Date().toISOString();
    (tenant as any).asaasCustomerId = customer.id;
    (tenant as any).asaasSubscriptionId = body.id;
    // Creating the subscription does not prove payment. Activation is payment-webhook driven.
    (tenant as any).billingStatus = 'PENDING';
    (tenant as any).billingCycle = cycle;
    (tenant as any).billingNextDueDate = body.nextDueDate || dueDate;
    const record = { asaasSubscriptionId: body.id, tenantId: tenant.id, planId: plan.id, value: cyclePrice(Number(plan.price), cycle), billingType, cycle, status: body.status || 'PENDING', nextDueDate: body.nextDueDate || dueDate, externalReference, webhookEventIds: [], createdAt: now, updatedAt: now };
    db.asaasSubscriptions.unshift(record);
    db.addAuditLog({ ip: requestIp(req), tenantId: tenant.id, userId: req.user.id, userName: req.user.name, userRole: req.user.role, action: 'ASAAS_SUBSCRIPTION_CREATED', entity: 'AsaasSubscription', entityId: String(body.id), details: `Assinatura recorrente do plano ${plan.id} criada no ambiente ${db.saasGlobalConfig.asaasConfig?.environment}.` });
    void dispatchConfiguredNotification('PAGAMENTO_CRIADO', db.users.filter(user => user.tenantId === tenant.id && ['EMPRESA_SUPER_ADMIN', 'ADMIN'].includes(user.role)), { nome: req.user.name, empresa: tenant.name, plano: plan.name, valor: `R$ ${cyclePrice(Number(plan.price), cycle).toFixed(2)}`, tenantId: tenant.id, link: body.invoiceUrl || '' });
    await db.persistNow();
    return res.status(201).json({ id: body.id, status: body.status, cycle, nextDueDate: body.nextDueDate || dueDate, value: body.value || Number(plan.price) });
  } catch (_error) {
    return res.status(502).json({ error: 'Não foi possível criar a assinatura Asaas.' });
  }
});

apiRouter.post('/billing/asaas/subscription/cancel', async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || !['SUPER_ADMIN', 'EMPRESA_SUPER_ADMIN', 'ADMIN'].includes(req.user.role)) return res.status(403).json({ error: 'Permissão insuficiente para cancelar assinatura.' });
  if (!asaasEnabled()) return res.status(400).json({ error: 'Asaas está desativado ou sem API Key.' });
  const tenantId = req.user.role === 'SUPER_ADMIN' ? String(req.body?.tenantId || '') : String(req.user.tenantId || '');
  const tenant = db.tenants.find(item => item.id === tenantId);
  if (!tenant) return res.status(404).json({ error: 'Empresa não encontrada.' });
  const subscription = db.asaasSubscriptions.find((item: any) => item.asaasSubscriptionId === (tenant as any).asaasSubscriptionId && item.tenantId === tenant.id)
    || db.asaasSubscriptions.find((item: any) => item.tenantId === tenant.id && !isNotificationSubscription(item));
  if (!subscription?.asaasSubscriptionId) return res.status(404).json({ error: 'Nenhuma assinatura principal encontrada para a empresa.' });
  try {
    const response = await fetch(`${getAsaasBaseUrl()}/subscriptions/${encodeURIComponent(String(subscription.asaasSubscriptionId))}`, { method: 'DELETE', headers: getAsaasHeaders() });
    const body = await response.json().catch(() => ({}));
    if (!response.ok && response.status !== 404) return res.status(response.status).json({ error: asaasSafeError(body, 'Falha ao cancelar assinatura Asaas.') });
    subscription.status = 'INACTIVE';
    subscription.updatedAt = new Date().toISOString();
    (tenant as any).billingStatus = 'INACTIVE';
    (tenant as any).updatedAt = new Date().toISOString();
    db.addAuditLog({ ip: requestIp(req), tenantId: tenant.id, userId: req.user.id, userName: req.user.name, userRole: req.user.role, action: 'ASAAS_SUBSCRIPTION_CANCELED', entity: 'AsaasSubscription', entityId: String(subscription.asaasSubscriptionId), details: `Assinatura principal cancelada${response.status === 404 ? ' após confirmação de ausência no Asaas' : ''}.` });
    await db.persistNow();
    return res.json({ success: true, status: 'INACTIVE', subscription: { id: subscription.asaasSubscriptionId, planId: subscription.planId, cycle: subscription.cycle, billingType: subscription.billingType, status: subscription.status, nextDueDate: subscription.nextDueDate, updatedAt: subscription.updatedAt } });
  } catch (_error) {
    return res.status(502).json({ error: 'Não foi possível cancelar a assinatura Asaas.' });
  }
});

apiRouter.post('/billing/asaas/subscription/change-plan', async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || !['SUPER_ADMIN', 'EMPRESA_SUPER_ADMIN', 'ADMIN'].includes(req.user.role)) return res.status(403).json({ error: 'Permissão insuficiente para trocar de plano.' });
  if (!asaasEnabled()) return res.status(400).json({ error: 'Asaas está desativado ou sem API Key.' });
  const tenantId = req.user.role === 'SUPER_ADMIN' ? String(req.body?.tenantId || '') : String(req.user.tenantId || '');
  const tenant = db.tenants.find(item => item.id === tenantId);
  const targetPlanId = String(req.body?.planId || '').toUpperCase();
  const plan = db.saasGlobalConfig.plans.find(item => item.id === targetPlanId);
  if (!tenant || !plan) return res.status(400).json({ error: 'Empresa ou plano de destino não encontrado.' });
  if (tenant.plan === plan.id) return res.status(400).json({ error: 'A empresa já está neste plano.' });
  const subscription = db.asaasSubscriptions.find((item: any) => item.asaasSubscriptionId === (tenant as any).asaasSubscriptionId && item.tenantId === tenant.id)
    || db.asaasSubscriptions.find((item: any) => item.tenantId === tenant.id && !isNotificationSubscription(item));
  if (!subscription?.asaasSubscriptionId) return res.status(409).json({ error: 'A empresa não possui assinatura principal local para alterar.' });
  if (!['ACTIVE', 'PENDING', 'OVERDUE'].includes(String(subscription.status || '').toUpperCase())) return res.status(409).json({ error: 'A assinatura principal não está ativa ou pendente para troca de plano.' });
  const cycle = String(req.body?.cycle || subscription.cycle || 'MONTHLY').toUpperCase();
  const billingType = String(req.body?.billingType || subscription.billingType || 'PIX').toUpperCase();
  if (!asaasCycles.has(cycle) || !asaasBillingTypes.has(billingType)) return res.status(400).json({ error: 'Ciclo ou forma de cobrança Asaas inválidos.' });
  if (billingType === 'CREDIT_CARD') return res.status(400).json({ error: 'A troca com cartão deve usar Checkout Asaas ou tokenização segura; esta rota não recebe número, validade ou CVV.' });
  const nextDueDate = req.body?.nextDueDate === undefined ? undefined : String(req.body.nextDueDate || '');
  if (nextDueDate && !/^\d{4}-\d{2}-\d{2}$/.test(nextDueDate)) return res.status(400).json({ error: 'A próxima data de vencimento deve usar o formato AAAA-MM-DD.' });
  const updatePendingPayments = req.body?.updatePendingPayments === true;
  const payload: Record<string, unknown> = { value: cyclePrice(Number(plan.price), cycle), cycle, billingType, description: `Plano ${plan.name} — ${tenant.name}`, updatePendingPayments };
  if (nextDueDate) payload.nextDueDate = nextDueDate;
  try {
    const response = await fetch(`${getAsaasBaseUrl()}/subscriptions/${encodeURIComponent(String(subscription.asaasSubscriptionId))}`, { method: 'PUT', headers: getAsaasHeaders(), body: JSON.stringify(payload) });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) return res.status(response.status).json({ error: asaasSafeError(body, 'Falha ao atualizar assinatura Asaas.') });
    applyPlanConfigToTenant(tenant, plan);
    subscription.planId = plan.id;
    subscription.value = Number(body.value ?? cyclePrice(Number(plan.price), cycle));
    subscription.cycle = body.cycle || cycle;
    subscription.billingType = body.billingType || billingType;
    subscription.status = body.status || subscription.status;
    subscription.nextDueDate = body.nextDueDate || nextDueDate || subscription.nextDueDate;
    subscription.updatedAt = new Date().toISOString();
    (tenant as any).billingStatus = subscription.status || 'PENDING';
    (tenant as any).billingCycle = subscription.cycle;
    (tenant as any).billingNextDueDate = subscription.nextDueDate;
    db.addAuditLog({ ip: requestIp(req), tenantId: tenant.id, userId: req.user.id, userName: req.user.name, userRole: req.user.role, action: 'ASAAS_SUBSCRIPTION_PLAN_CHANGED', entity: 'AsaasSubscription', entityId: String(subscription.asaasSubscriptionId), details: `Plano alterado para ${plan.id}; cobranças pendentes atualizadas: ${updatePendingPayments ? 'sim' : 'não'}.` });
    await db.persistNow();
    return res.json({ success: true, id: subscription.asaasSubscriptionId, planId: plan.id, status: subscription.status, cycle: subscription.cycle, billingType: subscription.billingType, value: subscription.value, nextDueDate: subscription.nextDueDate });
  } catch (_error) {
    return res.status(502).json({ error: 'Não foi possível atualizar a assinatura Asaas.' });
  }
});

apiRouter.get('/billing/asaas/notification-module', (req: AuthenticatedRequest, res: Response) => {
  const tenant = getBillingTenant(req, req.query.tenantId);
  if (!canManageNotificationBilling(req, tenant)) return res.status(403).json({ error: 'Sem permissão para consultar o módulo de notificações desta empresa.' });
  return res.json(notificationStatusForTenant(tenant!));
});

apiRouter.post('/billing/asaas/notification-module/free', async (req: AuthenticatedRequest, res: Response) => {
  const tenant = getBillingTenant(req, req.body?.tenantId);
  if (!canManageNotificationBilling(req, tenant)) return res.status(403).json({ error: 'Sem permissão para configurar o módulo desta empresa.' });
  const moduleConfig = getNotificationModuleConfig();
  if (!moduleConfig.enabled) return res.status(409).json({ error: 'O módulo de notificações está temporariamente indisponível.' });
  if (tenant!.notificationSubscriptionId && ['PENDING', 'ACTIVE', 'OVERDUE'].includes(tenant!.notificationBillingStatus || '')) {
    return res.status(409).json({ error: 'A assinatura do número próprio ainda está ativa ou pendente. Cancele-a no Asaas antes de voltar ao telefone SaaS.' });
  }
  tenant!.notificationPlan = 'SAAS_FREE';
  tenant!.notificationBillingStatus = 'NOT_REQUIRED';
  tenant!.notificationSubscriptionId = undefined;
  tenant!.notificationBillingNextDueDate = undefined;
  tenant!.updatedAt = new Date().toISOString();
  db.addAuditLog({ ip: requestIp(req), tenantId: tenant!.id, userId: req.user!.id, userName: req.user!.name, userRole: req.user!.role, action: 'NOTIFICATION_MODULE_FREE_SELECTED', entity: 'NotificationModule', entityId: tenant!.id, details: 'Módulo gratuito selecionado com uso do telefone SaaS.' });
  await db.persistNow();
  return res.json(notificationStatusForTenant(tenant!));
});

apiRouter.post('/billing/asaas/notification-module/subscribe', async (req: AuthenticatedRequest, res: Response) => {
  const tenant = getBillingTenant(req, req.body?.tenantId);
  if (!canManageNotificationBilling(req, tenant)) return res.status(403).json({ error: 'Sem permissão para contratar o módulo desta empresa.' });
  if (!asaasEnabled()) return res.status(400).json({ error: 'Asaas está desativado ou sem API Key.' });
  const moduleConfig = getNotificationModuleConfig();
  if (!moduleConfig.enabled) return res.status(409).json({ error: 'O módulo de notificações está temporariamente indisponível.' });
  if (tenant!.notificationSubscriptionId && ['PENDING', 'ACTIVE', 'OVERDUE'].includes(tenant!.notificationBillingStatus || '')) return res.status(409).json({ error: 'Esta empresa já possui uma assinatura do módulo ativa ou pendente.' });
  const billingType = String(req.body?.billingType || 'PIX').toUpperCase();
  if (!asaasBillingTypes.has(billingType)) return res.status(400).json({ error: 'Forma de cobrança Asaas inválida.' });
  const dueDate = String(req.body?.nextDueDate || new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10));
  let customer: { id?: string; error?: string };
  try {
    customer = await ensureAsaasCustomer(tenant!);
  } catch (_error) {
    return res.status(502).json({ error: 'Não foi possível consultar o cliente Asaas.' });
  }
  if (!customer.id) return res.status(502).json({ error: customer.error || 'Não foi possível preparar o cliente Asaas.' });
  const externalReference = `${tenant!.id}:WHATSAPP_OWN_NUMBER`;
  try {
    const existingExternal = await findOpenAsaasSubscriptionForTenant(tenant!.id, customer.id)
      || await findAsaasSubscriptionByExternalReference(externalReference);
    if (existingExternal?.id) {
      const now = new Date().toISOString();
      const existingLocal = db.asaasSubscriptions.find((item: any) => item.asaasSubscriptionId === String(existingExternal.id));
      if (!existingLocal) {
        db.asaasSubscriptions.unshift({ asaasSubscriptionId: String(existingExternal.id), tenantId: tenant!.id, planId: 'NOTIFICATION_MODULE', product: 'NOTIFICATION_MODULE', feature: 'WHATSAPP_OWN_NUMBER', value: Number(existingExternal.value || moduleConfig.ownNumberMonthlyPrice), billingType: existingExternal.billingType || billingType, cycle: existingExternal.cycle || 'MONTHLY', status: existingExternal.status || 'PENDING', nextDueDate: existingExternal.nextDueDate || dueDate, externalReference, webhookEventIds: [], createdAt: now, updatedAt: now });
      }
      tenant!.notificationPlan = 'OWN_NUMBER';
      tenant!.notificationBillingStatus = existingExternal.status || 'PENDING';
      tenant!.notificationSubscriptionId = String(existingExternal.id);
      tenant!.notificationBillingNextDueDate = existingExternal.nextDueDate || dueDate;
      await db.persistNow();
      return res.status(200).json({ id: String(existingExternal.id), status: existingExternal.status || 'PENDING', value: existingExternal.value || Number(moduleConfig.ownNumberMonthlyPrice), nextDueDate: existingExternal.nextDueDate || dueDate, module: 'WHATSAPP_OWN_NUMBER', reconciled: true });
    }
  } catch (_error) {
    return res.status(502).json({ error: 'Não foi possível verificar uma assinatura existente do módulo no Asaas.' });
  }
  try {
    const response = await fetch(`${getAsaasBaseUrl()}/subscriptions`, {
      method: 'POST', headers: getAsaasHeaders(),
      body: JSON.stringify({ customer: customer.id, billingType, nextDueDate: dueDate, value: Number(moduleConfig.ownNumberMonthlyPrice), cycle: 'MONTHLY', description: moduleConfig.ownNumberPlanName, externalReference })
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) return res.status(response.status).json({ error: asaasSafeError(body, 'Falha ao criar assinatura do módulo no Asaas.') });
    const now = new Date().toISOString();
    tenant!.notificationPlan = 'OWN_NUMBER';
    tenant!.notificationBillingStatus = 'PENDING';
    tenant!.notificationSubscriptionId = String(body.id || '');
    tenant!.notificationBillingNextDueDate = body.nextDueDate || dueDate;
    const record = { asaasSubscriptionId: body.id, tenantId: tenant!.id, planId: 'NOTIFICATION_MODULE', product: 'NOTIFICATION_MODULE', feature: 'WHATSAPP_OWN_NUMBER', value: Number(moduleConfig.ownNumberMonthlyPrice), billingType, cycle: 'MONTHLY', status: body.status || 'PENDING', nextDueDate: body.nextDueDate || dueDate, externalReference, webhookEventIds: [], createdAt: now, updatedAt: now };
    db.asaasSubscriptions.unshift(record);
    db.addAuditLog({ ip: requestIp(req), tenantId: tenant!.id, userId: req.user!.id, userName: req.user!.name, userRole: req.user!.role, action: 'ASAAS_NOTIFICATION_MODULE_SUBSCRIPTION_CREATED', entity: 'AsaasSubscription', entityId: String(body.id), details: `Assinatura do módulo ${moduleConfig.ownNumberPlanName} criada no ambiente ${db.saasGlobalConfig.asaasConfig?.environment}. A ativação depende do webhook de pagamento.` });
    await db.persistNow();
    return res.status(201).json({ id: body.id, status: body.status || 'PENDING', value: Number(moduleConfig.ownNumberMonthlyPrice), nextDueDate: body.nextDueDate || dueDate, module: 'WHATSAPP_OWN_NUMBER' });
  } catch (_error) {
    return res.status(502).json({ error: 'Não foi possível criar a assinatura do módulo no Asaas.' });
  }
});

apiRouter.get('/billing/asaas/notification-module/subscription', (req: AuthenticatedRequest, res: Response) => {
  const tenant = getBillingTenant(req, req.query.tenantId);
  if (!canManageNotificationBilling(req, tenant)) return res.status(403).json({ error: 'Sem permissão para consultar a assinatura do módulo.' });
  return res.json(notificationStatusForTenant(tenant!));
});

apiRouter.post('/billing/asaas/notification-module/cancel', async (req: AuthenticatedRequest, res: Response) => {
  const tenant = getBillingTenant(req, req.body?.tenantId);
  if (!canManageNotificationBilling(req, tenant)) return res.status(403).json({ error: 'Sem permissão para cancelar o módulo de notificações.' });
  if (!asaasEnabled()) return res.status(400).json({ error: 'Asaas está desativado ou sem API Key.' });
  const subscriptionId = String(tenant?.notificationSubscriptionId || '');
  if (!tenant || !subscriptionId) return res.status(404).json({ error: 'Nenhuma assinatura do módulo encontrada para a empresa.' });
  const record = db.asaasSubscriptions.find((item: any) => String(item.asaasSubscriptionId) === subscriptionId && item.tenantId === tenant.id);
  try {
    const response = await fetch(`${getAsaasBaseUrl()}/subscriptions/${encodeURIComponent(subscriptionId)}`, { method: 'DELETE', headers: getAsaasHeaders() });
    const body = await response.json().catch(() => ({}));
    if (!response.ok && response.status !== 404) return res.status(response.status).json({ error: asaasSafeError(body, 'Falha ao cancelar o módulo no Asaas.') });
    tenant.notificationPlan = 'SAAS_FREE';
    tenant.notificationBillingStatus = 'CANCELED';
    delete tenant.notificationSubscriptionId;
    delete tenant.notificationBillingNextDueDate;
    if (record) { record.status = 'INACTIVE'; record.updatedAt = new Date().toISOString(); }
    db.addAuditLog({ ip: requestIp(req), tenantId: tenant.id, userId: req.user!.id, userName: req.user!.name, userRole: req.user!.role, action: 'ASAAS_NOTIFICATION_MODULE_CANCELED', entity: 'AsaasSubscription', entityId: subscriptionId, details: `Módulo de número próprio cancelado${response.status === 404 ? ' após confirmação de ausência no Asaas' : ''}; fallback para o telefone SaaS.` });
    await db.persistNow();
    return res.json({ success: true, plan: 'SAAS_FREE', billingStatus: 'CANCELED', canUseOwnNumber: false, subscriptionId: null });
  } catch (_error) {
    return res.status(502).json({ error: 'Não foi possível cancelar o módulo no Asaas.' });
  }
});

apiRouter.get('/billing/asaas/subscription', (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || !['SUPER_ADMIN', 'EMPRESA_SUPER_ADMIN', 'ADMIN'].includes(req.user.role)) return res.status(403).json({ error: 'Permissão insuficiente para consultar assinatura.' });
  const tenantId = req.user.role === 'SUPER_ADMIN' ? String(req.query.tenantId || '') : String(req.user.tenantId || '');
  const tenant = db.tenants.find(item => item.id === tenantId);
  if (!tenant) return res.status(404).json({ error: 'Empresa não encontrada.' });
  const subscription = db.asaasSubscriptions.find((item: any) => item.tenantId === tenant.id && item.asaasSubscriptionId === (tenant as any).asaasSubscriptionId) || db.asaasSubscriptions.find((item: any) => item.tenantId === tenant.id);
  return res.json({ tenantId: tenant.id, plan: tenant.plan, billingStatus: (tenant as any).billingStatus || 'PENDING', customerId: (tenant as any).asaasCustomerId || null, subscription: subscription ? { id: subscription.asaasSubscriptionId, planId: subscription.planId, cycle: subscription.cycle, billingType: subscription.billingType, status: subscription.status, nextDueDate: subscription.nextDueDate, updatedAt: subscription.updatedAt } : null });
});

apiRouter.get('/admin/invoices', (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || req.user.role !== 'SUPER_ADMIN') return res.status(403).json({ error: 'Somente o Super Admin pode consultar as faturas.' });
  const invoices = db.asaasPayments.slice(0, 500).map((item: any) => {
    const tenant = db.tenants.find((entry: any) => entry.id === item.tenantId);
    return {
      id: item.asaasPaymentId || item.id,
      tenantId: item.tenantId || null,
      customerName: tenant?.legalName || tenant?.name || 'Empresa não identificada',
      customerCnpjCpf: tenant?.cnpj || '',
      planId: item.planId || null,
      value: Number(item.value || 0),
      status: item.status || 'PENDING',
      dueDate: item.dueDate || null,
      invoiceUrl: item.invoiceUrl || null,
      createdAt: item.createdAt || null,
      updatedAt: item.updatedAt || null
    };
  });
  return res.json(invoices);
});

apiRouter.get('/billing/asaas/financial-summary', (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || !['SUPER_ADMIN', 'EMPRESA_SUPER_ADMIN', 'ADMIN'].includes(req.user.role)) return res.status(403).json({ error: 'Permissão insuficiente para consultar o financeiro.' });
  const tenantId = req.user.role === 'SUPER_ADMIN' ? String(req.query.tenantId || '') : String(req.user.tenantId || '');
  const tenant = db.tenants.find(item => item.id === tenantId);
  if (!tenant) return res.status(404).json({ error: 'Empresa não encontrada.' });
  const subscription = db.asaasSubscriptions.find((item: any) => item.tenantId === tenant.id && item.asaasSubscriptionId === (tenant as any).asaasSubscriptionId) || db.asaasSubscriptions.find((item: any) => item.tenantId === tenant.id && !isNotificationSubscription(item));
  const payments = db.asaasPayments.filter((item: any) => item.tenantId === tenant.id).slice(0, 100).map((item: any) => ({ id: item.asaasPaymentId, planId: item.planId, value: Number(item.value || 0), status: item.status || 'PENDING', invoiceUrl: item.invoiceUrl || null, dueDate: item.dueDate || null, createdAt: item.createdAt, updatedAt: item.updatedAt }));
  const received = payments.filter(item => ['RECEIVED', 'CONFIRMED', 'RECEIVED_IN_CASH'].includes(String(item.status).toUpperCase())).reduce((sum, item) => sum + item.value, 0);
  const pending = payments.filter(item => ['PENDING', 'AWAITING_RISK_ANALYSIS'].includes(String(item.status).toUpperCase())).reduce((sum, item) => sum + item.value, 0);
  const overdue = payments.filter(item => ['OVERDUE', 'DUNNING_REQUESTED', 'DUNNING_RECEIVED'].includes(String(item.status).toUpperCase())).reduce((sum, item) => sum + item.value, 0);
  return res.json({ tenantId: tenant.id, plan: tenant.plan, billingStatus: (tenant as any).billingStatus || 'PENDING', subscription: subscription ? { id: subscription.asaasSubscriptionId, planId: subscription.planId, value: Number(subscription.value || 0), cycle: subscription.cycle, billingType: subscription.billingType, status: subscription.status, nextDueDate: subscription.nextDueDate, updatedAt: subscription.updatedAt } : null, totals: { received, pending, overdue }, payments });
});

// Get Pages for current Tenant
apiRouter.get('/pages', (req: AuthenticatedRequest, res: Response) => {
  const pages = req.user?.role === 'SUPER_ADMIN'
    ? db.pages
    : (req.tenant ? db.pages.filter(p => p.tenantId === req.tenant?.id) : []);
  if (!req.user) return res.status(403).json({ error: 'Usuário não identificado' });
  res.json(pages.map(page => ({ ...page, content: sanitizeServerHtml(page.content), canonicalUrl: safePublicUrl(page.canonicalUrl), coverImageUrl: safePublicUrl(page.coverImageUrl) })));
});

// Create Page (Tenant administrators / Super Admins only)
apiRouter.post('/pages', (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || !['SUPER_ADMIN', 'EMPRESA_SUPER_ADMIN', 'ADMIN'].includes(req.user.role)) return res.status(403).json({ error: 'Permissão insuficiente para criar páginas institucionais' });
  const tenantId = req.user.role === 'SUPER_ADMIN' ? (req.body?.tenantId ?? null) : req.tenant?.id;
  if (tenantId === undefined || (tenantId !== null && !db.tenants.some(tenant => tenant.id === tenantId))) return res.status(403).json({ error: 'Tenant não identificado' });
  const now = new Date().toISOString();
  const newPage: WebPage = {
    id: `page-${randomUUID()}`,
    tenantId,
    slug: String(req.body?.slug || '').trim().toLowerCase(),
    title: String(req.body?.title || '').trim().slice(0, 200),
    content: sanitizeServerHtml(req.body?.content || ''),
    excerpt: String(req.body?.excerpt || '').trim().slice(0, 1000),
    metaTitle: String(req.body?.metaTitle || '').trim().slice(0, 200),
    metaDescription: String(req.body?.metaDescription || '').trim().slice(0, 2000),
    canonicalUrl: safePublicUrl(req.body?.canonicalUrl),
    coverImageUrl: safePublicUrl(req.body?.coverImageUrl),
    isPublished: req.body?.isPublished === true,
    isIndexable: req.body?.isIndexable === true,
    createdAt: now,
    updatedAt: now
  };
  if (!newPage.slug || !newPage.title || !newPage.content) return res.status(400).json({ error: 'Título, slug e conteúdo são obrigatórios.' });
  db.pages.push(newPage);
  res.status(201).json({ ...newPage, content: sanitizeServerHtml(newPage.content) });
});

// Get Posts for current Tenant
apiRouter.get('/posts', (req: AuthenticatedRequest, res: Response) => {
  const posts = req.user?.role === 'SUPER_ADMIN'
    ? db.posts
    : (req.tenant ? db.posts.filter(p => p.tenantId === req.tenant?.id) : []);
  if (!req.user) return res.status(403).json({ error: 'Usuário não identificado' });
  res.json(posts.map(post => ({ ...post, content: sanitizeServerHtml(post.content), canonicalUrl: safePublicUrl(post.canonicalUrl), coverImageUrl: safePublicUrl(post.coverImageUrl) })));
});

// Create Post (Tenant administrators / Super Admins only)
apiRouter.post('/posts', (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || !['SUPER_ADMIN', 'EMPRESA_SUPER_ADMIN', 'ADMIN'].includes(req.user.role)) return res.status(403).json({ error: 'Permissão insuficiente para publicar artigos no blog' });
  const tenantId = req.user.role === 'SUPER_ADMIN' ? (req.body?.tenantId ?? null) : req.tenant?.id;
  if (tenantId === undefined || (tenantId !== null && !db.tenants.some(tenant => tenant.id === tenantId))) return res.status(403).json({ error: 'Tenant não identificado' });
  const now = new Date().toISOString();
  const newPost: BlogPost = {
    id: `post-${randomUUID()}`,
    tenantId,
    slug: String(req.body?.slug || '').trim().toLowerCase(),
    title: String(req.body?.title || '').trim().slice(0, 200),
    excerpt: String(req.body?.excerpt || '').trim().slice(0, 1000),
    content: sanitizeServerHtml(req.body?.content || ''),
    author: String(req.body?.author || req.user.name || 'Administrador').trim().slice(0, 200),
    metaTitle: String(req.body?.metaTitle || '').trim().slice(0, 200),
    metaDescription: String(req.body?.metaDescription || '').trim().slice(0, 2000),
    canonicalUrl: safePublicUrl(req.body?.canonicalUrl),
    coverImageUrl: safePublicUrl(req.body?.coverImageUrl),
    isPublished: req.body?.isPublished === true,
    isIndexable: req.body?.isIndexable === true,
    publishedAt: req.body?.isPublished === true ? now : undefined,
    createdAt: now,
    updatedAt: now
  };
  if (!newPost.slug || !newPost.title || !newPost.content) return res.status(400).json({ error: 'Título, slug e conteúdo são obrigatórios.' });
  db.posts.push(newPost);
  res.status(201).json({ ...newPost, content: sanitizeServerHtml(newPost.content) });
});

// Update/Delete content for the current tenant.
const LEGAL_PAGE_DOCUMENTS: Record<string, LegalDocumentVersion['documentType']> = {
  'termos-de-uso': 'TERMS',
  'politica-de-privacidade': 'PRIVACY'
};

apiRouter.get('/pages/:id/versions', (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || req.user.role !== 'SUPER_ADMIN') return res.status(403).json({ error: 'Somente o Super Admin pode consultar versões jurídicas.' });
  const page = db.pages.find(item => item.id === req.params.id && item.tenantId === null);
  if (!page || !LEGAL_PAGE_DOCUMENTS[page.slug]) return res.status(404).json({ error: 'Histórico jurídico não encontrado.' });
  const versions = db.legalDocumentVersions
    .filter(item => item.documentType === LEGAL_PAGE_DOCUMENTS[page.slug])
    .slice(0, 50);
  return res.json({ currentVersion: page.contentVersion || null, versions });
});

apiRouter.put('/pages/:id', async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || !['SUPER_ADMIN', 'EMPRESA_SUPER_ADMIN', 'ADMIN'].includes(req.user.role)) return res.status(403).json({ error: 'Permissão insuficiente para editar páginas.' });
  const page = db.pages.find(item => item.id === req.params.id && (req.user?.role === 'SUPER_ADMIN' || item.tenantId === req.tenant?.id));
  if (!page) return res.status(404).json({ error: 'Página não encontrada.' });
  const legalType = page.tenantId === null ? LEGAL_PAGE_DOCUMENTS[page.slug] : undefined;
  if (legalType && req.user.role !== 'SUPER_ADMIN') return res.status(403).json({ error: 'Somente o Super Admin pode editar documentos jurídicos globais.' });

  const now = new Date().toISOString();
  if (legalType) {
    const previousVersion = page.contentVersion || '2026-08-27.1';
    const snapshot: LegalDocumentVersion = {
      id: `legal-version-${randomUUID()}`,
      documentType: legalType,
      version: previousVersion,
      title: page.title,
      content: page.content,
      excerpt: page.excerpt,
      metaTitle: page.metaTitle,
      metaDescription: page.metaDescription,
      publishedAt: page.updatedAt || page.createdAt,
      createdAt: now,
      createdByUserId: req.user.id,
      createdByName: req.user.name,
      changeNote: String(req.body?.changeNote || 'Snapshot anterior à publicação').trim().slice(0, 240)
    };
    db.legalDocumentVersions.unshift(snapshot);
    if (db.legalDocumentVersions.length > 100) db.legalDocumentVersions.length = 100;
    const requestedVersion = String(req.body?.contentVersion || '').trim().slice(0, 64);
    page.contentVersion = requestedVersion || `${now.slice(0, 10)}.${now.slice(11, 19).replace(/:/g, '')}`;
    page.isSystemLocked = true;
  }
  page.title = String(req.body?.title || page.title).trim().slice(0, 200);
  page.slug = String(req.body?.slug || page.slug).trim().toLowerCase();
  page.content = sanitizeServerHtml(req.body?.content ?? page.content);
  if (req.body?.excerpt !== undefined) page.excerpt = String(req.body.excerpt || '').trim().slice(0, 1000);
  if (req.body?.metaTitle !== undefined) page.metaTitle = String(req.body.metaTitle || '').trim().slice(0, 200);
  if (req.body?.metaDescription !== undefined) page.metaDescription = String(req.body.metaDescription || '').trim().slice(0, 2000);
  if (req.body?.canonicalUrl !== undefined) page.canonicalUrl = safePublicUrl(req.body.canonicalUrl);
  if (req.body?.coverImageUrl !== undefined) page.coverImageUrl = safePublicUrl(req.body.coverImageUrl);
  if (req.body?.isPublished !== undefined) page.isPublished = Boolean(req.body.isPublished);
  if (req.body?.isIndexable !== undefined) page.isIndexable = Boolean(req.body.isIndexable);
  page.updatedAt = now;
  db.addAuditLog({ ip: requestIp(req), tenantId: page.tenantId || undefined, userId: req.user.id, userName: req.user.name, userRole: req.user.role, action: legalType ? 'PUBLICAR_DOCUMENTO_JURIDICO' : 'EDITAR_PAGINA', entity: 'WebPage', entityId: page.id, details: legalType ? `Documento ${legalType} publicado na versão ${page.contentVersion}.` : `Página ${page.slug} atualizada.` });
  await db.persistNow();
  return res.json(page);
});
apiRouter.delete('/pages/:id', async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || ['MOTORISTA', 'USUARIO'].includes(req.user.role)) return res.status(403).json({ error: 'Permissão insuficiente para despublicar páginas.' });
  const page = db.pages.find(item => item.id === req.params.id && (req.user?.role === 'SUPER_ADMIN' || item.tenantId === req.tenant?.id));
  if (!page) return res.status(404).json({ error: 'Página não encontrada.' });
  if (page.isSystemLocked) return res.status(403).json({ error: 'Páginas legais do sistema não podem ser excluídas; apenas editadas e publicadas.' });
  page.isPublished = false;
  page.isIndexable = false;
  page.updatedAt = new Date().toISOString();
  db.addAuditLog({ ip: requestIp(req), tenantId: page.tenantId || undefined, userId: req.user.id, userName: req.user.name, userRole: req.user.role, action: 'DESPUBLICAR_PAGINA', entity: 'WebPage', entityId: page.id, details: `Página ${page.slug} despublicada sem apagar conteúdo ou histórico.` });
  await db.persistNow();
  return res.json({ success: true, message: 'Página despublicada; conteúdo e histórico preservados.' });
});
apiRouter.put('/posts/:id', (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || !['SUPER_ADMIN', 'EMPRESA_SUPER_ADMIN', 'ADMIN'].includes(req.user.role)) return res.status(403).json({ error: 'Permissão insuficiente para editar posts.' });
  const post = db.posts.find(item => item.id === req.params.id && (req.user?.role === 'SUPER_ADMIN' || item.tenantId === req.tenant?.id));
  if (!post) return res.status(404).json({ error: 'Post não encontrado.' });
  post.title = String(req.body?.title || post.title).trim().slice(0, 200);
  post.slug = String(req.body?.slug || post.slug).trim().toLowerCase();
  post.content = sanitizeServerHtml(req.body?.content ?? post.content);
  if (req.body?.excerpt !== undefined) post.excerpt = String(req.body.excerpt || '').trim().slice(0, 1000);
  if (req.body?.metaTitle !== undefined) post.metaTitle = String(req.body.metaTitle || '').trim().slice(0, 200);
  if (req.body?.metaDescription !== undefined) post.metaDescription = String(req.body.metaDescription || '').trim().slice(0, 2000);
  if (req.body?.canonicalUrl !== undefined) post.canonicalUrl = safePublicUrl(req.body.canonicalUrl);
  if (req.body?.coverImageUrl !== undefined) post.coverImageUrl = safePublicUrl(req.body.coverImageUrl);
  if (req.body?.author !== undefined) post.author = String(req.body.author || '').trim().slice(0, 200);
  if (req.body?.isPublished !== undefined) post.isPublished = Boolean(req.body.isPublished);
  if (req.body?.isIndexable !== undefined) post.isIndexable = Boolean(req.body.isIndexable);
  if (post.isPublished && !post.publishedAt) post.publishedAt = new Date().toISOString();
  post.updatedAt = new Date().toISOString();
  return res.json(post);
});
apiRouter.delete('/posts/:id', async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || ['MOTORISTA', 'USUARIO'].includes(req.user.role)) return res.status(403).json({ error: 'Permissão insuficiente para despublicar posts.' });
  const post = db.posts.find(item => item.id === req.params.id && (req.user?.role === 'SUPER_ADMIN' || item.tenantId === req.tenant?.id));
  if (!post) return res.status(404).json({ error: 'Post não encontrado.' });
  post.isPublished = false;
  post.isIndexable = false;
  post.updatedAt = new Date().toISOString();
  db.addAuditLog({ ip: requestIp(req), tenantId: post.tenantId || undefined, userId: req.user.id, userName: req.user.name, userRole: req.user.role, action: 'DESPUBLICAR_POST', entity: 'BlogPost', entityId: post.id, details: `Post ${post.slug} despublicado sem apagar conteúdo ou histórico.` });
  await db.persistNow();
  return res.json({ success: true, message: 'Post despublicado; conteúdo e histórico preservados.' });
});
/* =========================================================================
   1. AUTH & USER IDENTITY
   ========================================================================= */


// Aparência e identidade da empresa: cor de ação, logo, nome exibido e
// tema padrão. Só administrador da própria empresa (ou super admin).
apiRouter.put('/tenant/appearance', async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user) return res.status(401).json({ error: 'Não autenticado' });
  const isSuper = req.user.role === 'SUPER_ADMIN';
  const tenantId = isSuper ? String(req.body?.tenantId || req.user.tenantId || '') : String(req.user.tenantId || '');
  if (!isSuper && !['EMPRESA_SUPER_ADMIN', 'ADMIN'].includes(req.user.role)) return res.status(403).json({ error: 'Apenas o administrador da empresa pode alterar a aparência.' });
  const tenant = db.tenants.find(item => item.id === tenantId);
  if (!tenant) return res.status(404).json({ error: 'Empresa não encontrada.' });
  const accentColor = req.body?.accentColor === undefined ? tenant.appearance?.accentColor : String(req.body.accentColor || '').trim();
  const logoUrl = req.body?.logoUrl === undefined ? tenant.appearance?.logoUrl : String(req.body.logoUrl || '').trim().slice(0, 500);
  const displayName = req.body?.displayName === undefined ? tenant.appearance?.displayName : String(req.body.displayName || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 80);
  const defaultTheme = req.body?.defaultTheme === undefined ? tenant.appearance?.defaultTheme : req.body.defaultTheme;
  if (accentColor && !/^#[0-9a-fA-F]{6}$/.test(accentColor)) return res.status(400).json({ error: 'Cor de ação inválida. Use o formato #RRGGBB.' });
  if (logoUrl && !/^https:\/\/[^\s]+$/.test(logoUrl)) return res.status(400).json({ error: 'Logo inválida. Informe um endereço https válido ou deixe vazio.' });
  if (defaultTheme !== undefined && !['central', 'estrada'].includes(defaultTheme)) return res.status(400).json({ error: 'Tema padrão inválido.' });
  tenant.appearance = { accentColor: accentColor || undefined, logoUrl: logoUrl || undefined, displayName: displayName || undefined, defaultTheme };
  tenant.updatedAt = new Date().toISOString();
  db.addAuditLog({ ip: requestIp(req), tenantId: tenant.id, userId: req.user.id, userName: req.user.name, userRole: req.user.role, action: 'UPDATE_APPEARANCE', entity: 'Tenant', entityId: tenant.id, details: 'Aparência e identidade da empresa atualizadas.' });
  await db.persistNow();
  return res.json({ appearance: tenant.appearance });
});

// Get current logged-in user profile
apiRouter.get('/auth/me', (req: AuthenticatedRequest, res: Response) => {
  if (!req.user) {
    return res.status(401).json({ error: 'Não autenticado' });
  }

  const sessionData = getSessionDataForUser(req.user);
  const supportSession = req.supportSession;
  const actorUser = supportSession ? db.users.find(item => item.id === supportSession.actorUserId) : undefined;

  res.json({
    ...sessionData,
    supportSession: supportSession && actorUser ? {
      id: supportSession.id,
      targetUser: safeSupportIdentity(req.user),
      actorUser: safeSupportIdentity(actorUser),
      expiresAt: supportSession.expiresAt
    } : null,
    availableDemoAccounts: process.env.NODE_ENV === 'production' ? [] : db.users.filter(isPublicDemoUser).map(u => ({
      id: u.id,
      name: u.name,
      email: u.email,
      role: u.role,
      tenantId: u.tenantId,
      driverId: u.driverId
    }))
  });
});

apiRouter.post('/auth/logout', async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user) { clearSessionCookies(res); return res.status(401).json({ error: 'Não autenticado' }); }
  if (req.authToken) db.revokeAuthToken(req.authToken);
  const refreshFamilyId = activeRefreshFamilies.get(req.user.id);
  if (refreshFamilyId) {
    db.revokeRefreshFamily(refreshFamilyId);
    activeRefreshFamilies.delete(req.user.id);
  }
  delete req.user.activeSessionId;
  delete req.user.activeSessionExpiresAt;
  db.addAuditLog({ ip: requestIp(req), tenantId: req.user.tenantId || undefined, userId: req.user.id, userName: req.user.name, userRole: req.user.role, action: 'LOGOUT', entity: 'User', entityId: req.user.id, details: 'Sessão atual revogada pelo próprio usuário.' });
  await db.persistNow();
  clearSessionCookies(res);
  return res.json({ success: true });
});

// Temporary support access. It never accepts a target identity from the browser as a login credential;
// the authenticated Super Admin creates a short-lived, signed, in-memory support session.
const createSupportSession = (req: AuthenticatedRequest, res: Response, targetUser: User) => {
  if (targetUser.role === 'SUPER_ADMIN') {
    return { status: 400, body: { error: 'Uma sessão de suporte não pode assumir outro Super Admin.' } };
  }
  if (targetUser.status !== 'ATIVO') {
    return { status: 409, body: { error: 'Somente usuários ativos podem receber acesso de suporte.' } };
  }

  const expiresAt = new Date(Date.now() + SUPPORT_SESSION_TTL_MS).toISOString();
  const supportSession: SupportSessionRecord = {
    id: randomUUID(),
    actorUserId: req.user!.id,
    targetUserId: targetUser.id,
    expiresAt
  };
  activeSupportSessions.set(supportSession.id, supportSession);

  const token = jwt.sign({
    userId: targetUser.id,
    support: true,
    supportSessionId: supportSession.id,
    actorUserId: req.user!.id,
    targetUserId: targetUser.id,
    iss: 'elolog-support'
  }, SAFE_JWT_SECRET, { expiresIn: '30m' });
  db.saveAuthToken(token, targetUser.id, new Date(expiresAt));
  db.addAuditLog({ ip: requestIp(req),
    tenantId: targetUser.tenantId || undefined,
    tenantName: targetUser.tenantId ? db.tenants.find(t => t.id === targetUser.tenantId)?.name : undefined,
    userId: req.user!.id,
    userName: req.user!.name,
    userRole: req.user!.role,
    action: 'SUPORTE_INICIADO',
    entity: 'SupportSession',
    entityId: supportSession.id,
    details: `Acesso assistido iniciado para ${targetUser.name} (${targetUser.role}); expira em 30 minutos.`
  });
  setSessionCookies(res, token);
  return {
    status: 200,
    body: {
      ...getSessionDataForUser(targetUser),
      supportSession: {
        id: supportSession.id,
        targetUser: safeSupportIdentity(targetUser),
        actorUser: safeSupportIdentity(req.user!),
        expiresAt: supportSession.expiresAt
      }
    }
  };
};

apiRouter.post('/support/sessions', (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || req.user.role !== 'SUPER_ADMIN' || req.supportSession) {
    return res.status(403).json({ error: 'Somente um Super Admin autenticado pode iniciar uma sessão de suporte.' });
  }
  const targetUserId = typeof req.body?.targetUserId === 'string' ? req.body.targetUserId.trim() : '';
  if (!targetUserId) return res.status(400).json({ error: 'targetUserId é obrigatório.' });

  const targetUser = db.users.find(user => user.id === targetUserId);
  if (!targetUser) return res.status(404).json({ error: 'Usuário de suporte não encontrado.' });
  const result = createSupportSession(req, res, targetUser);
  return res.status(result.status).json(result.body);
});

// Botão "Acessar como empresa" do painel SaaS: somente POST com CSRF
// (nunca GET clicável/forwardável). Cria a mesma sessão curta de suporte;
// o front abre a nova janela após a resposta.
apiRouter.post('/admin/impersonate/:tenantId', (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || req.user.role !== 'SUPER_ADMIN' || req.supportSession) {
    return res.status(403).json({ error: 'Somente um Super Admin autenticado pode acessar uma empresa em modo suporte.' });
  }
  const tenant = db.tenants.find(item => item.id === req.params.tenantId);
  if (!tenant) return res.status(404).json({ error: 'Empresa não encontrada.' });

  const targetUser = db.users.find(user => user.tenantId === tenant.id && user.status === 'ATIVO' && ['EMPRESA_SUPER_ADMIN', 'ADMIN', 'SUPERVISOR', 'USUARIO'].includes(user.role));
  if (!targetUser) return res.status(404).json({ error: 'Nenhum usuário ativo disponível para suporte nesta empresa.' });

  const result = createSupportSession(req, res, targetUser);
  return res.status(result.status).json(result.body);
});

apiRouter.post('/support/sessions/end', (req: AuthenticatedRequest, res: Response) => {
  const supportSession = req.supportSession;
  if (!supportSession || !req.user) {
    return res.status(400).json({ error: 'Não existe uma sessão de suporte ativa.' });
  }
  const actorUser = db.users.find(user => user.id === supportSession.actorUserId);
  if (!actorUser || actorUser.role !== 'SUPER_ADMIN') {
    activeSupportSessions.delete(supportSession.id);
    return res.status(401).json({ error: 'O administrador de origem da sessão não está mais disponível.' });
  }

  activeSupportSessions.delete(supportSession.id);
  const { token } = issueUserSession(actorUser);
  db.addAuditLog({ ip: requestIp(req),
    tenantId: req.user.tenantId || undefined,
    tenantName: req.tenant?.name || undefined,
    userId: actorUser.id,
    userName: actorUser.name,
    userRole: actorUser.role,
    action: 'SUPORTE_ENCERRADO',
    entity: 'SupportSession',
    entityId: supportSession.id,
    details: `Acesso assistido encerrado para ${req.user.name}. Retorno ao Super Admin.`
  });

  setSessionCookies(res, token);
  return res.json({ ...getSessionDataForUser(actorUser) });
});

// Login endpoint
apiRouter.post('/auth/login', async (req: AuthenticatedRequest, res: Response) => {
  const { email, role, password } = req.body;

    if (!email || typeof email !== 'string') {
    return res.status(400).json({ error: 'E-mail é obrigatório.' });
  }

  const targetUser = db.users.find(u => u.email.toLowerCase() === email.toLowerCase());
  // Mensagem genérica: não revela se a conta existe, se tem senha ou se está
  // pendente/bloqueada antes de a senha correta ser apresentada. A comparação
  // roda mesmo sem conta (hash fictício) para não vazar por tempo de resposta.
  const GENERIC_LOGIN_ERROR = 'Credenciais inválidas. Confira e-mail e senha ou acesse pelo código do WhatsApp.';
  const storedHash = targetUser?.password && typeof targetUser.password === 'string' && targetUser.password.startsWith('$2')
    ? targetUser.password
    : '$2b$12$zuZtO2GLWhHWSqfcK9YHvemW344pQaFR4o4itFNP4ouFxU17mdVvO';
  const isMatch = typeof password === 'string' && password.length > 0
    ? await bcrypt.compare(password, storedHash).catch(() => false)
    : false;
  if (!targetUser || !targetUser.password || !isMatch) {
    auditAuthFailure(req, 'LOGIN_FAILED', email, 'Tentativa de login recusada (resposta genérica).');
    return res.status(401).json({ error: GENERIC_LOGIN_ERROR });
  }
  // Senha correta comprovada: só agora o status da conta pode ser informado.
  if (targetUser.status === 'PENDENTE') {
    return res.status(403).json({ error: 'Seu cadastro foi realizado com sucesso, mas ainda não foi liberado. Aguarde a aprovação do Super Administrador.' });
  }
  if (targetUser.status === 'BLOQUEADO') {
    auditAuthFailure(req, 'LOGIN_FAILED', email, 'Tentativa de login de usuário bloqueado.');
    return res.status(403).json({ error: 'Sua conta está bloqueada. Entre em contato com o administrador.' });
  }

  if (targetUser.mfaEnabled === true) {
    return res.json({ mfaRequired: true, mfaToken: issueMfaChallenge(targetUser) });
  }

  targetUser.lastLoginAt = new Date().toISOString();

  // Um novo login substitui a sessão anterior do mesmo usuário.
  const { token, refreshToken } = issueUserSession(targetUser);
  setSessionCookies(res, token, refreshToken);

  db.addAuditLog({ ip: requestIp(req),
    tenantId: targetUser.tenantId || undefined,
    tenantName: targetUser.tenantId ? db.tenants.find(t => t.id === targetUser?.tenantId)?.name : 'Plataforma Global',
    userId: targetUser.id,
    userName: targetUser.name,
    userRole: targetUser.role,
    action: 'LOGIN',
    entity: 'User',
    entityId: targetUser.id,
    details: `Login realizado com sucesso via perfil ${targetUser.role}`
  });

  res.json(sessionResponseForClient(req, targetUser, token, refreshToken));
});

apiRouter.post('/auth/refresh', (req: AuthenticatedRequest, res: Response) => {
  const rawRefreshToken = parseCookies(req)[REFRESH_COOKIE] || (typeof req.body?.refreshToken === 'string' ? req.body.refreshToken.trim() : '');
  if (!rawRefreshToken) return res.status(401).json({ error: 'Refresh token ausente.' });
  try {
    const decoded = jwt.verify(rawRefreshToken, SAFE_JWT_SECRET) as { userId?: string; jti?: string; familyId?: string; typ?: string };
    if (decoded.typ !== 'refresh' || !decoded.userId || !decoded.jti || !decoded.familyId) return res.status(401).json({ error: 'Refresh token inválido.' });
    const consumed = db.consumeRefreshToken(decoded.jti);
    if (!consumed || consumed.userId !== decoded.userId || consumed.familyId !== decoded.familyId) {
      db.revokeRefreshFamily(decoded.familyId);
      activeRefreshFamilies.delete(decoded.userId);
      return res.status(401).json({ error: 'Refresh token reutilizado, expirado ou revogado. Faça login novamente.' });
    }
    const user = db.users.find(item => item.id === decoded.userId && item.status === 'ATIVO');
    if (!user) return res.status(401).json({ error: 'Usuário inválido ou inativo.' });
    const issued = issueUserSession(user);
    db.addAuditLog({ ip: requestIp(req), tenantId: user.tenantId || undefined, userId: user.id, userName: user.name, userRole: user.role, action: 'REFRESH_ROTATED', entity: 'UserSession', entityId: user.id, details: 'Refresh token consumido uma única vez e substituído por nova sessão.' });
    setSessionCookies(res, issued.token, issued.refreshToken);
    return res.json({ user: sanitizeUser(user), ...(isAtendoMotoristaMobileClient(req) ? { accessToken: issued.token, refreshToken: issued.refreshToken } : {}) });
  } catch {
    auditAuthFailure(req, 'REFRESH_FAILED', undefined, 'Refresh token inválido ou expirado.');
    return res.status(401).json({ error: 'Refresh token inválido ou expirado.' });
  }
});

// Public demonstration session: only fixed TEST users from the public demo tenant can mint tokens.
apiRouter.post('/auth/demo-session', async (req: AuthenticatedRequest, res: Response) => {
  await db.waitForPersistence();
  const requestedUserId = typeof req.body?.userId === 'string' && req.body.userId.trim()
    ? req.body.userId.trim()
    : PUBLIC_DEMO_PRIMARY_USER_ID;
  const targetUser = db.users.find(user => user.id === requestedUserId);
  if (!targetUser || !isPublicDemoUser(targetUser)) {
    return res.status(404).json({ error: 'Perfil fictício de demonstração não encontrado.' });
  }

  targetUser.lastLoginAt = new Date().toISOString();
  const { token } = issueUserSession(targetUser);
  db.addAuditLog({ ip: requestIp(req),
    tenantId: PUBLIC_DEMO_TENANT_ID,
    tenantName: db.tenants.find(item => item.id === PUBLIC_DEMO_TENANT_ID)?.name || 'Demonstração',
    userId: targetUser.id,
    userName: targetUser.name,
    userRole: targetUser.role,
    action: requestedUserId === PUBLIC_DEMO_PRIMARY_USER_ID ? 'DEMO_SESSION_STARTED' : 'DEMO_PROFILE_SELECTED',
    entity: 'DemoSession',
    entityId: targetUser.id,
    details: `Sessão pública de demonstração iniciada no perfil ${targetUser.role}, com dados fictícios e permissões restritas.`
  });
  await db.persistNow();
  setSessionCookies(res, token);
  return res.json({ ...getSessionDataForUser(targetUser), demo: true });
});

// Demo switching remains development-only and can target only fixed TEST users from the demo tenant.
apiRouter.post('/auth/switch-demo', (req: AuthenticatedRequest, res: Response) => {
  if (process.env.NODE_ENV === 'production') {
    return res.status(403).json({ error: 'A troca de perfil de demonstração está desabilitada em produção.' });
  }
  const { userId } = req.body;
  if (!userId) {
    return res.status(400).json({ error: 'userId é obrigatório.' });
  }

  const targetUser = db.users.find(u => u.id === userId);
  if (!targetUser || !isPublicDemoUser(targetUser)) {
    return res.status(404).json({ error: 'Usuário de demonstração não encontrado.' });
  }

  targetUser.lastLoginAt = new Date().toISOString();
  const { token } = issueUserSession(targetUser);

  setSessionCookies(res, token);
  res.json({ ...getSessionDataForUser(targetUser) });
});

// Active WhatsApp Login OTPs Map with rate limiting & attempt tracking
const activeOTPs = new Map<string, { code: string; expiresAt: number; failedAttempts?: number }>();
const otpLastSentAt = new Map<string, number>();
const publicInterestAttempts = new Map<string, number>();
const publicDriverRegistrationAttempts = new Map<string, number>();
const OTP_RESEND_COOLDOWN_MS = 60 * 1000;

// Pending registration OTPs Map
const pendingRegistrations = new Map<string, {
  code: string;
  expiresAt: number;
  companyName: string;
  cnpj: string;
  responsibleName: string;
  email: string;
  phone: string;
  passwordHash: string;
  failedAttempts: number;
  termsAccepted?: boolean;
  privacyAccepted?: boolean;
  termsVersion?: string;
  privacyVersion?: string;
  acceptedAt?: string;
  planId?: string;
}>();
const registrationLastSentAt = new Map<string, number>();
const REGISTRATION_RESEND_COOLDOWN_MS = 60 * 1000;
const REGISTRATION_MAX_FAILED_ATTEMPTS = 5;
const cleanupPendingRegistrations = () => {
  const now = Date.now();
  pendingRegistrations.forEach((pending, key) => {
    if (pending.expiresAt <= now) {
      pendingRegistrations.delete(key);
      registrationLastSentAt.delete(key);
    }
  });
};
const pendingRegistrationCleanup = setInterval(cleanupPendingRegistrations, 5 * 60 * 1000);
pendingRegistrationCleanup.unref();

const normalizePhoneForLookup = (value: string) => {
  const digits = String(value || '').replace(/\D/g, '');
  return digits.startsWith('55') && digits.length === 13 ? digits.slice(2) : digits;
};
const isValidBrazilianLoginPhone = (value: string) => /^(?:\d{10}|\d{11})$/.test(value);

// Request WhatsApp OTP for Login
apiRouter.post('/auth/request-otp', async (req: AuthenticatedRequest, res: Response) => {
  const { phone } = req.body;
  if (!phone) {
    return res.status(400).json({ error: 'Telefone é obrigatório' });
  }

  // Clean phone string to match digits
  const cleanPhone = normalizePhoneForLookup(phone);
  if (!isValidBrazilianLoginPhone(cleanPhone)) {
    return res.status(400).json({ error: 'Número de telefone inválido. Informe DDD e número com 10 ou 11 dígitos.' });
  }

  const matchingUsers = db.users.filter(user => normalizePhoneForLookup(user.phone) === cleanPhone);
  const targetUser = matchingUsers.length === 1 ? matchingUsers[0] : undefined;
  // Cooldown e teto diário valem para o telefone, exista conta ou não, para a
  // resposta não virar oráculo de existência.
  const lastSentAt = otpLastSentAt.get(cleanPhone);
  if (lastSentAt && Date.now() - lastSentAt < OTP_RESEND_COOLDOWN_MS) {
    return res.status(429).json({ error: 'Um código já foi solicitado recentemente. Aguarde um minuto antes de pedir outro.' });
  }
  if (otpDailyLimitReached(cleanPhone)) {
    return res.status(429).json({ error: 'Limite diário de códigos para este telefone atingido. Tente novamente amanhã.' });
  }
  otpLastSentAt.set(cleanPhone, Date.now());
  if (otpLastSentAt.size > 10000) {
    const cutoff = Date.now() - OTP_RESEND_COOLDOWN_MS;
    for (const [key, timestamp] of otpLastSentAt) if (timestamp < cutoff) otpLastSentAt.delete(key);
  }
  const GENERIC_OTP_RESPONSE = { success: true, message: 'Se houver uma conta ativa com este telefone, você receberá um código pelo WhatsApp.' };
  if (!targetUser || targetUser.status !== 'ATIVO') {
    // Sem conta, duplicado, pendente ou bloqueado: mesma resposta, sem envio.
    auditAuthFailure(req, 'OTP_REQUEST_GENERIC', `phone-last4:${cleanPhone.slice(-4)}`, 'Solicitação OTP respondida de forma genérica.');
    return res.json(GENERIC_OTP_RESPONSE);
  }

  // Generate a cryptographically secure 6-digit code.
  const code = String(randomInt(100000, 1000000));
  const expiresAt = Date.now() + 5 * 60 * 1000; // 5 minutes

  const cleanUserPhone = normalizePhoneForLookup(targetUser.phone);
  activeOTPs.set(cleanPhone, { code, expiresAt, failedAttempts: 0 });
  if (cleanUserPhone !== cleanPhone) {
    activeOTPs.set(cleanUserPhone, { code, expiresAt, failedAttempts: 0 });
  }
  activeOTPs.set(targetUser.id, { code, expiresAt, failedAttempts: 0 });
  recordOtpSend(cleanPhone);

  const tenantId = targetUser.tenantId || 'tenant-translog-01';
  const config = resolveWhatsAppConfig(tenantId);
  const messageBody = renderLoginOtpMessage(code, 5, targetUser.tenantId);

  // Send via WhatsApp API Gateway
  const waResult = await sendToWhatsAppGateway(config, {
    number: cleanPhone,
    body: messageBody,
    externalKey: `otp-${randomUUID()}`
  });

  db.addAuditLog({ ip: requestIp(req),
    tenantId: targetUser.tenantId || undefined,
    userId: targetUser.id,
    userName: targetUser.name,
    userRole: targetUser.role,
    action: 'OTP_REQUEST',
    entity: 'User',
    entityId: targetUser.id,
    details: `Solicitação OTP via WhatsApp para o telefone ${phone} [${waResult.success ? 'ACEITA_PELO_GATEWAY' : 'FALHA'}]`
  });
  if (!waResult.success) {
    return res.status(502).json({
      error: 'Não foi possível enviar o código pelo WhatsApp agora. Tente novamente em alguns instantes.'
    });
  }
  res.json(GENERIC_OTP_RESPONSE);
});

// Verify WhatsApp OTP for Login
const publicDriverOtpVerificationLimiter = rateLimit({
  windowMs: PUBLIC_INTEREST_RATE_WINDOW_MS,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Muitas tentativas de verificação. Aguarde alguns minutos antes de tentar novamente.' }
});
apiRouter.post('/auth/verify-otp', publicDriverOtpVerificationLimiter, async (req: AuthenticatedRequest, res: Response) => {
  const { phone, code } = req.body;
  if (!phone || !code) {
    return res.status(400).json({ error: 'Telefone e código são obrigatórios.' });
  }

  const cleanPhone = normalizePhoneForLookup(phone);
  if (!isValidBrazilianLoginPhone(cleanPhone)) {
    return res.status(400).json({ error: 'Número de telefone inválido.' });
  }
  const submittedCode = String(code).trim();
  if (!/^\d{6}$/.test(submittedCode)) {
    return res.status(400).json({ error: 'Código de verificação inválido.' });
  }

  const matchingUsers = db.users.filter(user => normalizePhoneForLookup(user.phone) === cleanPhone);
  const targetUser = matchingUsers.length === 1 ? matchingUsers[0] : undefined;

  // Interesse público pendente: conta/vínculo só nascem agora, após o OTP.
  // Se houver OTP de login válido para o mesmo telefone, ele tem prioridade.
  const pendingInterest = pendingFreightInterests.get(cleanPhone);
  if (pendingInterest) {
    const normalOtp = activeOTPs.get(cleanPhone) || (targetUser ? activeOTPs.get(targetUser.id) : undefined);
    const normalOtpMatches = Boolean(normalOtp && normalOtp.code === submittedCode && Date.now() <= normalOtp.expiresAt);
    if (!normalOtpMatches) {
      if (Date.now() > pendingInterest.expiresAt) {
        pendingFreightInterests.delete(cleanPhone);
        return res.status(400).json({ error: 'Código de verificação inválido ou expirado. Solicite um novo código.' });
      }
      const expected = Buffer.from(pendingInterest.code, 'utf8');
      const provided = Buffer.from(submittedCode, 'utf8');
      if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) {
        pendingInterest.failedAttempts += 1;
        auditAuthFailure(req, 'OTP_VERIFY_FAILED', `phone-last4:${cleanPhone.slice(-4)}`, `Código de interesse inválido; tentativa ${pendingInterest.failedAttempts}/5.`);
        if (pendingInterest.failedAttempts >= 5) {
          pendingFreightInterests.delete(cleanPhone);
          return res.status(429).json({ error: 'Muitas tentativas incorretas. Solicite um novo código.' });
        }
        return res.status(400).json({ error: 'Código de verificação inválido ou expirado. Solicite um novo código.' });
      }
      pendingFreightInterests.delete(cleanPhone);
      const materialized = materializeFreightInterest(pendingInterest, requestIp(req));
      if ('error' in materialized) return res.status(materialized.status).json({ error: materialized.error });
      const interestUser = materialized.user;
      interestUser.lastLoginAt = new Date().toISOString();
      const issued = issueUserSession(interestUser);
      db.addAuditLog({ ip: requestIp(req), tenantId: interestUser.tenantId || undefined, userId: interestUser.id, userName: interestUser.name, userRole: interestUser.role, action: 'LOGIN', entity: 'User', entityId: interestUser.id, details: 'Login via OTP após validação do interesse em frete público.' });
      await db.persistNow();
      setSessionCookies(res, issued.token, issued.refreshToken);
      return res.json({ user: sanitizeUser(interestUser), ...(isAtendoMotoristaMobileClient(req) ? { accessToken: issued.token, refreshToken: issued.refreshToken } : {}) });
    }
  }

  if (!targetUser || targetUser.status === 'BLOQUEADO') {
    auditAuthFailure(req, 'OTP_VERIFY_FAILED', `phone-last4:${cleanPhone.slice(-4)}`, 'Tentativa OTP recusada (resposta genérica).');
    return res.status(400).json({ error: 'Código de verificação inválido ou expirado. Solicite um novo código.' });
  }

  const cleanUserPhone = normalizePhoneForLookup(targetUser.phone);
  const activeOtp = activeOTPs.get(cleanPhone) || activeOTPs.get(cleanUserPhone) || activeOTPs.get(targetUser.id);

  if (!activeOtp) {
    return res.status(400).json({ error: 'Código de verificação inválido ou expirado. Solicite um novo código.' });
  }

  if (Date.now() > activeOtp.expiresAt) {
    activeOTPs.delete(cleanPhone);
    activeOTPs.delete(cleanUserPhone);
    activeOTPs.delete(targetUser.id);
    return res.status(400).json({ error: 'Código de verificação inválido ou expirado. Solicite um novo código.' });
  }

  const expectedCode = Buffer.from(activeOtp.code, 'utf8');
  const providedCode = Buffer.from(submittedCode, 'utf8');
  const codesMatch = expectedCode.length === providedCode.length && timingSafeEqual(expectedCode, providedCode);
  if (!codesMatch) {
    activeOtp.failedAttempts = (activeOtp.failedAttempts || 0) + 1;
    auditAuthFailure(req, 'OTP_VERIFY_FAILED', `user:${targetUser.id}`, `Código OTP inválido; tentativa ${activeOtp.failedAttempts}/5.`);
    if (activeOtp.failedAttempts >= 5) {
      activeOTPs.delete(cleanPhone);
      activeOTPs.delete(cleanUserPhone);
      activeOTPs.delete(targetUser.id);
      return res.status(429).json({ error: 'Muitas tentativas incorretas. Solicite um novo código.' });
    }
    return res.status(400).json({ error: 'Código de verificação inválido ou expirado. Solicite um novo código.' });
  }

  // Successful verification
  activeOTPs.delete(cleanPhone);
  activeOTPs.delete(cleanUserPhone);
  activeOTPs.delete(targetUser.id);
  const registeredDriver = db.drivers.find(item => item.userId === targetUser.id);
  if (registeredDriver?.registrationPendingVerification) {
    const driver = registeredDriver;
    const directoryConsent = driver.directoryConsentPending === true;
    targetUser.status = 'ATIVO';
    targetUser.updatedAt = new Date().toISOString();
    if (driver) {
      driver.status = 'DISPONIVEL';
      driver.directoryVisible = directoryConsent;
      driver.updatedAt = targetUser.updatedAt;
      delete driver.registrationPendingVerification;
      delete driver.directoryConsentPending;
    }
    await db.recordLegalConsent({ userId: targetUser.id, tenantId: null, termsVersion: CURRENT_LEGAL_VERSIONS.terms, privacyVersion: CURRENT_LEGAL_VERSIONS.privacy, acceptedAt: targetUser.updatedAt, ipAddress: requestIp(req), userAgent: req.get('user-agent') || '' });
    if (directoryConsent && driver) db.addAuditLog({ ip: requestIp(req), userId: targetUser.id, userName: targetUser.name, userRole: 'MOTORISTA', action: 'CONSENTIMENTO_CATALOGO_MOTORISTA', entity: 'Driver', entityId: driver.id, details: 'Motorista autorizou a exibição do perfil básico no catálogo para empresas.' });
    await db.persistNow();
  }

  if (targetUser.mfaEnabled === true) {
    return res.json({ mfaRequired: true, mfaToken: issueMfaChallenge(targetUser) });
  }

  targetUser.lastLoginAt = new Date().toISOString();
  const { token, refreshToken } = issueUserSession(targetUser);

  db.addAuditLog({ ip: requestIp(req),
    tenantId: targetUser.tenantId || undefined,
    userId: targetUser.id,
    userName: targetUser.name,
    userRole: targetUser.role,
    action: 'LOGIN',
    entity: 'User',
    entityId: targetUser.id,
    details: `Login realizado com sucesso via WhatsApp OTP`
  });

  setSessionCookies(res, token, refreshToken);
  res.json({ user: sanitizeUser(targetUser), ...(isAtendoMotoristaMobileClient(req) ? { accessToken: token, refreshToken } : {}) });
});


// ---- AO-03: MFA TOTP opt-in + recuperação de senha via WhatsApp ----
// MFA é opt-in por usuário: quem não ativou entra como antes (sem travar
// cliente). Quem ativou precisa do código do autenticador (ou código de
// recuperação de uso único) depois da senha/OTP, em qualquer caminho de login.
const MFA_CHALLENGE_TTL = '5m';
const mfaChallengeFailures = new Map<string, { attempts: number; expiresAt: number }>();
const pendingMfaEnrollments = new Map<string, { secretEnc: string; expiresAt: number }>();

function issueMfaChallenge(user: User): string {
  return jwt.sign({ userId: user.id, typ: 'mfa', jti: randomUUID() }, SAFE_JWT_SECRET, { expiresIn: MFA_CHALLENGE_TTL });
}

const sha256Hex = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

// Aceita TOTP (com anti-replay) ou código de recuperação (consome o hash).
function consumeMfaCode(user: User, submitted: string): boolean {
  const code = String(submitted || '').trim().toUpperCase();
  if (/^\d{6}$/.test(code)) {
    const secret = user.mfaSecretEnc ? decryptMfaSecret(user.mfaSecretEnc) : null;
    if (!secret) return false;
    const step = verifyTotpCode(secret, code, user.mfaLastUsedStep || 0);
    if (step === null) return false;
    user.mfaLastUsedStep = step;
    return true;
  }
  const normalized = code.replace(/[^A-Z0-9]/g, '');
  if (normalized.length !== 8 || !user.mfaRecoveryCodeHashes?.length) return false;
  const hash = sha256Hex(normalized);
  const index = user.mfaRecoveryCodeHashes.findIndex(stored => {
    const a = Buffer.from(stored, 'utf8'); const b = Buffer.from(hash, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
  });
  if (index < 0) return false;
  user.mfaRecoveryCodeHashes.splice(index, 1);
  return true;
}

async function requireCurrentPassword(user: User, password: unknown): Promise<boolean> {
  if (!user.password) return true; // conta só-OTP: sessão atual já prova posse
  if (typeof password !== 'string' || !password) return false;
  return bcrypt.compare(password, user.password).catch(() => false);
}

const mfaVerifyLimiter = rateLimit({
  windowMs: PUBLIC_INTEREST_RATE_WINDOW_MS,
  limit: 20,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Muitas tentativas. Aguarde alguns minutos antes de tentar novamente.' }
});

// Segundo fator do login: troca o desafio (5 min, 5 tentativas) por sessão.
apiRouter.post('/auth/mfa/verify', mfaVerifyLimiter, async (req: AuthenticatedRequest, res: Response) => {
  const { mfaToken, code } = req.body || {};
  let decoded: { userId?: string; typ?: string; jti?: string };
  try {
    decoded = jwt.verify(String(mfaToken || ''), SAFE_JWT_SECRET) as typeof decoded;
  } catch {
    return res.status(401).json({ error: 'Desafio de verificação expirado. Faça login novamente.' });
  }
  if (decoded.typ !== 'mfa' || !decoded.userId || !decoded.jti) {
    return res.status(401).json({ error: 'Desafio de verificação inválido. Faça login novamente.' });
  }
  const failure = mfaChallengeFailures.get(decoded.jti);
  if (failure && failure.attempts >= 5) {
    return res.status(429).json({ error: 'Muitas tentativas incorretas. Faça login novamente.' });
  }
  const targetUser = db.users.find(u => u.id === decoded.userId && u.status === 'ATIVO' && u.mfaEnabled === true);
  if (!targetUser || !consumeMfaCode(targetUser, String(code || ''))) {
    const entry = failure || { attempts: 0, expiresAt: Date.now() + 5 * 60 * 1000 };
    entry.attempts += 1;
    mfaChallengeFailures.set(decoded.jti, entry);
    if (mfaChallengeFailures.size > 10000) {
      for (const [key, value] of mfaChallengeFailures) if (value.expiresAt < Date.now()) mfaChallengeFailures.delete(key);
    }
    auditAuthFailure(req, 'MFA_VERIFY_FAILED', targetUser ? `user:${targetUser.id}` : undefined, `Código MFA inválido; tentativa ${entry.attempts}/5.`);
    return res.status(400).json({ error: 'Código de verificação inválido.' });
  }
  mfaChallengeFailures.delete(decoded.jti);
  targetUser.lastLoginAt = new Date().toISOString();
  const { token, refreshToken } = issueUserSession(targetUser);
  db.addAuditLog({ ip: requestIp(req), tenantId: targetUser.tenantId || undefined, userId: targetUser.id, userName: targetUser.name, userRole: targetUser.role, action: 'LOGIN', entity: 'User', entityId: targetUser.id, details: 'Login concluído com segundo fator (MFA).' });
  await db.persistNow();
  setSessionCookies(res, token, refreshToken);
  return res.json(sessionResponseForClient(req, targetUser, token, refreshToken));
});

// Ativação: gera segredo pendente (10 min, só memória) e devolve uma vez.
apiRouter.post('/auth/mfa/enroll', async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user) return res.status(401).json({ error: 'Não autenticado.' });
  if (isPublicDemoUser(req.user)) return res.status(403).json({ error: 'Não disponível na demonstração.' });
  if (req.user.mfaEnabled === true) return res.status(400).json({ error: 'A verificação em duas etapas já está ativa.' });
  if (!(await requireCurrentPassword(req.user, req.body?.password))) {
    return res.status(401).json({ error: 'Senha atual incorreta.' });
  }
  const secret = generateTotpSecret();
  let secretEnc: string;
  try {
    secretEnc = encryptMfaSecret(secret);
  } catch {
    return res.status(503).json({ error: 'Verificação em duas etapas indisponível no momento. Fale com o suporte.' });
  }
  pendingMfaEnrollments.set(req.user.id, { secretEnc, expiresAt: Date.now() + 10 * 60 * 1000 });
  return res.json({ secret, otpauthUri: totpProvisioningUri(secret, req.user.email) });
});

apiRouter.post('/auth/mfa/confirm', async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user) return res.status(401).json({ error: 'Não autenticado.' });
  const pending = pendingMfaEnrollments.get(req.user.id);
  if (!pending || pending.expiresAt < Date.now()) {
    pendingMfaEnrollments.delete(req.user.id);
    return res.status(400).json({ error: 'Ativação expirada. Comece novamente.' });
  }
  const secret = decryptMfaSecret(pending.secretEnc);
  const step = secret ? verifyTotpCode(secret, String(req.body?.code || ''), 0) : null;
  if (step === null) return res.status(400).json({ error: 'Código inválido. Confira o aplicativo autenticador.' });
  const recoveryCodes = Array.from({ length: 8 }, () => {
    const raw = randomBytes(5).toString('hex').toUpperCase().slice(0, 8);
    return `${raw.slice(0, 4)}-${raw.slice(4)}`;
  });
  req.user.mfaSecretEnc = pending.secretEnc;
  req.user.mfaRecoveryCodeHashes = recoveryCodes.map(code => sha256Hex(code.replace('-', '')));
  req.user.mfaEnabled = true;
  req.user.mfaEnrolledAt = new Date().toISOString();
  req.user.mfaLastUsedStep = step;
  pendingMfaEnrollments.delete(req.user.id);
  db.addAuditLog({ ip: requestIp(req), tenantId: req.user.tenantId || undefined, userId: req.user.id, userName: req.user.name, userRole: req.user.role, action: 'MFA_ENABLED', entity: 'User', entityId: req.user.id, details: 'Verificação em duas etapas ativada pelo próprio usuário.' });
  await db.persistNow();
  return res.json({ success: true, recoveryCodes });
});

apiRouter.post('/auth/mfa/disable', async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user) return res.status(401).json({ error: 'Não autenticado.' });
  if (req.user.mfaEnabled !== true) return res.status(400).json({ error: 'A verificação em duas etapas não está ativa.' });
  if (!(await requireCurrentPassword(req.user, req.body?.password))) {
    return res.status(401).json({ error: 'Senha atual incorreta.' });
  }
  if (!consumeMfaCode(req.user, String(req.body?.code || ''))) {
    return res.status(400).json({ error: 'Código de verificação inválido.' });
  }
  req.user.mfaEnabled = false;
  delete req.user.mfaSecretEnc;
  delete req.user.mfaRecoveryCodeHashes;
  delete req.user.mfaEnrolledAt;
  delete req.user.mfaLastUsedStep;
  db.addAuditLog({ ip: requestIp(req), tenantId: req.user.tenantId || undefined, userId: req.user.id, userName: req.user.name, userRole: req.user.role, action: 'MFA_DISABLED', entity: 'User', entityId: req.user.id, details: 'Verificação em duas etapas desativada pelo próprio usuário.' });
  await db.persistNow();
  return res.json({ success: true });
});

// Recuperação de senha: código WhatsApp só para o telefone já cadastrado da
// conta (nunca para número digitado livre), resposta sempre genérica.
const passwordResetCodes = new Map<string, { codeHash: string; expiresAt: number; failedAttempts: number }>();
const PASSWORD_RESET_GENERIC = { success: true, message: 'Se houver uma conta ativa com este e-mail, você receberá um código pelo WhatsApp cadastrado.' };

apiRouter.post('/auth/password-reset/request', mfaVerifyLimiter, async (req: AuthenticatedRequest, res: Response) => {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  if (!email) return res.status(400).json({ error: 'E-mail é obrigatório.' });
  const targetUser = db.users.find(u => u.email.toLowerCase() === email);
  const cleanPhone = targetUser ? normalizePhoneForLookup(targetUser.phone) : '';
  const phoneUnique = cleanPhone
    ? db.users.filter(u => normalizePhoneForLookup(u.phone) === cleanPhone).length === 1
    : false;
  if (!targetUser || targetUser.status !== 'ATIVO' || !isValidBrazilianLoginPhone(cleanPhone) || !phoneUnique) {
    auditAuthFailure(req, 'PASSWORD_RESET_GENERIC', email, 'Recuperação de senha respondida de forma genérica.');
    return res.json(PASSWORD_RESET_GENERIC);
  }
  const lastSentAt = otpLastSentAt.get(cleanPhone);
  if (lastSentAt && Date.now() - lastSentAt < OTP_RESEND_COOLDOWN_MS) {
    return res.status(429).json({ error: 'Um código já foi solicitado recentemente. Aguarde um minuto antes de pedir outro.' });
  }
  if (otpDailyLimitReached(cleanPhone)) {
    return res.status(429).json({ error: 'Limite diário de códigos para este telefone atingido. Tente novamente amanhã.' });
  }
  const code = String(randomInt(100000, 1000000));
  passwordResetCodes.set(targetUser.id, { codeHash: sha256Hex(code), expiresAt: Date.now() + 10 * 60 * 1000, failedAttempts: 0 });
  otpLastSentAt.set(cleanPhone, Date.now());
  recordOtpSend(cleanPhone);
  const config = resolveWhatsAppConfig(targetUser.tenantId || 'tenant-translog-01');
  const waResult = await sendToWhatsAppGateway(config, {
    number: cleanPhone,
    body: `Atendo One: seu código para redefinir a senha é ${code}. Válido por 10 minutos. Não compartilhe este código.`,
    externalKey: `pwd-reset-${randomUUID()}`
  });
  db.addAuditLog({ ip: requestIp(req), tenantId: targetUser.tenantId || undefined, userId: targetUser.id, userName: targetUser.name, userRole: targetUser.role, action: 'PASSWORD_RESET_REQUEST', entity: 'User', entityId: targetUser.id, details: `Código de recuperação enviado ao WhatsApp cadastrado [${waResult.success ? 'ACEITA_PELO_GATEWAY' : 'FALHA'}].` });
  if (!waResult.success) {
    passwordResetCodes.delete(targetUser.id);
    return res.status(502).json({ error: 'Não foi possível enviar o código pelo WhatsApp agora. Tente novamente em alguns instantes.' });
  }
  return res.json(PASSWORD_RESET_GENERIC);
});

apiRouter.post('/auth/password-reset/confirm', mfaVerifyLimiter, async (req: AuthenticatedRequest, res: Response) => {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  const code = String(req.body?.code || '').trim();
  const newPassword = typeof req.body?.newPassword === 'string' ? req.body.newPassword : '';
  if (newPassword.length < MIN_PASSWORD_LENGTH) {
    return res.status(400).json({ error: `A nova senha deve ter pelo menos ${MIN_PASSWORD_LENGTH} caracteres.` });
  }
  const targetUser = db.users.find(u => u.email.toLowerCase() === email && u.status === 'ATIVO');
  const pending = targetUser ? passwordResetCodes.get(targetUser.id) : undefined;
  const GENERIC_RESET_ERROR = 'Código de verificação inválido ou expirado. Solicite um novo código.';
  if (!targetUser || !pending || pending.expiresAt < Date.now()) {
    if (targetUser) passwordResetCodes.delete(targetUser.id);
    return res.status(400).json({ error: GENERIC_RESET_ERROR });
  }
  const expected = Buffer.from(pending.codeHash, 'utf8');
  const provided = Buffer.from(sha256Hex(code), 'utf8');
  if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) {
    pending.failedAttempts += 1;
    auditAuthFailure(req, 'PASSWORD_RESET_FAILED', `user:${targetUser.id}`, `Código de recuperação inválido; tentativa ${pending.failedAttempts}/5.`);
    if (pending.failedAttempts >= 5) passwordResetCodes.delete(targetUser.id);
    return res.status(400).json({ error: GENERIC_RESET_ERROR });
  }
  passwordResetCodes.delete(targetUser.id);
  targetUser.password = await bcrypt.hash(newPassword, 12);
  targetUser.updatedAt = new Date().toISOString();
  revokeUserSessions(targetUser);
  db.addAuditLog({ ip: requestIp(req), tenantId: targetUser.tenantId || undefined, userId: targetUser.id, userName: targetUser.name, userRole: targetUser.role, action: 'PASSWORD_RESET', entity: 'User', entityId: targetUser.id, details: 'Senha redefinida via código WhatsApp; sessões anteriores revogadas.' });
  await db.persistNow();
  return res.json({ success: true, message: 'Senha redefinida. Entre com a nova senha.' });
});

interface AtendoProvisionResult {
  status: NonNullable<Tenant['atendoCrmProvisioningStatus']>;
  externalTenantId?: string;
  error?: string;
}

async function provisionAtendoCrmTenant(tenant: Tenant): Promise<AtendoProvisionResult> {
  await db.waitForPersistence();
  if (tenant.atendoCrmTenantId && tenant.atendoCrmProvisioningStatus === 'PROVISIONED') {
    return { status: 'PROVISIONED', externalTenantId: tenant.atendoCrmTenantId };
  }

  const config = db.atendoCrmAdminConfig;
  if (!config.baseUrl || !config.apiId || !config.bearerToken) {
    tenant.atendoCrmProvisioningStatus = 'NOT_CONFIGURED';
    tenant.atendoCrmProvisioningError = 'Configuração administrativa do Atendo CRM não está disponível.';
    await db.persistNow();
    return { status: 'NOT_CONFIGURED', error: tenant.atendoCrmProvisioningError };
  }

  tenant.atendoCrmProvisioningStatus = 'PENDING';
  tenant.atendoCrmProvisioningError = undefined;
  await db.persistNow();

  try {
    const generatedPassword = randomBytes(24).toString('base64url');
    const request = buildAtendoCrmCreateTenantRequest(config, tenant, generatedPassword);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 12000);
    let response: globalThis.Response;
    try {
      response = await fetch(request.url, {
        method: request.method,
        headers: request.headers,
        body: JSON.stringify(request.body),
        signal: controller.signal
      });
    } finally {
      clearTimeout(timeoutId);
    }

    const contentType = response.headers.get('content-type') || '';
    const responseData = contentType.includes('application/json') ? await response.json() : await response.text();
    if (!response.ok) {
      tenant.atendoCrmProvisioningStatus = 'ERROR';
      const providerMessage = typeof responseData === 'string'
        ? responseData.replace(/\s+/g, ' ').trim().slice(0, 180)
        : String(responseData?.message || responseData?.error || responseData?.detail || '').replace(/\s+/g, ' ').trim().slice(0, 180);
      tenant.atendoCrmProvisioningError = `Atendo CRM retornou HTTP ${response.status}${providerMessage ? `: ${providerMessage}` : '.'}`;
      db.addErrorLog({ service: 'atendo-crm-admin', route: 'createtenant', method: 'POST', statusCode: response.status, event: 'ATENDO_CRM_PROVISIONING_REJECTED', message: 'O Atendo CRM rejeitou o provisionamento de uma empresa.' });
      await db.persistNow();
      return { status: 'ERROR', error: tenant.atendoCrmProvisioningError };
    }

    const externalTenantId = externalTenantIdFromResponse(responseData);
    if (!externalTenantId) {
      tenant.atendoCrmProvisioningStatus = 'ERROR';
      tenant.atendoCrmProvisioningError = 'Atendo CRM respondeu sem identificador externo reconhecível.';
      db.addErrorLog({ service: 'atendo-crm-admin', route: 'createtenant', method: 'POST', statusCode: response.status, event: 'ATENDO_CRM_PROVISIONING_INVALID_RESPONSE', message: 'O Atendo CRM respondeu sem identificador de tenant reconhecível.' });
      await db.persistNow();
      return { status: 'ERROR', error: tenant.atendoCrmProvisioningError };
    }

    tenant.atendoCrmTenantId = externalTenantId;
    tenant.atendoCrmProvisioningStatus = 'PROVISIONED';
    tenant.atendoCrmProvisionedAt = new Date().toISOString();
    tenant.atendoCrmProvisioningError = undefined;
    await db.persistNow();
    return { status: 'PROVISIONED', externalTenantId };
  } catch (error: any) {
    tenant.atendoCrmProvisioningStatus = 'ERROR';
    const reason = String(error?.name === 'AbortError' ? 'tempo limite excedido' : error?.message || '').replace(/\s+/g, ' ').trim().slice(0, 180);
    tenant.atendoCrmProvisioningError = `Falha de comunicação com o Atendo CRM durante o provisionamento${reason ? `: ${reason}` : '.'}`;
    db.addErrorLog({ service: 'atendo-crm-admin', route: 'createtenant', method: 'POST', event: 'ATENDO_CRM_PROVISIONING_ERROR', message: 'Falha de comunicação ao provisionar uma empresa no Atendo CRM.' });
    await db.persistNow();
    return { status: 'ERROR', error: tenant.atendoCrmProvisioningError };
  }
}

// Register Company (Tenant + Admin User in PENDENTE state)
apiRouter.post('/auth/register-company', async (req: AuthenticatedRequest, res: Response) => {
  const { companyName, cnpj, responsibleName, email, phone, password, termsAccepted, privacyAccepted, planId } = req.body || {};
  const selectedPlan = isPlanId(planId) ? canonicalPlan(planId).id : 'BASICO';
  const normalizedCompanyName = String(companyName || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 160);
  const normalizedCnpj = normalizePublicIdentity(cnpj);
  const normalizedResponsibleName = String(responsibleName || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 160);
  const normalizedEmail = String(email || '').trim().toLowerCase();
  const normalizedPhone = String(phone || '').trim();
  const cleanRegistrationPhone = normalizePhoneForLookup(normalizedPhone);
  const passwordValue = typeof password === 'string' ? password : '';

  if (normalizedCompanyName.length < 3 || normalizedResponsibleName.length < 3 || !/^\S+@\S+\.\S+$/.test(normalizedEmail) || !isValidCnpj(normalizedCnpj) || !isValidBrazilianLoginPhone(cleanRegistrationPhone) || passwordValue.length < MIN_PASSWORD_LENGTH || termsAccepted !== true || privacyAccepted !== true) {
    return res.status(400).json({ error: 'Preencha os campos com formatos válidos e aceite os termos.' });
  }

  if (otpDailyLimitReached(cleanRegistrationPhone)) {
    return res.status(429).json({ error: 'Limite diário de códigos para este telefone atingido. Tente novamente amanhã.' });
  }
  // E-mail/CNPJ já cadastrados: mesma resposta do sucesso, sem criar
  // pendência nem enviar código (não revela existência).
  const duplicateRegistration = db.users.some(u => String(u.email || '').trim().toLowerCase() === normalizedEmail)
    || db.tenants.some(t => normalizePublicIdentity(t.cnpj) === normalizedCnpj)
    || db.users.some(u => u.phone && normalizePhoneForLookup(u.phone) === cleanRegistrationPhone);
  if (duplicateRegistration) {
    return res.json({
      success: true,
      message: 'Se os dados estiverem corretos e ainda não houver cadastro, você receberá um código de verificação pelo WhatsApp do responsável.'
    });
  }

  cleanupPendingRegistrations();
  const key = normalizedEmail;
  const previousPending = pendingRegistrations.get(key);
  const previousSentAt = registrationLastSentAt.get(key);
  if (previousPending && previousSentAt && Date.now() - previousSentAt < REGISTRATION_RESEND_COOLDOWN_MS) {
    return res.status(429).json({ error: 'Aguarde um minuto antes de solicitar outro código.' });
  }

  // Generate a cryptographically secure verification code and hash the password before keeping it pending.
  const code = String(randomInt(100000, 1000000));
  const passwordHash = await bcrypt.hash(passwordValue, 12);
  const expiresAt = Date.now() + 15 * 60 * 1000; // 15 minutes

  pendingRegistrations.set(key, {
    code,
    expiresAt,
    companyName: normalizedCompanyName,
    cnpj: normalizedCnpj,
    responsibleName: normalizedResponsibleName,
    email: normalizedEmail,
    phone: cleanRegistrationPhone,
    passwordHash,
    failedAttempts: 0,
    termsAccepted: true,
    privacyAccepted: true,
    termsVersion: CURRENT_LEGAL_VERSIONS.terms,
    privacyVersion: CURRENT_LEGAL_VERSIONS.privacy,
    acceptedAt: new Date().toISOString(),
    planId: selectedPlan
  });
  registrationLastSentAt.set(key, Date.now());
  recordOtpSend(cleanRegistrationPhone);

  // Attempt real WhatsApp dispatch if gateway configured
  const cleanPhone = cleanRegistrationPhone;
  const config = db.globalWhatsAppConfig;
  if (config?.baseUrl && config?.token && config?.isActive) {
    sendToWhatsAppGateway(config, {
      number: cleanPhone,
      body: `🚚 [Atendo One] Olá ${responsibleName}, seu código de verificação para o cadastro da empresa ${companyName} é: *${code}*.`,
      externalKey: `reg-wa-${randomUUID()}`
    }).catch(err => console.error('WhatsApp reg err:', err));
  }

  res.json({
    success: true,
    message: 'Se os dados estiverem corretos e ainda não houver cadastro, você receberá um código de verificação pelo WhatsApp do responsável.'
  });
});

// Verify Registration Code and complete creation in PENDENTE state
apiRouter.post('/auth/verify-registration', async (req: AuthenticatedRequest, res: Response) => {
  const { email, code } = req.body;
  if (!email || !code) {
    return res.status(400).json({ error: 'E-mail e código de verificação são obrigatórios.' });
  }

  const key = String(email).trim().toLowerCase();
  const pending = pendingRegistrations.get(key);

  if (!pending) {
    return res.status(400).json({ error: 'Código de verificação inválido ou expirado. Solicite um novo código.' });
  }

  if (Date.now() > pending.expiresAt) {
    pendingRegistrations.delete(key);
    registrationLastSentAt.delete(key);
    return res.status(400).json({ error: 'Código de verificação inválido ou expirado. Solicite um novo código.' });
  }

  const submittedCode = String(code).trim();
  const expectedCode = Buffer.from(pending.code, 'utf8');
  const providedCode = Buffer.from(submittedCode, 'utf8');
  const codesMatch = /^\d{6}$/.test(submittedCode) && expectedCode.length === providedCode.length && timingSafeEqual(expectedCode, providedCode);
  if (!codesMatch) {
    pending.failedAttempts += 1;
    if (pending.failedAttempts >= REGISTRATION_MAX_FAILED_ATTEMPTS) {
      pendingRegistrations.delete(key);
      return res.status(429).json({ error: 'Muitas tentativas incorretas. Faça o cadastro novamente.' });
    }
    return res.status(400).json({ error: 'Código de verificação inválido ou expirado. Solicite um novo código.' });
  }

  // Success! Create actual database structures in PENDENTE state
  const tenantId = `tenant-${randomUUID()}`;
  const userId = `user-${randomUUID()}`;
  const now = new Date().toISOString();

  const hashedPassword = pending.passwordHash;

  const newTenant: Tenant = {
    id: tenantId,
    name: pending.companyName,
    legalName: pending.companyName,
    cnpj: pending.cnpj,
    email: pending.email,
    phone: pending.phone,
    zipCode: '01000-000',
    address: 'Av. Industrial',
    number: '123',
    neighborhood: 'Distrito Industrial',
    city: 'São Paulo',
    state: 'SP',
    status: 'PENDENTE', // Crucial: Starts as PENDENTE
    notificationPlan: canonicalPlan(pending.planId).ownWhatsAppIncluded ? 'OWN_NUMBER' : 'SAAS_FREE',
    notificationBillingStatus: canonicalPlan(pending.planId).ownWhatsAppIncluded ? 'ACTIVE' : 'NOT_REQUIRED',
    plan: canonicalPlan(pending.planId).id,
    planLimits: planLimitsFor(pending.planId),
    createdAt: now,
    updatedAt: now
  };

  const newUser: User = {
    id: userId,
    tenantId: tenantId,
    name: pending.responsibleName,
    email: pending.email,
    phone: pending.phone,
    role: 'EMPRESA_SUPER_ADMIN', // Owner of the tenant
    status: 'PENDENTE',
    accountType: 'REAL',
    readOnly: false,
    password: hashedPassword,
    termsAcceptedAt: pending.acceptedAt || now,
    privacyAcceptedAt: pending.acceptedAt || now,
    termsVersion: pending.termsVersion || CURRENT_LEGAL_VERSIONS.terms,
    privacyVersion: pending.privacyVersion || CURRENT_LEGAL_VERSIONS.privacy,
    createdAt: now
  };

  db.tenants.push(newTenant);
  db.users.push(newUser);
  await db.recordLegalConsent({
    userId: newUser.id,
    tenantId,
    termsVersion: pending.termsVersion || CURRENT_LEGAL_VERSIONS.terms,
    privacyVersion: pending.privacyVersion || CURRENT_LEGAL_VERSIONS.privacy,
    acceptedAt: pending.acceptedAt || now,
    ipAddress: req.ip,
    userAgent: req.get('user-agent') || ''
  });
  void dispatchConfiguredNotification('EMPRESA_CADASTRADA', [
    newUser,
    ...db.users.filter(user => user.role === 'SUPER_ADMIN')
  ], {
    nome: newUser.name,
    empresa: newTenant.name,
    email: newUser.email,
    telefone: newUser.phone,
    tenantId,
    link: process.env.APP_URL || ''
  });

  // Generate Super Admin Alert
  db.addNotification({
    tenantId: null,
    title: '🏢 Novo Cadastro de Empresa',
    message: `A empresa "${pending.companyName}" se cadastrou e aguarda sua aprovação no Painel Global.`,
    type: 'SISTEMA',
    userId: 'user-superadmin'
  });

  db.addAuditLog({ ip: requestIp(req),
    tenantId,
    userId,
    userName: pending.responsibleName,
    userRole: 'EMPRESA_SUPER_ADMIN',
    action: 'REGISTRO_EMPRESA',
    entity: 'Tenant',
    entityId: tenantId,
    details: `Empresa ${pending.companyName} cadastrada e verificada por código. Aguardando aprovação do Super Admin.`
  });

  const provisioning = await provisionAtendoCrmTenant(newTenant);
  pendingRegistrations.delete(key);
  registrationLastSentAt.delete(key);

  res.json({
    success: true,
    provisioningStatus: provisioning.status,
    message: provisioning.status === 'PROVISIONED'
      ? 'Cadastro realizado e empresa criada no Atendo CRM. Aguarde a liberação do Super Administrador para acessar a plataforma.'
      : 'Cadastro realizado no Gestor. O provisionamento do Atendo CRM ficará pendente para nova tentativa pelo administrador.'
  });
});

// Legacy public driver route disabled: use the global quick-registration flow or the authenticated company route.
apiRouter.post('/auth/register-driver', (_req: AuthenticatedRequest, res: Response) => {
  return res.status(410).json({ error: 'Este endpoint legado foi desativado. Use o cadastro rápido da vitrine ou o cadastro autenticado da empresa.' });
});

/* =========================================================================
   2. TENANTS & SAAS MANAGEMENT (Super Admin & Company Admins)
   ========================================================================= */

// List tenants
apiRouter.get('/tenants', (req: AuthenticatedRequest, res: Response) => {
  if (req.user?.role === 'SUPER_ADMIN') {
    return res.json(db.tenants);
  }
  // Company users only see their own tenant
  const tenant = db.tenants.find(t => t.id === req.user?.tenantId);
  res.json(tenant ? [tenant] : []);
});

// Create tenant (Super Admin only)
apiRouter.post('/tenants', async (req: AuthenticatedRequest, res: Response) => {
  if (req.user?.role !== 'SUPER_ADMIN') {
    return res.status(403).json({ error: 'Apenas Super Admin pode criar empresas' });
  }
  await db.waitForPersistence();

  const {
    name, legalName, cnpj, email, phone, city, state, plan, allowedOperations,
    responsibleName, password, termsAccepted, privacyAccepted
  } = req.body || {};
  const normalizedName = String(name || '').trim();
  const normalizedEmail = String(email || '').trim().toLowerCase();
  const normalizedCnpj = String(cnpj || '').replace(/\D/g, '');
  const normalizedPhone = String(phone || '').trim();

  if (!normalizedName || normalizedName.length < 2 || !isValidCnpj(normalizedCnpj) || !responsibleName || !normalizedEmail || !normalizedPhone || !password) {
    return res.status(400).json({ error: 'Preencha os mesmos campos obrigatórios do cadastro da home.' });
  }
  if (!/^\S+@\S+\.\S+$/.test(normalizedEmail)) {
    return res.status(400).json({ error: 'Informe um e-mail válido para o responsável.' });
  }
  if (normalizePhoneForLookup(normalizedPhone).length < 10) {
    return res.status(400).json({ error: 'Informe um celular válido para o responsável.' });
  }
  if (String(password).length < MIN_PASSWORD_LENGTH || password !== req.body.confirmPassword) {
    return res.status(400).json({ error: `A senha deve ter pelo menos ${MIN_PASSWORD_LENGTH} caracteres e coincidir com a confirmação.` });
  }
  if (termsAccepted !== true || privacyAccepted !== true) {
    return res.status(400).json({ error: 'O cadastro exige aceite dos Termos de Uso e da Política de Privacidade.' });
  }
  if (db.tenants.some(tenant => String(tenant.cnpj || '').replace(/\D/g, '') === normalizedCnpj)) {
    return res.status(400).json({ error: 'Este CNPJ já está cadastrado no sistema.' });
  }
  if (db.users.some(user => user.email?.trim().toLowerCase() === normalizedEmail)) {
    return res.status(400).json({ error: 'Este e-mail já está sendo utilizado por outra conta.' });
  }

  const now = new Date().toISOString();
  const selectedPlan = plan === 'EMPRESARIAL' || plan === 'PROFISSIONAL' ? plan : 'BASICO';
  const newTenant: Tenant = {
    id: `tenant-${randomUUID()}`,
    name: normalizedName,
    legalName: String(legalName || normalizedName).trim() || normalizedName,
    cnpj: String(cnpj).trim(),
    email: normalizedEmail,
    phone: normalizedPhone,
    zipCode: String(req.body.zipCode || '').trim(),
    address: String(req.body.address || '').trim(),
    number: String(req.body.number || '').trim(),
    neighborhood: String(req.body.neighborhood || '').trim(),
    city: String(city || '').trim(),
    state: String(state || '').trim().toUpperCase(),
    status: 'ATIVA',
    notificationPlan: 'SAAS_FREE',
    notificationBillingStatus: 'NOT_REQUIRED',
    plan: selectedPlan,
    allowedOperations: Array.isArray(allowedOperations) && allowedOperations.length ? allowedOperations : ['CARGA_GERAL'],
    planLimits: planLimitsFor(selectedPlan),
    atendoCrmProvisioningStatus: 'PENDING',
    createdAt: now,
    updatedAt: now
  };

  const newUser: User = {
    id: `user-${randomUUID()}`,
    tenantId: newTenant.id,
    name: String(responsibleName).trim(),
    email: normalizedEmail,
    phone: normalizedPhone,
    role: 'EMPRESA_SUPER_ADMIN',
    status: 'ATIVO',
    accountType: 'REAL',
    readOnly: false,
    password: await bcrypt.hash(String(password), 10),
    termsAcceptedAt: now,
    privacyAcceptedAt: now,
    termsVersion: CURRENT_LEGAL_VERSIONS.terms,
    privacyVersion: CURRENT_LEGAL_VERSIONS.privacy,
    createdAt: now
  };

  db.tenants.push(newTenant);
  db.users.push(newUser);
  await db.recordLegalConsent({ userId: newUser.id, tenantId: newTenant.id, termsVersion: CURRENT_LEGAL_VERSIONS.terms, privacyVersion: CURRENT_LEGAL_VERSIONS.privacy, acceptedAt: now, ipAddress: req.ip, userAgent: req.get('user-agent') || '' });

  db.addAuditLog({ ip: requestIp(req),
    userId: req.user.id,
    userName: req.user.name,
    userRole: req.user.role,
    action: 'CRIACAO_EMPRESA',
    entity: 'Tenant',
    entityId: newTenant.id,
    details: `Empresa ${newTenant.name} criada com administrador responsável e provisionamento Atendo CRM iniciado.`
  });

  const provisioning = await provisionAtendoCrmTenant(newTenant);
  await db.persistNow();
  void dispatchConfiguredNotification('EMPRESA_CADASTRADA', [newUser, ...db.users.filter(user => user.role === 'SUPER_ADMIN')], { nome: newUser.name, empresa: newTenant.name, email: newUser.email, telefone: newUser.phone, tenantId: newTenant.id, link: process.env.APP_URL || '' });

  res.status(201).json({ ...newTenant, atendoCrmProvisioningStatus: provisioning.status, atendoCrmTenantId: provisioning.externalTenantId });
});

// Retry external Atendo CRM provisioning without exposing admin credentials
apiRouter.post('/tenants/:id/provision-atendo', async (req: AuthenticatedRequest, res: Response) => {
  if (req.user?.role !== 'SUPER_ADMIN') return res.status(403).json({ error: 'Apenas Super Admin pode reprocessar o provisionamento Atendo CRM.' });
  const tenant = db.tenants.find(item => item.id === req.params.id);
  if (!tenant) return res.status(404).json({ error: 'Empresa não encontrada.' });
  const result = await provisionAtendoCrmTenant(tenant);
  await db.persistNow();
  return res.json({ success: result.status === 'PROVISIONED', status: result.status, tenant: { ...tenant, atendoCrmProvisioningError: result.status === 'ERROR' ? tenant.atendoCrmProvisioningError : undefined } });
});

apiRouter.put('/tenants/:id', async (req: AuthenticatedRequest, res: Response) => {
  const isSuperAdmin = req.user?.role === 'SUPER_ADMIN';
  const isCompanyAdmin = (req.user?.role === 'EMPRESA_SUPER_ADMIN' || req.user?.role === 'ADMIN') && req.user?.tenantId === req.params.id;

  if (!isSuperAdmin && !isCompanyAdmin) {
    return res.status(403).json({ error: 'Sem permissão para editar esta empresa' });
  }

  const tenant = db.tenants.find(t => t.id === req.params.id);
  if (!tenant) return res.status(404).json({ error: 'Empresa não encontrada' });

  const { name, legalName, cnpj, email, phone, zipCode, address, number, neighborhood, city, state, plan, status, allowedOperations } = req.body;
  // Validar tudo antes de mutar: erro não pode deixar a empresa meio editada.
  if (cnpj && String(cnpj).replace(/\D/g, '') !== String(tenant.cnpj || '').replace(/\D/g, '') && !isValidCnpj(cnpj)) return res.status(400).json({ error: 'CNPJ inválido: confira os dígitos verificadores.' });
  if (plan && plan !== tenant.plan && !isSuperAdmin) return res.status(403).json({ error: 'Apenas o Super Administrador pode alterar o plano contratado da empresa.' });
  if (status && status !== tenant.status && !isSuperAdmin) return res.status(403).json({ error: 'Apenas o Super Administrador pode aprovar ou alterar o status operacional da empresa.' });
  if (name) tenant.name = name;
  if (legalName) tenant.legalName = legalName;
  if (cnpj) tenant.cnpj = cnpj;
  if (email) tenant.email = email;
  if (phone) tenant.phone = phone;
  if (zipCode) tenant.zipCode = zipCode;
  if (address) tenant.address = address;
  if (number) tenant.number = number;
  if (neighborhood) tenant.neighborhood = neighborhood;
  if (city) tenant.city = city;
  if (state) tenant.state = state;

  // Security check: Only Super Admin can change plan limits, subscription status, and allowed operations
  if (allowedOperations && isSuperAdmin) {
    tenant.allowedOperations = allowedOperations;
  }

  if (plan && plan !== tenant.plan) {
    tenant.plan = plan;
    tenant.planLimits = planLimitsFor(plan);
  }

  if (status && status !== tenant.status) {
    tenant.status = status;
    // Auto-approve associated users when the tenant/company is approved
    if (status === 'ATIVA') {
      db.users.forEach(u => {
        if (u.tenantId === tenant.id && u.status === 'PENDENTE') {
          u.status = 'ATIVO';
        }
      });
      // Teste grátis de 14 dias sem cartão, a partir da aprovação. Ao
      // vencer, nada é apagado: o vencimento fica registrado para a
      // cobrança/ativação comercial (corte é decisão separada).
      if (!tenant.trialEndsAt && tenant.billingStatus !== 'ACTIVE') {
        tenant.trialStartedAt = new Date().toISOString();
        tenant.trialEndsAt = new Date(Date.now() + TRIAL_DAYS * 86400000).toISOString();
        tenant.billingNextDueDate = tenant.trialEndsAt;
      }
      // The approval message must go to the responsible person who completed
      // the registration, not to every tenant user or the gateway sender.
      const responsibleUser = db.users.find(user =>
        user.tenantId === tenant.id &&
        user.role === 'EMPRESA_SUPER_ADMIN' &&
        String(user.email || '').trim().toLowerCase() === String(tenant.email || '').trim().toLowerCase()
      ) || db.users.find(user => user.tenantId === tenant.id && user.role === 'EMPRESA_SUPER_ADMIN');
      const notificationRecipients = [
        responsibleUser,
        ...db.users.filter(user => user.role === 'SUPER_ADMIN')
      ].filter((user): user is User => Boolean(user));
      void dispatchConfiguredNotification('EMPRESA_APROVADA', notificationRecipients, {
        nome: responsibleUser?.name || tenant.name,
        empresa: tenant.name,
        tenantId: tenant.id,
        link: process.env.APP_URL || ''
      });

      // A aprovação dispara o provisionamento e aguarda o retorno para que o
      // painel mostre imediatamente se a empresa foi criada no CRM Atendo.
      await provisionAtendoCrmTenant(tenant);
    }
  }
  tenant.updatedAt = new Date().toISOString();

  db.addAuditLog({ ip: requestIp(req),
    userId: req.user!.id,
    userName: req.user!.name,
    userRole: req.user!.role,
    action: 'ATUALIZAR_EMPRESA',
    entity: 'Tenant',
    entityId: tenant.id,
    details: `Empresa ${tenant.name} atualizada`
  });

  await db.persistNow();
  res.json(tenant);
});

// Manual plan activation for SaaS operations; does not create an Asaas subscription.
apiRouter.post('/tenants/:id/activate-plan', async (req: AuthenticatedRequest, res: Response) => {
  if (req.user?.role !== 'SUPER_ADMIN') return res.status(403).json({ error: 'Apenas Super Admin pode ativar planos manualmente.' });
  const tenant = db.tenants.find(item => item.id === req.params.id);
  if (!tenant) return res.status(404).json({ error: 'Empresa não encontrada.' });
  const plan = req.body?.plan || tenant.plan;
  const validPlans = ['BASICO', 'PROFISSIONAL', 'EMPRESARIAL'];
  if (!validPlans.includes(plan)) return res.status(400).json({ error: 'Plano inválido.' });
  const days = Number(req.body?.days ?? 30);
  if (!Number.isInteger(days) || days < 1 || days > 3660) return res.status(400).json({ error: 'A validade deve ser um número inteiro entre 1 e 3660 dias.' });
  tenant.plan = plan;
  tenant.planLimits = planLimitsFor(plan);
  tenant.status = 'ATIVA';
  tenant.billingStatus = 'ACTIVE';
  tenant.billingCycle = 'MANUAL';
  tenant.billingNextDueDate = new Date(Date.now() + days * 86400000).toISOString();
  tenant.updatedAt = new Date().toISOString();
  db.users.forEach(user => { if (user.tenantId === tenant.id && user.status === 'PENDENTE') user.status = 'ATIVO'; });
  db.addAuditLog({ ip: requestIp(req), userId: req.user.id, userName: req.user.name, userRole: req.user.role, action: 'ATIVAR_PLANO_MANUAL', entity: 'Tenant', entityId: tenant.id, details: `Plano ${plan} ativado manualmente por ${days} dias.` });
  await db.persistNow();
  return res.json({ success: true, tenant });
});

apiRouter.delete('/tenants/:id', async (req: AuthenticatedRequest, res: Response) => {
  if (req.user?.role !== 'SUPER_ADMIN') {
    return res.status(403).json({ error: 'Apenas Super Admin pode excluir empresas' });
  }

  const index = db.tenants.findIndex(t => t.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: 'Empresa não encontrada' });

  if (db.tenants.length <= 1) {
    return res.status(400).json({ error: 'Não é possível excluir a última empresa do sistema' });
  }

  const tenant = db.tenants[index];
  tenant.status = 'INATIVA';
  tenant.updatedAt = new Date().toISOString();

  db.addAuditLog({ ip: requestIp(req),
    tenantId: tenant.id,
    userId: req.user!.id,
    userName: req.user!.name,
    userRole: req.user!.role,
    action: 'DESATIVAR_EMPRESA',
    entity: 'Tenant',
    entityId: tenant.id,
    details: `Empresa ${tenant.name} desativada sem apagar usuários, documentos ou histórico.`
  });
  await db.persistNow();

  res.json({ success: true, message: 'Empresa desativada; usuários, documentos e histórico preservados.' });
});

/* =========================================================================
   3. USERS MANAGEMENT
   ========================================================================= */

apiRouter.get('/users', (req: AuthenticatedRequest, res: Response) => {
  if (req.user?.role === 'SUPER_ADMIN') {
    return res.json(db.users.map(sanitizeUser));
  }
  // Só administradores da empresa listam usuários, e somente da própria
  // empresa (tenant não-nulo). Motorista global (tenantId=null) não lista
  // ninguém — antes casava com todos os tenantId=null, incl. SUPER_ADMIN.
  if (!req.user || !TENANT_ADMIN_ROLES.includes(req.user.role) || !req.user.tenantId) {
    return res.status(403).json({ error: 'Somente administradores da empresa podem listar usuários.' });
  }
  const tenantUsers = db.users.filter(u => sameTenantId(u.tenantId, req.user!.tenantId));
  res.json(tenantUsers.map(sanitizeUser));
});

const duplicateUserProfile = (user: User) => {
  const driver = user.driverId ? db.drivers.find(item => item.id === user.driverId || item.userId === user.id) : undefined;
  return {
    name: normalizeGeoText(user.name),
    email: String(user.email || '').trim().toLowerCase(),
    phone: normalizePhoneForLookup(user.phone),
    address: normalizeGeoText(driver?.address),
    city: normalizeGeoText(driver?.city),
    state: normalizeGeoText(driver?.state),
    cpf: normalizePublicIdentity(driver?.cpf),
    cnh: normalizePublicIdentity(driver?.cnh)
  };
};
const duplicateMatches = (left: User, right: User): string[] => {
  const a = duplicateUserProfile(left);
  const b = duplicateUserProfile(right);
  const matched: string[] = [];
  if (a.name && a.name === b.name) matched.push('nome');
  if (a.phone && a.phone === b.phone) matched.push('telefone');
  if (a.email && a.email === b.email) matched.push('e-mail');
  if (a.address && a.address === b.address && a.city === b.city && a.state === b.state) matched.push('endereço');
  if (a.cpf && a.cpf === b.cpf) matched.push('CPF');
  if (a.cnh && a.cnh === b.cnh) matched.push('CNH');
  return matched;
};
const duplicateCandidatePayload = (user: User, matchedFields: string[]) => {
  const driver = user.driverId ? db.drivers.find(item => item.id === user.driverId || item.userId === user.id) : undefined;
  return {
    user: sanitizeUser(user),
    matchedFields,
    comparison: {
      name: user.name,
      email: user.email,
      phone: user.phone,
      address: driver?.address || '',
      city: driver?.city || '',
      state: driver?.state || '',
      role: user.role,
      hasDriverProfile: Boolean(driver)
    }
  };
};

apiRouter.get('/users/duplicate-candidates', (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || !canManageTenantDirectory(req.user) || isTestOrDemoUser(req.user)) return res.status(403).json({ error: 'Somente administradores reais podem consultar duplicidades.' });
  const tenantId = req.user.role === 'SUPER_ADMIN' ? String(req.query.tenantId || '').trim() : String(req.user.tenantId || '').trim();
  if (!tenantId) return res.status(400).json({ error: 'Empresa não identificada.' });
  const scopedUsers = db.users.filter(item => item.tenantId === tenantId && item.status !== 'BLOQUEADO' && !item.mergedIntoUserId);
  const candidates: any[] = [];
  for (let index = 0; index < scopedUsers.length; index += 1) {
    for (let next = index + 1; next < scopedUsers.length; next += 1) {
      const first = scopedUsers[index];
      const second = scopedUsers[next];
      if (first.role === 'SUPER_ADMIN' || second.role === 'SUPER_ADMIN' || first.role !== second.role) continue;
      const matchedFields = duplicateMatches(first, second);
      const strongMatch = matchedFields.includes('CPF') || matchedFields.includes('CNH') || matchedFields.includes('telefone') || matchedFields.includes('e-mail') || (matchedFields.includes('nome') && matchedFields.includes('endereço'));
      if (!strongMatch) continue;
      candidates.push({ id: `${first.id}:${second.id}`, first: duplicateCandidatePayload(first, matchedFields), second: duplicateCandidatePayload(second, matchedFields), recommendedTargetId: new Date(first.createdAt).getTime() <= new Date(second.createdAt).getTime() ? first.id : second.id });
    }
  }
  return res.json(candidates.slice(0, 100));
});

apiRouter.post('/users/merge', async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || !canManageTenantDirectory(req.user) || isTestOrDemoUser(req.user)) return res.status(403).json({ error: 'Somente administradores reais podem unificar usuários.' });
  const targetUserId = String(req.body?.targetUserId || '').trim();
  const sourceUserId = String(req.body?.sourceUserId || '').trim();
  if (!targetUserId || !sourceUserId || targetUserId === sourceUserId) return res.status(400).json({ error: 'Selecione dois usuários diferentes para a unificação.' });
  const target = db.users.find(item => item.id === targetUserId);
  const source = db.users.find(item => item.id === sourceUserId);
  if (!target || !source) return res.status(404).json({ error: 'Usuário da unificação não encontrado.' });
  if (!target.tenantId || target.tenantId !== source.tenantId || (req.user.role !== 'SUPER_ADMIN' && target.tenantId !== req.user.tenantId)) return res.status(403).json({ error: 'A unificação só pode ocorrer dentro da mesma empresa.' });
  if (target.role === 'SUPER_ADMIN' || source.role === 'SUPER_ADMIN' || target.role !== source.role) return res.status(409).json({ error: 'Contas Super Admin ou perfis com permissões diferentes não podem ser unificados automaticamente.' });
  if (target.status === 'BLOQUEADO' || source.status === 'BLOQUEADO' || source.mergedIntoUserId) return res.status(409).json({ error: 'A conta de origem já está bloqueada ou consolidada.' });
  const matchedFields = duplicateMatches(target, source);
  const targetProfile = duplicateUserProfile(target);
  const sourceProfile = duplicateUserProfile(source);
  const hasConflict = (field: 'email' | 'phone' | 'cpf' | 'cnh') => Boolean(targetProfile[field] && sourceProfile[field] && targetProfile[field] !== sourceProfile[field]);
  if (!matchedFields.length || (hasConflict('email') || hasConflict('phone') || hasConflict('cpf') || hasConflict('cnh'))) return res.status(409).json({ error: 'Os dados apresentam conflito. Revise os cadastros manualmente antes de unificar.' });
  if (target.driverId && source.driverId && target.driverId !== source.driverId) return res.status(409).json({ error: 'As contas possuem perfis de motorista diferentes. Unifique o cadastro de motorista antes.' });
  const now = new Date().toISOString();
  if (!target.email && source.email) target.email = source.email;
  if (!target.phone && source.phone) target.phone = source.phone;
  if (!target.name && source.name) target.name = source.name;
  if (!target.driverId && source.driverId) {
    target.driverId = source.driverId;
    const sourceDriver = db.drivers.find(item => item.id === source.driverId || item.userId === source.id);
    if (sourceDriver) sourceDriver.userId = target.id;
    source.driverId = undefined;
  }
  for (const notification of db.notifications) if (notification.userId === source.id) notification.userId = target.id;
  for (const delivery of db.notificationDeliveries) if (delivery.userId === source.id) delivery.userId = target.id;
  for (const subscription of db.pushSubscriptions) if (subscription.userId === source.id) subscription.userId = target.id;
  for (const response of db.formResponses) if (response.filledByUserId === source.id) response.filledByUserId = target.id;
  for (const interest of db.freightInterests) if (interest.userId === source.id) interest.userId = target.id;
  source.status = 'BLOQUEADO';
  source.readOnly = true;
  source.mergedIntoUserId = target.id;
  source.mergedAt = now;
  source.activeSessionId = undefined;
  source.activeSessionExpiresAt = undefined;
  target.updatedAt = now;
  db.addAuditLog({ ip: requestIp(req), tenantId: target.tenantId, userId: req.user.id, userName: req.user.name, userRole: req.user.role, action: 'UNIFICAR_USUARIOS', entity: 'User', entityId: target.id, details: `Usuário ${source.id} consolidado em ${target.id}. Campos coincidentes: ${matchedFields.join(', ')}. O cadastro de origem foi preservado como bloqueado para auditoria.` });
  await db.persistNow();
  return res.json({ success: true, user: sanitizeUser(target), mergedUser: sanitizeUser(source), matchedFields });
});

apiRouter.post('/users', async (req: AuthenticatedRequest, res: Response) => {
  if (!canManageTenantDirectory(req.user) || isTestOrDemoUser(req.user)) return res.status(403).json({ error: 'Apenas administradores reais podem cadastrar usuários.' });
  const {
    name,
    email,
    phone,
    role,
    tenantId,
    password,
    // Driver fields
    createAsDriver,
    cpf,
    rg,
    birthDate,
    zipCode,
    address,
    city,
    state,
    cnh,
    cnhCategory,
    cnhExpiresAt,
    rntrc,
    notes,
    // Bank info
    bankName,
    bankAgency,
    bankAccount,
    pixKeyType,
    pixKey,
    // Vehicle fields
    vehicleType,
    vehicleBrand,
    vehicleModel,
    vehicleYear,
    vehiclePlate,
    vehicleRenavam,
    capacityKg,
    bodyType
  } = req.body;

  const requestedRole = createAsDriver ? 'MOTORISTA' : (role || 'USUARIO');
  if (!canAssignUserRole(req.user, requestedRole)) return res.status(403).json({ error: 'Você não pode atribuir este nível de acesso.' });
  const targetTenantId = req.user?.role === 'SUPER_ADMIN' ? (requestedRole === 'SUPER_ADMIN' ? null : tenantId) : req.user?.tenantId;
  if (requestedRole !== 'SUPER_ADMIN' && (!targetTenantId || !db.tenants.some(tenant => tenant.id === targetTenantId))) return res.status(400).json({ error: 'Empresa válida é obrigatória para este perfil.' });

  const normalizedName = String(name || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 160);
  const normalizedEmail = String(email || '').trim().toLowerCase().slice(0, 254);
  const normalizedPhone = String(phone || '').trim().slice(0, 30);
  if (normalizedName.length < 2 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
    return res.status(400).json({ error: 'Nome e e-mail são obrigatórios' });
  }
  if (password !== undefined && String(password).trim() && String(password).trim().length < MIN_PASSWORD_LENGTH) return res.status(400).json({ error: `A senha deve ter pelo menos ${MIN_PASSWORD_LENGTH} caracteres.` });

  // Check if email already registered
  const emailExists = db.users.some(u => u.email.trim().toLowerCase() === normalizedEmail);
  if (emailExists) {
    return res.status(400).json({ error: 'Este e-mail já está sendo utilizado por outra conta.' });
  }
  if (normalizedPhone && db.users.some(u => u.phone && normalizePhoneForLookup(u.phone) === normalizePhoneForLookup(normalizedPhone))) {
    return res.status(409).json({ error: 'Este telefone já está associado a outra conta.' });
  }

  const hashedPassword = password && password.trim() ? await bcrypt.hash(password.trim(), 10) : undefined;
  const now = new Date().toISOString();

  const newUserId = `user-${randomUUID()}`;
  const newDriverId = `driver-${randomUUID()}`;
  const isDriver = requestedRole === 'MOTORISTA';
  const normalizedCpf = String(cpf || '').replace(/\D/g, '');
  const normalizedCnh = String(cnh || '').replace(/\s/g, '').toUpperCase();
  if (isDriver && (normalizedPhone.length < 8 || !isValidCpf(normalizedCpf) || !normalizedCnh || !['B', 'C', 'D', 'E'].includes(String(cnhCategory || '').toUpperCase()) || !/^\d{4}-\d{2}-\d{2}$/.test(String(cnhExpiresAt || '')))) {
    return res.status(400).json({ error: 'Para cadastrar motorista, informe telefone, CPF, CNH, categoria e validade da CNH.' });
  }
  if (isDriver && db.drivers.some(driver => driver.cpf && driver.cpf.replace(/\D/g, '') === normalizedCpf)) return res.status(409).json({ error: 'Este CPF já está associado a outro motorista.' });

  const newUser: User = {
    id: newUserId,
    tenantId: targetTenantId || null,
    name: normalizedName,
    email: normalizedEmail,
    phone: normalizedPhone,
    role: requestedRole,
    status: 'ATIVO',
    accountType: 'REAL',
    readOnly: false,
    password: hashedPassword,
    driverId: isDriver ? newDriverId : undefined,
    createdAt: now
  };

  if (isDriver && (vehiclePlate || vehicleModel || vehicleBrand || vehicleRenavam)) {
    const normalizedPlate = String(vehiclePlate || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    const vehicleYearNumber = Number(vehicleYear);
    if (!/^[A-Z]{3}\d[A-Z0-9]\d{2}$/.test(normalizedPlate) || !vehicleModel || !vehicleBrand || !Number.isInteger(vehicleYearNumber) || vehicleYearNumber < 1950 || vehicleYearNumber > new Date().getFullYear() + 1) {
      return res.status(400).json({ error: 'Os dados do veículo são inválidos. Informe marca, modelo, ano e placa válida.' });
    }
  }

  db.users.push(newUser);

  if (isDriver) {
    const newDriver: Driver = {
      id: newDriverId,
      userId: newUserId,
      tenantId: targetTenantId || null,
      name: normalizedName,
      cpf: normalizedCpf,
      rg: rg || '',
      birthDate: birthDate || '',
      phone: normalizedPhone,
      email: normalizedEmail,
      zipCode: zipCode || '',
      address: address || '',
      city: city || '',
      state: state || '',
      cnh: cnh || '',
      cnhCategory: cnhCategory || '',
      cnhExpiresAt: cnhExpiresAt || '',
      status: 'DISPONIVEL',
      rating: 5.0,
      completedTrips: 0,
      rntrc: rntrc || '',
      notes: notes || '',
      bankName: bankName || '',
      bankAgency: bankAgency || '',
      bankAccount: bankAccount || '',
      pixKeyType: pixKeyType || '',
      pixKey: pixKey || '',
      createdAt: now
    };

    db.drivers.push(newDriver);

    // If vehicle plate or model was provided, create a vehicle too
    if (vehiclePlate || vehicleModel || vehicleBrand || vehicleRenavam) {
      const normalizedPlate = String(vehiclePlate || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
      const vehicleYearNumber = Number(vehicleYear);
      if (!/^[A-Z]{3}\d[A-Z0-9]\d{2}$/.test(normalizedPlate) || !vehicleModel || !vehicleBrand || !Number.isInteger(vehicleYearNumber) || vehicleYearNumber < 1950 || vehicleYearNumber > new Date().getFullYear() + 1) {
        return res.status(400).json({ error: 'Os dados do veículo são inválidos. Informe marca, modelo, ano e placa válida.' });
      }
      const newVehicleId = `vehicle-${randomUUID()}`;
      const newVehicle: Vehicle = {
        id: newVehicleId,
        driverId: newDriverId,
        tenantId: targetTenantId || db.tenants[0].id,
        type: vehicleType || 'TRUCK',
        brand: vehicleBrand || 'Mercedes-Benz',
        model: vehicleModel || 'Atego',
        year: vehicleYearNumber,
        plate: normalizedPlate,
        renavam: String(vehicleRenavam || '').replace(/\D/g, '').slice(0, 11),
        capacityKg: Number(capacityKg),
        bodyType: bodyType || 'BAU',
        status: 'ATIVO',
        createdAt: now
      };
      db.vehicles.push(newVehicle);
    }
  }

  db.addAuditLog({ ip: requestIp(req),
    tenantId: targetTenantId || undefined,
    userId: req.user!.id,
    userName: req.user!.name,
    userRole: req.user!.role,
    action: 'CRIACAO_USUARIO',
    entity: 'User',
    entityId: newUser.id,
    details: isDriver
      ? `Criado usuário ${newUser.name} com perfil Motorista e registro completo de documentos, dados bancários e veículo`
      : `Criado usuário ${newUser.name} com perfil ${newUser.role}`
  });

  const tenantUsers = targetTenantId ? db.users.filter(user => user.tenantId === targetTenantId && ['EMPRESA_SUPER_ADMIN', 'ADMIN', 'SUPERVISOR'].includes(user.role)) : [];
  void dispatchConfiguredNotification('USUARIO_CADASTRADO', [newUser, ...tenantUsers], {
    nome: newUser.name,
    empresa: targetTenantId ? (db.tenants.find(tenant => tenant.id === targetTenantId)?.name || '') : 'Atendo One',
    email: newUser.email,
    telefone: newUser.phone,
    tenantId: targetTenantId || undefined,
    link: process.env.APP_URL || ''
  });
  await db.persistNow();
  res.status(201).json(sanitizeUser(newUser));
});

apiRouter.put('/users/:id', async (req: AuthenticatedRequest, res: Response) => {
  const user = db.users.find(u => u.id === req.params.id);
  if (!user) {
    return res.status(404).json({ error: 'Usuário não encontrado' });
  }

  // Security check: only Super Admin or Admin of same tenant, or user editing their own profile
  const isSuperAdmin = req.user?.role === 'SUPER_ADMIN';
  const isSelf = req.user?.id === user.id;
  const isSameTenantAdmin = Boolean(req.user && TENANT_ADMIN_ROLES.includes(req.user.role) && sameTenantId(req.user.tenantId, user.tenantId));
  const canManageUserFields = Boolean(isSuperAdmin || (isSameTenantAdmin && !isSelf));

  if (!isSuperAdmin && !isSelf && !isSameTenantAdmin) {
    return res.status(403).json({ error: 'Você não tem permissão para editar este usuário' });
  }

  const { name, email, phone, role, status, password, tenantId } = req.body || {};
  const previousUserStatus = user.status;
  if (isSelf && (role !== undefined || status !== undefined)) {
    return res.status(403).json({ error: 'Não é permitido alterar o próprio papel ou status de acesso.' });
  }
  const normalizedName = name === undefined ? user.name : String(name).trim().slice(0, 160);
  const normalizedEmail = email === undefined ? user.email : String(email).trim().toLowerCase().slice(0, 254);
  const normalizedPhone = phone === undefined ? user.phone : String(phone).trim().slice(0, 30);
  if (normalizedName.length < 2 || !normalizedEmail.includes('@')) return res.status(400).json({ error: 'Nome e e-mail válidos são obrigatórios.' });
  if (db.users.some(item => item.id !== user.id && item.email.trim().toLowerCase() === normalizedEmail)) return res.status(409).json({ error: 'Este e-mail já está sendo utilizado por outra conta.' });
  if (normalizedPhone && db.users.some(item => item.id !== user.id && item.phone && normalizePhoneForLookup(item.phone) === normalizePhoneForLookup(normalizedPhone))) return res.status(409).json({ error: 'Este telefone já está associado a outra conta.' });
  if ((role !== undefined || status !== undefined) && !canManageUserFields) return res.status(403).json({ error: 'Somente administradores podem alterar papel ou status.' });
  if (role !== undefined && !canAssignUserRole(req.user, role)) return res.status(403).json({ error: 'Você não pode atribuir este nível de acesso.' });
  // Hierarquia: quem não é SUPER_ADMIN não altera senha/papel/status de dono
  // ou de nível >= ao dele, nem promove alguém a nível >= ao dele. Senha de
  // terceiro só o dono da empresa (EMPRESA_SUPER_ADMIN) ou SUPER_ADMIN.
  if (!isSelf && !isSuperAdmin) {
    const actorRank = roleRank(req.user?.role);
    const targetRank = roleRank(user.role);
    // Editar qualquer campo (inclusive e-mail/telefone, que são canais de
    // recuperação/OTP) de dono ou nível >= ao seu é proibido.
    if (targetRank >= actorRank) {
      return res.status(403).json({ error: 'Você não pode alterar senha, papel, status ou dados do dono da empresa ou de usuário de nível igual ou superior ao seu.' });
    }
    if (role !== undefined && roleRank(role) >= actorRank) {
      return res.status(403).json({ error: 'Você não pode promover usuário a nível igual ou superior ao seu.' });
    }
    if (password !== undefined && String(password).trim() !== '' && req.user?.role !== 'EMPRESA_SUPER_ADMIN') {
      return res.status(403).json({ error: 'Somente o dono da empresa ou o Super Admin pode redefinir a senha de outro usuário.' });
    }
  }
  let nextTenantId: string | null | undefined;
  if (role !== undefined && role !== 'SUPER_ADMIN') {
    nextTenantId = req.user?.role === 'SUPER_ADMIN' ? String(tenantId || user.tenantId || '') : String(user.tenantId || req.user?.tenantId || '');
    if (!nextTenantId || !db.tenants.some(tenant => tenant.id === nextTenantId)) return res.status(400).json({ error: 'Empresa válida é obrigatória para este perfil.' });
  } else if (role === 'SUPER_ADMIN') {
    nextTenantId = null;
  }
  if (status !== undefined && !['ATIVO', 'PENDENTE', 'BLOQUEADO'].includes(status)) return res.status(400).json({ error: 'Status de usuário inválido.' });
  if (password !== undefined && String(password).trim() && String(password).trim().length < MIN_PASSWORD_LENGTH) return res.status(400).json({ error: `A senha deve ter pelo menos ${MIN_PASSWORD_LENGTH} caracteres.` });

  const passwordChanged = Boolean(password && String(password).trim());
  const nextPasswordHash = passwordChanged ? await bcrypt.hash(String(password).trim(), 12) : undefined;
  user.name = normalizedName;
  user.email = normalizedEmail;
  user.phone = normalizedPhone;
  if (role !== undefined && nextTenantId !== undefined) user.tenantId = nextTenantId;
  if (nextPasswordHash) user.password = nextPasswordHash;

  if (canManageUserFields && role !== undefined) user.role = role;
  if (canManageUserFields && status !== undefined) user.status = status;
  if (passwordChanged || user.status === 'BLOQUEADO') {
    revokeUserSessions(user);
    if (isSelf && user.status !== 'BLOQUEADO') {
      const issued = issueUserSession(user);
      setSessionCookies(res, issued.token, issued.refreshToken);
    }
  }

  user.updatedAt = new Date().toISOString();

  // If this user is also a driver, sync their name, email, and phone
  if (user.driverId) {
    const driver = db.drivers.find(d => d.id === user.driverId || d.userId === user.id);
    if (driver) {
      driver.name = normalizedName;
      driver.email = normalizedEmail;
      driver.phone = normalizedPhone;
    }
  }

  db.addAuditLog({ ip: requestIp(req),
    tenantId: user.tenantId || undefined,
    userId: req.user?.id || 'system',
    userName: req.user?.name || 'Sistema',
    userRole: req.user?.role || 'ADMIN',
    action: 'ATUALIZAR_USUARIO',
    entity: 'User',
    entityId: user.id,
    details: `Usuário ${user.name} atualizado com sucesso`
  });

  if (status && status !== previousUserStatus) {
    const tenantAdmins = user.tenantId ? db.users.filter(item => item.tenantId === user.tenantId && ['EMPRESA_SUPER_ADMIN', 'ADMIN'].includes(item.role)) : [];
    void dispatchConfiguredNotification('USUARIO_STATUS_ATUALIZADO', [user, ...tenantAdmins], {
      nome: user.name,
      empresa: user.tenantId ? (db.tenants.find(tenant => tenant.id === user.tenantId)?.name || '') : 'Atendo One',
      status: user.status,
      email: user.email,
      telefone: user.phone,
      tenantId: user.tenantId || undefined,
      link: process.env.APP_URL || ''
    });
  }
  await db.persistNow();
  res.json(sanitizeUser(user));
});

apiRouter.delete('/users/:id', async (req: AuthenticatedRequest, res: Response) => {
  if (!canManageTenantDirectory(req.user) || isTestOrDemoUser(req.user)) return res.status(403).json({ error: 'Somente administradores reais podem desativar usuários.' });
  const targetUser = db.users.find(u => u.id === req.params.id);
  if (!targetUser) return res.status(404).json({ error: 'Usuário não encontrado' });
  if (req.user?.id === targetUser.id) return res.status(400).json({ error: 'Não é possível desativar seu próprio usuário logado' });
  const isSuperAdmin = req.user?.role === 'SUPER_ADMIN';
  const isSameTenantAdmin = (req.user?.role === 'ADMIN' || req.user?.role === 'EMPRESA_SUPER_ADMIN') && sameTenantId(req.user?.tenantId, targetUser.tenantId);
  if (!isSuperAdmin && !isSameTenantAdmin) return res.status(403).json({ error: 'Você não tem permissão para desativar este usuário' });
  if (!isSuperAdmin && roleRank(targetUser.role) >= roleRank(req.user?.role)) {
    return res.status(403).json({ error: 'Você não pode bloquear o dono da empresa ou usuário de nível igual ou superior ao seu.' });
  }
  targetUser.status = 'BLOQUEADO';
  targetUser.readOnly = true;
  revokeUserSessions(targetUser);
  targetUser.updatedAt = new Date().toISOString();
  db.addAuditLog({ ip: requestIp(req),
    tenantId: targetUser.tenantId || undefined,
    userId: req.user?.id || 'system',
    userName: req.user?.name || 'Sistema',
    userRole: req.user?.role || 'ADMIN',
    action: 'BLOQUEAR_USUARIO',
    entity: 'User',
    entityId: targetUser.id,
    details: `Usuário ${targetUser.name} (${targetUser.email}) bloqueado sem apagar cadastro ou auditoria.`
  });
  await db.persistNow();
  res.json({ success: true, message: 'Usuário bloqueado; cadastro e histórico preservados.' });
});

// Update own profile
apiRouter.put('/auth/profile', async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user) {
    return res.status(401).json({ error: 'Não autenticado' });
  }

  const user = db.users.find(u => u.id === req.user?.id);
  if (!user) {
    return res.status(404).json({ error: 'Usuário não encontrado' });
  }

  const { name, email, phone, password, uiTheme } = req.body || {};
  if (uiTheme !== undefined && !['central', 'estrada'].includes(uiTheme)) return res.status(400).json({ error: 'Tema inválido. Escolha Central de Controle ou Estrada Noturna.' });
  const normalizedName = name === undefined ? user.name : String(name).replace(/[\r\n]+/g, ' ').trim().slice(0, 160);
  const normalizedEmail = email === undefined ? user.email : String(email).trim().toLowerCase().slice(0, 254);
  const normalizedPhone = phone === undefined ? user.phone : String(phone).trim().slice(0, 30);
  if (normalizedName.length < 2 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) return res.status(400).json({ error: 'Nome e e-mail válidos são obrigatórios.' });
  if (db.users.some(item => item.id !== user.id && item.email.trim().toLowerCase() === normalizedEmail)) return res.status(409).json({ error: 'Este e-mail já está sendo utilizado por outra conta.' });
  if (normalizedPhone && db.users.some(item => item.id !== user.id && item.phone && normalizePhoneForLookup(item.phone) === normalizePhoneForLookup(normalizedPhone))) return res.status(409).json({ error: 'Este telefone já está associado a outra conta.' });
  if (password !== undefined && String(password).trim() && String(password).trim().length < MIN_PASSWORD_LENGTH) return res.status(400).json({ error: `A senha deve ter pelo menos ${MIN_PASSWORD_LENGTH} caracteres.` });
  const profilePasswordChanged = Boolean(password && password.trim());
  const profilePasswordHash = profilePasswordChanged ? await bcrypt.hash(password.trim(), 12) : undefined;
  user.name = normalizedName;
  if (uiTheme !== undefined) (user as any).uiTheme = uiTheme;
  user.email = normalizedEmail;
  user.phone = normalizedPhone;
  if (profilePasswordHash) {
    user.password = profilePasswordHash;
    // Troca de senha revoga sessões/refresh antigos; a sessão atual é reemitida.
    revokeUserSessions(user);
    const issued = issueUserSession(user);
    setSessionCookies(res, issued.token, issued.refreshToken);
  }

  user.updatedAt = new Date().toISOString();

  db.addAuditLog({ ip: requestIp(req),
    tenantId: user.tenantId || undefined,
    userId: user.id,
    userName: user.name,
    userRole: user.role,
    action: 'UPDATE_PROFILE',
    entity: 'User',
    entityId: user.id,
    details: `Usuário atualizou o próprio perfil ${password && password.trim() ? '(incluindo alteração de senha)' : ''}`
  });

  // If driver, sync driver info
  let updatedDriver: Driver | undefined;
  if (user.driverId) {
    const driver = db.drivers.find(d => d.id === user.driverId || d.userId === user.id);
    if (driver) {
      driver.name = normalizedName;
      driver.email = normalizedEmail;
      driver.phone = normalizedPhone;
      if (req.body.address) driver.address = req.body.address;
      if (req.body.city) driver.city = req.body.city;
      if (req.body.state) driver.state = req.body.state;
      if (req.body.zipCode) driver.zipCode = req.body.zipCode;
      updatedDriver = driver;
    }
  }

  db.addAuditLog({ ip: requestIp(req),
    tenantId: user.tenantId || undefined,
    userId: user.id,
    userName: user.name,
    userRole: user.role,
    action: 'ATUALIZAR_PERFIL',
    entity: 'User',
    entityId: user.id,
    details: `Perfil de usuário atualizado pelo próprio titular`
  });

  await db.persistNow();
  res.json({
    success: true,
    user: sanitizeUser(user),
    driver: updatedDriver
  });
});

/* =========================================================================
   4. DRIVERS & VEHICLES MANAGEMENT
   ========================================================================= */

apiRouter.get('/tenant/freight-alert-config', (req: AuthenticatedRequest, res: Response) => {
  const tenantId = req.user?.role === 'SUPER_ADMIN' ? String(req.query.tenantId || '').trim() : String(req.user?.tenantId || '').trim();
  if (!tenantId || !db.tenants.some(tenant => tenant.id === tenantId)) return res.status(400).json({ error: 'Empresa não identificada.' });
  if (req.user?.role !== 'SUPER_ADMIN' && req.user?.tenantId !== tenantId) return res.status(403).json({ error: 'Acesso não autorizado a esta empresa.' });
  return res.json(freightAlertConfigFor(db.tenants.find(tenant => tenant.id === tenantId)));
});

apiRouter.put('/tenant/freight-alert-config', async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || !canManageTenantDirectory(req.user) || isTestOrDemoUser(req.user)) return res.status(403).json({ error: 'Somente administradores reais podem configurar alertas geográficos.' });
  const tenantId = req.user.role === 'SUPER_ADMIN' ? String(req.body?.tenantId || '').trim() : String(req.user.tenantId || '').trim();
  const tenant = db.tenants.find(item => item.id === tenantId);
  if (!tenant) return res.status(400).json({ error: 'Empresa de configuração não identificada.' });
  if (req.user.role !== 'SUPER_ADMIN' && req.user.tenantId !== tenant.id) return res.status(403).json({ error: 'Acesso não autorizado a esta empresa.' });
  let config: FreightAlertConfig;
  try {
    config = normalizeFreightAlertConfig(req.body, freightAlertConfigFor(tenant));
  } catch (error: any) {
    return res.status(400).json({ error: error?.message || 'Configuração geográfica inválida.' });
  }
  tenant.freightAlertConfig = config;
  tenant.updatedAt = new Date().toISOString();
  db.addAuditLog({ ip: requestIp(req), tenantId: tenant.id, userId: req.user.id, userName: req.user.name, userRole: req.user.role, action: 'CONFIGURAR_ALERTAS_GEOGRAFICOS', entity: 'Tenant', entityId: tenant.id, details: `Alertas geográficos ${config.geographicFilterEnabled ? 'ativados' : 'desativados'} com raio de ${config.radiusKm} km, fallback ${config.fallbackRegion}.` });
  await db.persistNow();
  return res.json(config);
});

apiRouter.get('/drivers/me/proximity-settings', (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || req.user.role !== 'MOTORISTA') return res.status(403).json({ error: 'Somente o próprio motorista pode consultar esta preferência.' });
  const driver = db.drivers.find(item => item.id === req.user?.driverId || item.userId === req.user?.id);
  if (!driver || !req.user.tenantId) return res.status(404).json({ error: 'Perfil de motorista ou empresa não encontrado.' });
  return res.json({ enabled: driver.proximityAlertsEnabled === true, location: driver.currentLocation ? { recordedAt: driver.currentLocation.recordedAt, accuracyMeters: driver.currentLocation.accuracyMeters } : null, config: freightAlertConfigFor(db.tenants.find(tenant => tenant.id === req.user!.tenantId)) });
});

apiRouter.put('/drivers/me/proximity-settings', async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || req.user.role !== 'MOTORISTA' || isTestOrDemoUser(req.user)) return res.status(403).json({ error: 'Somente motoristas reais podem alterar a preferência de proximidade.' });
  const driver = db.drivers.find(item => item.id === req.user?.driverId || item.userId === req.user?.id);
  if (!driver || !req.user.tenantId) return res.status(404).json({ error: 'Perfil de motorista ou empresa não encontrado.' });
  const enabled = Boolean(req.body?.enabled);
  driver.proximityAlertsEnabled = enabled;
  if (!enabled) driver.currentLocation = undefined;
  driver.updatedAt = new Date().toISOString();
  await db.persistNow();
  return res.json({ enabled, config: freightAlertConfigFor(db.tenants.find(tenant => tenant.id === req.user!.tenantId)) });
});

const DRIVER_LOCATION_MIN_INTERVAL_MS = 5000;
apiRouter.post('/drivers/me/location', async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || req.user.role !== 'MOTORISTA' || isTestOrDemoUser(req.user)) return res.status(403).json({ error: 'Somente motoristas reais podem compartilhar localização.' });
  const driver = db.drivers.find(item => item.id === req.user?.driverId || item.userId === req.user?.id);
  if (!driver || !req.user.tenantId) return res.status(404).json({ error: 'Perfil de motorista ou empresa não encontrado.' });
  if (driver.proximityAlertsEnabled !== true) return res.status(403).json({ error: 'Ative o compartilhamento de localização para receber alertas por proximidade.' });
  const lat = Number(req.body?.lat);
  const lng = Number(req.body?.lng);
  const accuracyMeters = Number(req.body?.accuracyMeters);
  const recordedAt = typeof req.body?.recordedAt === 'string' ? new Date(req.body.recordedAt) : new Date();
  if (!validGeoCoordinate(lat, lng) || !Number.isFinite(accuracyMeters) || accuracyMeters < 0 || accuracyMeters > 50000 || Number.isNaN(recordedAt.getTime())) return res.status(400).json({ error: 'Localização GPS inválida.' });
  if (recordedAt.getTime() > Date.now() + 5 * 60 * 1000 || recordedAt.getTime() < Date.now() - 24 * 60 * 60 * 1000) return res.status(400).json({ error: 'Data da localização fora do intervalo permitido.' });
  const previousRecordedAt = driver.currentLocation?.recordedAt ? new Date(driver.currentLocation.recordedAt).getTime() : 0;
  if (previousRecordedAt && Date.now() - previousRecordedAt < DRIVER_LOCATION_MIN_INTERVAL_MS && recordedAt.getTime() <= previousRecordedAt + DRIVER_LOCATION_MIN_INTERVAL_MS) return res.status(429).json({ error: 'Envio de localização muito frequente.' });
  driver.currentLocation = { lat, lng, accuracyMeters, recordedAt: recordedAt.toISOString() };
  driver.updatedAt = new Date().toISOString();
  await db.persistNow();
  return res.json({ success: true, recordedAt: driver.currentLocation.recordedAt, accuracyMeters: driver.currentLocation.accuracyMeters });
});

// Register a global driver from any real authenticated company user.
// The identity is global; only the company relationship is tenant-scoped.
apiRouter.post('/drivers/register', async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || !canManageTenantDirectory(req.user) || isTestOrDemoUser(req.user) || (req.user.role !== 'SUPER_ADMIN' && !req.user.tenantId)) return res.status(403).json({ error: 'Somente administradores reais podem cadastrar motorista.' });
  const targetTenantId = req.user.role === 'SUPER_ADMIN' ? String(req.body?.tenantId || '') : String(req.user.tenantId || '');
  if (!targetTenantId || !db.tenants.some(tenant => tenant.id === targetTenantId)) return res.status(400).json({ error: 'Empresa de vínculo não identificada.' });
  const name = String(req.body?.name || '').trim();
  const email = String(req.body?.email || '').trim().toLowerCase();
  const phone = String(req.body?.phone || '').trim();
  const cpf = String(req.body?.cpf || '').trim();
  const cnh = String(req.body?.cnh || '').trim();
  if (name.length < 5 || !email || normalizePhoneForLookup(phone).length < 10 || !isValidCpf(cpf) || !cnh) return res.status(400).json({ error: 'Preencha nome, e-mail, telefone, CPF válido e CNH.' });
  const cleanPhone = normalizePhoneForLookup(phone);
  const cleanEmail = email.toLowerCase();
  const cleanCpf = normalizePublicIdentity(cpf);
  const cleanCnh = normalizePublicIdentity(cnh);
  const duplicateUser = db.users.find(user => user.email?.trim().toLowerCase() === cleanEmail || normalizePhoneForLookup(user.phone) === cleanPhone);
  const duplicateDriver = db.drivers.find(driver => normalizePublicIdentity(driver.cpf) === cleanCpf || normalizePublicIdentity(driver.cnh) === cleanCnh);
  const plate = String(req.body?.vehiclePlate || '').trim().toUpperCase();
  const duplicatePlate = plate && db.vehicles.some(vehicle => normalizePublicPlate(vehicle.plate) === normalizePublicPlate(plate));
  if (duplicateUser) return res.status(409).json({ error: 'E-mail ou telefone já está associado a outro cadastro.' });
  if (duplicateDriver) return res.status(409).json({ error: 'CPF ou CNH já está associado a outro motorista.' });
  if (duplicatePlate) return res.status(409).json({ error: 'A placa já está associada a outro veículo.' });
  const now = new Date().toISOString();
  const userId = `user-driver-${randomUUID()}`;
  const driverId = `driver-${randomUUID()}`;
  const hasVehicle = Boolean(String(req.body?.vehiclePlate || '').trim() || String(req.body?.vehicleBrand || '').trim() || String(req.body?.vehicleModel || '').trim());
  const newUser: User = { id: userId, tenantId: null, name, email, phone, role: 'MOTORISTA', status: 'ATIVO', accountType: 'REAL', readOnly: false, driverId, lastLoginAt: null, createdAt: now };
  const newDriver: Driver = { id: driverId, userId, tenantId: null, name, cpf, rg: String(req.body?.rg || ''), birthDate: String(req.body?.birthDate || ''), phone, email, zipCode: String(req.body?.zipCode || ''), address: String(req.body?.address || ''), city: String(req.body?.city || ''), state: String(req.body?.state || '').toUpperCase(), cnh, cnhCategory: String(req.body?.cnhCategory || 'B') as Driver['cnhCategory'], cnhExpiresAt: String(req.body?.cnhExpiresAt || ''), status: 'DISPONIVEL', rating: 0, completedTrips: 0, vehiclesCount: hasVehicle ? 1 : 0, createdAt: now };
  const newVehicle: Vehicle | undefined = hasVehicle ? { id: `vehicle-${randomUUID()}`, driverId, tenantId: null, type: String(req.body?.vehicleType || 'TRUCK') as Vehicle['type'], brand: String(req.body?.vehicleBrand || ''), model: String(req.body?.vehicleModel || ''), year: Number(req.body?.vehicleYear || new Date().getFullYear()), plate, renavam: String(req.body?.vehicleRenavam || ''), capacityKg: Number(req.body?.capacityKg || 0), bodyType: String(req.body?.bodyType || 'BAU') as Vehicle['bodyType'], status: 'ATIVO', createdAt: now } : undefined;
  db.users.push(newUser);
  db.drivers.push(newDriver);
  if (newVehicle) db.vehicles.push(newVehicle);
  db.upsertDriverCompanyLink({ driverId, tenantId: targetTenantId, status: 'APROVADO', scope: 'EMPRESA', source: 'COMPANY_ADMIN_REGISTRATION', approvedAt: now, approvedByUserId: req.user.id });
  db.addAuditLog({ ip: requestIp(req), tenantId: targetTenantId, userId: req.user.id, userName: req.user.name, userRole: req.user.role, action: 'CADASTRO_MOTORISTA', entity: 'Driver', entityId: driverId, details: `Motorista global cadastrado e aprovado para a empresa ${targetTenantId}.` });
  void dispatchConfiguredNotification('MOTORISTA_CADASTRADO', [newUser, ...db.users.filter(user => user.tenantId === targetTenantId && ['EMPRESA_SUPER_ADMIN', 'ADMIN', 'SUPERVISOR'].includes(user.role))], { nome: name, empresa: db.tenants.find(tenant => tenant.id === targetTenantId)?.name || '', status: newUser.status, link: process.env.APP_URL || '' });
  await db.persistNow();
  return res.status(201).json({ user: sanitizeUser(newUser), driver: newDriver, vehicle: newVehicle || null });
});

apiRouter.get('/drivers', (req: AuthenticatedRequest, res: Response) => {
  // Lista da empresa: vínculo APROVADO vê cadastro completo; PENDENTE (ou
  // outro estado não aprovado) vai mascarado como no lookup global.
  const serializeForTenant = (driver: Driver, tenantId: string) => driverApprovedForTenant(driver.id, tenantId)
    ? sanitizeDriver(driver)
    : { ...sanitizeDriverLookupMasked(driver), tenantId: driver.tenantId, userId: driver.userId, rating: driver.rating, completedTrips: driver.completedTrips, vehiclesCount: driver.vehiclesCount, createdAt: driver.createdAt };
  const visibleForTenant = (driver: Driver, tenantId: string) => {
    const companyLink = db.getDriverCompanyLink(driver.id, tenantId);
    return companyLink
      ? companyLink.status === 'APROVADO' || companyLink.status === 'PENDENTE'
      : driverApprovedForTenant(driver.id, tenantId);
  };
  if (req.user?.role === 'SUPER_ADMIN') {
    const tenantId = String(req.query.tenantId || '').trim();
    if (!tenantId) return res.json(db.drivers.map(sanitizeDriver));
    return res.json(db.drivers.filter(driver => visibleForTenant(driver, tenantId)).map(driver => serializeForTenant(driver, tenantId)));
  }
  if (!req.user?.tenantId) return res.json([]);
  const tenantId = req.user.tenantId;
  // Scoped by independent company link; a driver may belong to many companies.
  const drivers = db.drivers.filter(driver => visibleForTenant(driver, tenantId));
  res.json(drivers.map(driver => serializeForTenant(driver, tenantId)));
});

apiRouter.get('/drivers/lookup', (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || !canManageTenantDirectory(req.user) || isTestOrDemoUser(req.user) || (req.user.role !== 'SUPER_ADMIN' && !req.user.tenantId)) return res.status(403).json({ error: 'Somente administradores reais podem consultar o cadastro global de motoristas.' });
  const phone = normalizePhoneForLookup(String(req.query.phone || ''));
  const cnh = normalizePublicIdentity(String(req.query.cnh || ''));
  if (!phone && !cnh) return res.status(400).json({ error: 'Informe telefone ou número de CNH.' });
  const driver = db.drivers.find(item => (phone && normalizePhoneForLookup(item.phone) === phone) || (cnh && normalizePublicIdentity(item.cnh) === cnh));
  if (!driver) return res.status(404).json({ error: 'Nenhum motorista encontrado com os dados informados.' });
  const tenantId = req.user.role === 'SUPER_ADMIN' ? String(req.query.tenantId || '') : req.user.tenantId!;
  const link = tenantId ? db.driverCompanyLinks.find(item => item.driverId === driver.id && item.tenantId === tenantId && item.scope === 'EMPRESA') : undefined;
  const fullAccess = req.user.role === 'SUPER_ADMIN' || link?.status === 'APROVADO';
  return res.json({ driver: fullAccess ? sanitizeDriverLookup(driver) : sanitizeDriverLookupMasked(driver), companyLink: link || null });
});

apiRouter.get('/drivers/directory', (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || !canManageTenantDirectory(req.user) || isTestOrDemoUser(req.user) || !req.user.tenantId) return res.status(403).json({ error: 'Somente administradores reais de uma empresa podem consultar o catálogo de motoristas.' });
  const search = String(req.query.search || '').trim().toLocaleLowerCase('pt-BR').slice(0, 100);
  const category = String(req.query.category || '').trim().toUpperCase();
  const items = db.drivers.filter(driver => {
    if (driver.directoryVisible !== true || driver.status === 'INATIVO') return false;
    if (category && driver.cnhCategory !== category) return false;
    if (!search) return true;
    return [driver.name, driver.city, driver.state].some(value => String(value || '').toLocaleLowerCase('pt-BR').includes(search));
  }).slice(0, 100).map(driver => ({
    id: driver.id,
    name: driver.name,
    city: driver.city,
    state: driver.state,
    cnhCategory: driver.cnhCategory,
    companyLinkStatus: db.getDriverCompanyLink(driver.id, req.user!.tenantId!)?.status || null
  }));
  return res.json(items);
});

apiRouter.post('/drivers/directory/:id/request', async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || !canManageTenantDirectory(req.user) || isTestOrDemoUser(req.user) || !req.user.tenantId) return res.status(403).json({ error: 'Somente administradores reais de uma empresa podem solicitar avaliação.' });
  const driver = db.drivers.find(item => item.id === req.params.id && item.directoryVisible === true);
  if (!driver) return res.status(404).json({ error: 'Motorista não encontrado no catálogo.' });
  const existing = db.getDriverCompanyLink(driver.id, req.user.tenantId);
  if (existing?.status === 'BLOQUEADO') return res.status(409).json({ error: 'Este motorista está bloqueado para sua empresa.' });
  if (existing?.status === 'APROVADO' || existing?.status === 'PENDENTE') return res.json({ success: true, companyLink: existing });
  const link = db.upsertDriverCompanyLink({ driverId: driver.id, tenantId: req.user.tenantId, status: 'PENDENTE', scope: 'EMPRESA', source: 'CONVITE' });
  db.addAuditLog({ ip: requestIp(req), tenantId: req.user.tenantId, userId: req.user.id, userName: req.user.name, userRole: req.user.role, action: 'SOLICITAR_AVALIACAO_MOTORISTA', entity: 'DriverCompanyLink', entityId: link.id, details: `Solicitada avaliação do motorista ${driver.id} para esta empresa.` });
  await db.persistNow();
  return res.status(201).json({ success: true, companyLink: link });
});

apiRouter.post('/drivers/:id/company-link', async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || !canManageTenantDirectory(req.user) || isTestOrDemoUser(req.user) || (req.user.role !== 'SUPER_ADMIN' && !req.user.tenantId)) return res.status(403).json({ error: 'Somente administradores reais podem criar vínculos de motorista.' });
  const driver = db.drivers.find(item => item.id === req.params.id);
  if (!driver) return res.status(404).json({ error: 'Motorista não encontrado.' });
  const tenantId = req.user.role === 'SUPER_ADMIN' ? String(req.body?.tenantId || '') : req.user.tenantId!;
  if (!tenantId || !db.tenants.some(item => item.id === tenantId)) return res.status(400).json({ error: 'Empresa de vínculo inválida.' });
  const existing = db.driverCompanyLinks.find(item => item.driverId === driver.id && item.tenantId === tenantId && item.scope === 'EMPRESA');
  const link = existing?.status === 'REMOVIDO'
    ? db.upsertDriverCompanyLink({ driverId: driver.id, tenantId, status: 'PENDENTE', scope: 'EMPRESA', source: existing.source, approvedAt: undefined, approvedByUserId: undefined, rejectedAt: undefined, rejectionReason: undefined })
    : existing || db.upsertDriverCompanyLink({ driverId: driver.id, tenantId, status: 'PENDENTE', scope: 'EMPRESA', source: 'COMPANY_ADMIN_REGISTRATION' });
  await db.persistNow();
  const fullAccess = req.user.role === 'SUPER_ADMIN' || link.status === 'APROVADO';
  return res.status(existing && existing.status !== 'REMOVIDO' ? 200 : 201).json({ driver: fullAccess ? sanitizeDriverLookup(driver) : sanitizeDriverLookupMasked(driver), companyLink: link });
});

apiRouter.get('/drivers/:id/company-profile', (req: AuthenticatedRequest, res: Response) => {
  if (!req.user?.tenantId && req.user?.role !== 'SUPER_ADMIN') return res.status(403).json({ error: 'Empresa não identificada.' });
  const tenantId = req.user.role === 'SUPER_ADMIN' ? String(req.query.tenantId || '') : req.user.tenantId!;
  if (req.user.role !== 'SUPER_ADMIN' && !driverApprovedForTenant(req.params.id, tenantId)) return res.status(403).json({ error: 'Perfil completo somente com vínculo aprovado com esta empresa.' });
  const profile = db.driverCompanyProfiles.find(item => item.driverId === req.params.id && item.tenantId === tenantId);
  return res.json(profile || { driverId: req.params.id, tenantId, notes: '', files: [] });
});

apiRouter.put('/drivers/:id/company-profile', async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || !canManageTenantDirectory(req.user) || isTestOrDemoUser(req.user) || (!req.user.tenantId && req.user.role !== 'SUPER_ADMIN')) return res.status(403).json({ error: 'Somente administradores reais podem editar o perfil empresarial do motorista.' });
  const driver = db.drivers.find(item => item.id === req.params.id);
  if (!driver) return res.status(404).json({ error: 'Motorista não encontrado.' });
  const tenantId = req.user.role === 'SUPER_ADMIN' ? String(req.body?.tenantId || '') : req.user.tenantId!;
  if (!tenantId || (req.user.role !== 'SUPER_ADMIN' && !driverApprovedForTenant(driver.id, tenantId))) return res.status(403).json({ error: 'Perfil completo somente com vínculo aprovado com esta empresa.' });
  const existingProfile = db.driverCompanyProfiles.find(item => item.driverId === driver.id && item.tenantId === tenantId);
  // Validar uploads novos antes de mutar qualquer coisa. Arquivos já salvos
  // (mesmo id+conteúdo) são mantidos como estão para não quebrar documentos
  // legítimos antigos ao editar notas.
  let nextFiles: any[] | undefined;
  if (Array.isArray(req.body?.files)) {
    if (req.body.files.length > 20) return res.status(400).json({ error: 'Limite de 20 arquivos por motorista.' });
    nextFiles = [];
    for (const file of req.body.files) {
      const alreadyStored = existingProfile?.files?.find((item: any) => item.id && file?.id === item.id && file?.dataUrl === item.dataUrl);
      if (alreadyStored) { nextFiles.push(alreadyStored); continue; }
      const validated = validateUploadedFile(file);
      if (!validated) return res.status(400).json({ error: 'Arquivo não permitido. Envie PDF, imagem (JPG, PNG, WEBP, GIF), DOC/DOCX, XLS/XLSX, TXT ou CSV válido.' });
      nextFiles.push({ id: randomUUID(), name: validated.name, mimeType: validated.mimeType, dataUrl: validated.dataUrl, createdAt: new Date().toISOString() });
    }
  }
  let profile = existingProfile;
  if (!profile) {
    profile = { id: randomUUID(), driverId: driver.id, tenantId, notes: '', files: [], createdAt: new Date().toISOString() };
    db.driverCompanyProfiles.unshift(profile);
  }
  if (req.body?.notes !== undefined) profile.notes = String(req.body.notes || '').slice(0, 10000);
  if (nextFiles) profile.files = nextFiles;
  profile.updatedAt = new Date().toISOString();
  await db.persistNow();
  return res.json(profile);
});

apiRouter.get('/drivers/:id/company-profile/files/:fileId/download', (req: AuthenticatedRequest, res: Response) => {
  if (!req.user?.tenantId && req.user?.role !== 'SUPER_ADMIN') return res.status(403).json({ error: 'Empresa não identificada.' });
  const tenantId = req.user.role === 'SUPER_ADMIN' ? String(req.query.tenantId || '') : req.user.tenantId!;
  if (req.user.role !== 'SUPER_ADMIN' && !driverApprovedForTenant(req.params.id, tenantId)) return res.status(403).json({ error: 'Perfil completo somente com vínculo aprovado com esta empresa.' });
  const profile = db.driverCompanyProfiles.find(item => item.driverId === req.params.id && item.tenantId === tenantId);
  const file = profile?.files?.find((item: any) => item.id === req.params.fileId);
  const validated = file ? validateUploadedFile(file) : null;
  if (!file || !validated) return res.status(404).json({ error: 'Arquivo não encontrado.' });
  const bytes = Buffer.from(validated.dataUrl.split(',')[1] || '', 'base64');
  res.setHeader('Content-Type', validated.mimeType);
  res.setHeader('Content-Disposition', `attachment; filename="${validated.name.replace(/"/g, '')}"`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, no-store');
  return res.send(bytes);
});

apiRouter.put('/drivers/:id', async (req: AuthenticatedRequest, res: Response) => {
  const driver = db.drivers.find(d => d.id === req.params.id);
  if (!driver) return res.status(404).json({ error: 'Motorista não encontrado' });
  const isRealAccount = Boolean(req.user && !isTestOrDemoUser(req.user));
  const isSelfDriver = isRealAccount && req.user?.role === 'MOTORISTA' && (driver.userId === req.user.id || driver.id === req.user.driverId);
  const isCompanyAdmin = isRealAccount && (req.user?.role === 'SUPER_ADMIN' || (Boolean(req.user?.tenantId) && TENANT_ADMIN_ROLES.includes(req.user!.role) && driverApprovedForTenant(driver.id, req.user!.tenantId!)));
  if (!isSelfDriver && !isCompanyAdmin) return res.status(403).json({ error: 'Apenas o próprio motorista ou um administrador da empresa pode editar este cadastro.' });

  const body = req.body || {};
  const text = (value: unknown, fallback: string, max = 300) => typeof value === 'string' ? value.trim().slice(0, max) : fallback;
  if (body.name !== undefined) driver.name = text(body.name, driver.name, 160);
  if (body.phone !== undefined) driver.phone = text(body.phone, driver.phone, 30);
  if (body.zipCode !== undefined) driver.zipCode = text(body.zipCode, driver.zipCode, 20);
  if (body.address !== undefined) driver.address = text(body.address, driver.address, 300);
  if (body.city !== undefined) driver.city = text(body.city, driver.city, 120);
  if (body.state !== undefined) driver.state = text(body.state, driver.state, 2).toUpperCase();
  if (isSelfDriver && typeof body.directoryVisible === 'boolean' && driver.directoryVisible !== body.directoryVisible) {
    driver.directoryVisible = body.directoryVisible;
    db.addAuditLog({ ip: requestIp(req), userId: req.user!.id, userName: req.user!.name, userRole: 'MOTORISTA', action: 'CONSENTIMENTO_CATALOGO_MOTORISTA', entity: 'Driver', entityId: driver.id, details: body.directoryVisible ? 'Motorista autorizou a exibição do perfil básico no catálogo para empresas.' : 'Motorista retirou a autorização de exibição do perfil no catálogo para empresas.' });
  }
  if (isCompanyAdmin) {
    if (body.cpf !== undefined) driver.cpf = text(body.cpf, driver.cpf, 30);
    if (body.rg !== undefined) driver.rg = text(body.rg, driver.rg, 30);
    if (body.birthDate !== undefined) driver.birthDate = text(body.birthDate, driver.birthDate, 32);
    if (body.cnh !== undefined) driver.cnh = text(body.cnh, driver.cnh, 30);
    if (body.cnhCategory !== undefined) driver.cnhCategory = text(body.cnhCategory, driver.cnhCategory, 2) as Driver['cnhCategory'];
    if (body.cnhExpiresAt !== undefined) driver.cnhExpiresAt = text(body.cnhExpiresAt, driver.cnhExpiresAt, 32);
    if (body.status !== undefined && ['DISPONIVEL', 'EM_VIAGEM', 'INATIVO', 'PENDENTE'].includes(body.status)) driver.status = body.status;
  }

  db.addAuditLog({ ip: requestIp(req),
    tenantId: driver.tenantId,
    userId: req.user?.id || 'system',
    userName: req.user?.name || 'Sistema',
    userRole: req.user?.role || 'ADMIN',
    action: 'ATUALIZAR_MOTORISTA',
    entity: 'Driver',
    entityId: driver.id,
    details: `Motorista ${driver.name} atualizado`
  });

  await db.persistNow();
  res.json(sanitizeDriver(driver));
});

apiRouter.get('/vehicles', (req: AuthenticatedRequest, res: Response) => {
  if (req.user?.role === 'SUPER_ADMIN') return res.json(db.vehicles);
  const tenantId = req.user?.tenantId;
  if (!tenantId && req.user?.role === 'MOTORISTA' && req.user.driverId) return res.json(db.vehicles.filter(vehicle => vehicle.driverId === req.user!.driverId));
  if (!tenantId) return res.json([]);
  const vehicles = db.vehicles.filter(vehicle => vehicle.tenantId === tenantId || (vehicle.tenantId === null && driverApprovedForTenant(vehicle.driverId, tenantId)));
  res.json(vehicles);
});

apiRouter.get('/company-vehicles', (req: AuthenticatedRequest, res: Response) => {
  if (req.user?.role === 'SUPER_ADMIN') return res.json(db.companyVehicles.map(vehicle => ({ ...vehicle, tenantName: db.tenants.find(t => t.id === vehicle.tenantId)?.name })));
  if (!req.user?.tenantId) return res.status(403).json({ error: 'Empresa não identificada.' });
  res.json(db.companyVehicles.filter(vehicle => vehicle.tenantId === req.user?.tenantId));
});
apiRouter.post('/company-vehicles', async (req: AuthenticatedRequest, res: Response) => {
  if (!canManageTenantDirectory(req.user) || isTestOrDemoUser(req.user)) return res.status(403).json({ error: 'Apenas administradores reais podem cadastrar veículos próprios.' });
  const tenantId = req.user?.role === 'SUPER_ADMIN' ? String(req.body?.tenantId || '') : req.user?.tenantId || '';
  if (!tenantId) return res.status(400).json({ error: 'Empresa obrigatória para cadastrar veículo próprio.' });
  if (!db.tenants.some(tenant => tenant.id === tenantId)) return res.status(400).json({ error: 'Empresa inválida para cadastrar veículo próprio.' });
  const body = req.body || {};
  const plate = normalizePublicPlate(body.plate);
  const renavam = normalizePublicIdentity(body.renavam);
  const chassis = String(body.chassis || '').trim().toUpperCase();
  if (!plate || !renavam || chassis.length < 5 || !body.brand || !body.model || !body.type || !body.bodyType) return res.status(400).json({ error: 'Placa, RENAVAM, chassi, tipo, carroceria, marca e modelo são obrigatórios.' });
  if (db.companyVehicles.some(vehicle => vehicle.tenantId === tenantId && (normalizePublicPlate(vehicle.plate) === plate || normalizePublicIdentity(vehicle.renavam) === renavam || (chassis && String(vehicle.chassis || '').trim().toUpperCase() === chassis)))) return res.status(409).json({ error: 'Esta empresa já possui veículo com esta placa, RENAVAM ou chassi.' });
  const now = new Date().toISOString();
  const vehicle: CompanyVehicle = { id: `company-vehicle-${randomUUID()}`, tenantId, type: body.type, brand: String(body.brand).trim(), model: String(body.model).trim(), year: Number(body.modelYear || body.year || new Date().getFullYear()), manufactureYear: Number(body.manufactureYear || body.year || new Date().getFullYear()), modelYear: Number(body.modelYear || body.year || new Date().getFullYear()), plate: String(body.plate).trim().toUpperCase(), renavam: String(body.renavam).trim(), chassis, capacityKg: Number(body.capacityKg || 0), bodyType: body.bodyType, color: String(body.color || '').trim(), fuelType: String(body.fuelType || '').trim().toUpperCase(), axleCount: Number(body.axleCount || 0), ownerName: String(body.ownerName || '').trim(), ownerCnpj: String(body.ownerCnpj || '').trim(), registrationState: String(body.registrationState || '').trim().toUpperCase(), crlvNumber: String(body.crlvNumber || '').trim(), insuranceValidUntil: String(body.insuranceValidUntil || '').trim(), status: 'ATIVO', notes: String(body.notes || '').trim(), createdAt: now, updatedAt: now };
  db.companyVehicles.unshift(vehicle);
  db.addAuditLog({ ip: requestIp(req), tenantId, userId: req.user?.id || 'system', userName: req.user?.name || 'Sistema', userRole: req.user?.role || 'ADMIN', action: 'CRIAR_VEICULO_PROPRIO', entity: 'CompanyVehicle', entityId: vehicle.id, details: `Veículo próprio ${vehicle.plate} cadastrado para documentos e operações da empresa.` });
  await db.persistNow();
  res.status(201).json(vehicle);
});
apiRouter.put('/company-vehicles/:id', async (req: AuthenticatedRequest, res: Response) => {
  if (!canManageTenantDirectory(req.user) || isTestOrDemoUser(req.user)) return res.status(403).json({ error: 'Apenas administradores reais podem editar veículos próprios.' });
  const vehicle = db.companyVehicles.find(item => item.id === req.params.id);
  if (!vehicle) return res.status(404).json({ error: 'Veículo próprio não encontrado.' });
  if (req.user?.role !== 'SUPER_ADMIN' && vehicle.tenantId !== req.user?.tenantId) return res.status(403).json({ error: 'Este veículo pertence a outra empresa.' });
  const body = req.body || {};
  const nextPlate = normalizePublicPlate(body.plate || vehicle.plate);
  const nextRenavam = normalizePublicIdentity(body.renavam || vehicle.renavam);
  const nextChassis = String(body.chassis || vehicle.chassis || '').trim().toUpperCase();
  if (db.companyVehicles.some(item => item.id !== vehicle.id && item.tenantId === vehicle.tenantId && (normalizePublicPlate(item.plate) === nextPlate || normalizePublicIdentity(item.renavam) === nextRenavam || (nextChassis && String(item.chassis || '').trim().toUpperCase() === nextChassis)))) return res.status(409).json({ error: 'Esta empresa já possui outro veículo com esta placa, RENAVAM ou chassi.' });
  const allowed = ['type', 'brand', 'model', 'year', 'manufactureYear', 'modelYear', 'plate', 'renavam', 'chassis', 'capacityKg', 'bodyType', 'color', 'fuelType', 'axleCount', 'ownerName', 'ownerCnpj', 'registrationState', 'crlvNumber', 'insuranceValidUntil', 'status', 'notes'];
  for (const key of allowed) if (body[key] !== undefined) (vehicle as any)[key] = ['plate', 'chassis', 'fuelType', 'registrationState'].includes(key) ? String(body[key]).trim().toUpperCase() : body[key];
  vehicle.updatedAt = new Date().toISOString();
  await db.persistNow();
  res.json(vehicle);
});
apiRouter.delete('/company-vehicles/:id', async (req: AuthenticatedRequest, res: Response) => {
  if (!canManageTenantDirectory(req.user) || isTestOrDemoUser(req.user)) return res.status(403).json({ error: 'Apenas administradores reais podem desativar veículos próprios.' });
  const vehicle = db.companyVehicles.find(item => item.id === req.params.id);
  if (!vehicle) return res.status(404).json({ error: 'Veículo próprio não encontrado.' });
  if (req.user?.role !== 'SUPER_ADMIN' && vehicle.tenantId !== req.user?.tenantId) return res.status(403).json({ error: 'Este veículo pertence a outra empresa.' });
  vehicle.status = 'INATIVO'; vehicle.updatedAt = new Date().toISOString();
  db.addAuditLog({ ip: requestIp(req), tenantId: vehicle.tenantId, userId: req.user?.id || 'system', userName: req.user?.name || 'Sistema', userRole: req.user?.role || 'ADMIN', action: 'DESATIVAR_VEICULO_PROPRIO', entity: 'CompanyVehicle', entityId: vehicle.id, details: `Veículo próprio ${vehicle.plate} desativado sem apagar histórico.` });
  await db.persistNow();
  res.json({ success: true, message: 'Veículo próprio desativado; histórico preservado.' });
});
/* =========================================================================
   5. FREIGHTS MANAGEMENT (CRUD, Filter, Concurrency Acceptance, State Machine)
   ========================================================================= */

// List freights with tenant isolation & driver eligibility filters
apiRouter.get('/freights', (req: AuthenticatedRequest, res: Response) => {
  const { status, originCity, destinationCity, vehicleType, onlyMine } = req.query;

  let list = db.freights;

  // Tenant scoping:
  // - SUPER_ADMIN sees all
  // - MOTORISTA sees published/disponível freights within tenant network + freights assigned to them
  // - Company users (EMPRESA_SUPER_ADMIN, ADMIN, etc.) see their own tenant freights
  if (req.user?.role === 'SUPER_ADMIN') {
    // all
  } else if (req.user?.role === 'MOTORISTA') {
    const driverId = req.user.driverId;
    if (onlyMine === 'true') {
      list = list.filter(f => Boolean(driverId) && f.assignedDriverId === driverId);
    } else {
      // Motorista só vê frete DISPONIVEL de empresa com vínculo aprovado
      // ou frete atribuído a ele (formato redigido na resposta).
      list = list.filter(f => driverCanViewFreight(driverId, f));
    }
  } else {
    // Company staff (tenant nulo nunca casa com frete sem empresa)
    list = list.filter(f => sameTenantId(f.tenantId, req.user?.tenantId));
  }

  // Filters
  if (status) {
    list = list.filter(f => f.status === status);
  }
  if (originCity) {
    list = list.filter(f => f.origin.city.toLowerCase().includes((originCity as string).toLowerCase()));
  }
  if (destinationCity) {
    list = list.filter(f => f.destination.city.toLowerCase().includes((destinationCity as string).toLowerCase()));
  }
  if (vehicleType) {
    list = list.filter(f => f.requirements.vehicleType === vehicleType);
  }

  // Sort newest first
  list = [...list].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

  res.json(req.user?.role === 'MOTORISTA' ? list.map(freight => redactDriverFreightPayment(freight, req.user?.driverId)) : list);
});

// Get Freight by ID
apiRouter.get('/freights/:id', (req: AuthenticatedRequest, res: Response) => {
  const freight = db.freights.find(f => f.id === req.params.id);
  if (!freight) {
    return res.status(404).json({ error: 'Frete não encontrado' });
  }

  // Security check: ensure tenant match
  if (req.user?.role !== 'SUPER_ADMIN' && (req.user?.role === 'MOTORISTA' ? !driverCanViewFreight(req.user.driverId, freight) : !sameTenantId(req.user?.tenantId, freight.tenantId))) {
    return res.status(403).json({ error: 'Acesso não autorizado a este frete' });
  }

  // Motoristas podem consultar apenas as próprias respostas do frete; a empresa consulta o conjunto do próprio tenant.
  const formResponses = db.formResponses.filter(response =>
    response.freightId === freight.id &&
    (req.user?.role !== 'MOTORISTA' || response.filledByUserId === req.user.id || response.driverId === req.user.driverId)
  );
  const safeFreight = req.user?.role === 'MOTORISTA' ? redactDriverFreightPayment(freight, req.user.driverId) : freight;

  res.json({
    ...safeFreight,
    companyVehicle: freight.companyVehicleId ? db.companyVehicles.find(vehicle => vehicle.id === freight.companyVehicleId) : undefined,
    formResponses
  });
});

// Create new Freight
apiRouter.post('/freights', (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || isTestOrDemoUser(req.user)) {
    return res.status(403).json({ error: 'Contas de teste e demonstração não podem gravar fretes.' });
  }
  if (req.user?.role === 'MOTORISTA') {
    return res.status(403).json({ error: 'Motoristas não possuem permissão para cadastrar fretes' });
  }

  const tenantId = req.user?.role === 'SUPER_ADMIN' ? (req.body.tenantId || null) : req.user?.tenantId;
  const tenant = db.tenants.find(t => t.id === tenantId);
  if (!tenantId || !tenant) {
    return res.status(400).json({ error: 'Empresa inválida.' });
  }

  const currentMonth = new Date().toISOString().substring(0, 7); // YYYY-MM
  const tenantFreightsThisMonth = db.freights.filter(f =>
    f.tenantId === tenant.id && f.createdAt.startsWith(currentMonth)
  ).length;

  const maxLimit = Number(tenant.planLimits?.maxFreightsMonthly || 0);
  if (maxLimit > 0 && tenantFreightsThisMonth >= maxLimit) {
    return res.status(403).json({
      error: 'Limite de fretes mensais atingido para o plano atual (' + maxLimit + '). Faça o upgrade para continuar cadastrando.'
    });
  }

  const {
    origin,
    destination,
    cargo,
    requirements,
    payment,
    publishImmediately,
    distanceKm,
    customData,
    companyVehicleId,
    targetedDriverId,
    targetedVehicleId,
    publicListingEnabled,
    publicPriceVisibleToRegistered,
    publicInterestEnabled
  } = req.body;
  const requestedBudgetId = customData?.budgetId ? String(customData.budgetId) : '';
  const linkedBudget = requestedBudgetId ? db.budgets.find((budget: any) => budget.id === requestedBudgetId && budget.tenantId === tenantId && !budget.convertedFreightId) : undefined;
  if (requestedBudgetId && !linkedBudget) return res.status(400).json({ error: 'Orçamento selecionado não pertence à empresa, não existe ou já foi convertido.' });
  if (linkedBudget && req.user?.role !== 'SUPER_ADMIN' && linkedBudget.status !== 'APROVADO') return res.status(409).json({ error: 'Apenas orçamento aprovado pode ser vinculado a um frete.' });

  if (!origin?.city || !origin?.state || !destination?.city || !destination?.state || !payment?.price) {
    return res.status(400).json({ error: 'Origem, destino e valor são obrigatórios' });
  }

  if (companyVehicleId && !db.companyVehicles.some(vehicle => vehicle.id === companyVehicleId && vehicle.tenantId === tenantId && vehicle.status === 'ATIVO')) return res.status(400).json({ error: 'Veículo próprio selecionado não pertence à empresa ou está inativo.' });
  const targetedDriver = targetedDriverId ? db.drivers.find(driver => driver.id === String(targetedDriverId) && driver.status !== 'INATIVO' && driverApprovedForTenant(driver.id, tenantId!)) : undefined;
  if (targetedDriverId && !targetedDriver) return res.status(400).json({ error: 'Motorista direcionado não está aprovado para esta empresa ou está inativo.' });
  const targetedVehicle = targetedVehicleId ? db.vehicles.find(vehicle => vehicle.id === String(targetedVehicleId) && vehicle.driverId === targetedDriver?.id && vehicle.status !== 'INATIVO') : undefined;
  if (targetedVehicleId && !targetedVehicle) return res.status(400).json({ error: 'Veículo direcionado não pertence ao motorista selecionado ou está inativo.' });
  if (req.body.operationType !== undefined && !['CARGA_GERAL', 'LOGISTICA_VEICULOS'].includes(req.body.operationType)) return res.status(400).json({ error: 'Tipo de operação inválido.' });
  const safeOperationType = req.body.operationType === 'LOGISTICA_VEICULOS' ? 'LOGISTICA_VEICULOS' : 'CARGA_GERAL';
  const safePublicListing = Boolean(publicListingEnabled);
  const initialStatus: FreightStatus = 'AGUARDANDO_APROVACAO';
  const now = new Date().toISOString();
  const nextSeq = db.freights.length + 1;
  const code = `FRT-2026-${String(nextSeq).padStart(4, '0')}`;

  const newFreight: Freight = {
    id: `freight-${randomUUID()}`,
    code,
    tenantId: tenantId!,
    tenantName: tenant?.name || 'Transportadora',
    operationType: safeOperationType,
    origin: {
      zipCode: origin.zipCode || '15000-000',
      address: origin.address || 'Endereço de Coleta',
      number: origin.number || 'S/N',
      neighborhood: origin.neighborhood || 'Industrial',
      city: origin.city,
      state: origin.state,
      date: origin.date || new Date().toISOString().split('T')[0],
      timeWindow: origin.timeWindow || '08:00 às 17:00',
      lat: Number.isFinite(Number(origin.lat)) ? Number(origin.lat) : undefined,
      lng: Number.isFinite(Number(origin.lng)) ? Number(origin.lng) : undefined,
      mapboxPlaceId: origin.mapboxPlaceId ? String(origin.mapboxPlaceId).slice(0, 180) : undefined,
      contactName: origin.contactName,
      contactPhone: origin.contactPhone
    },
    destination: {
      zipCode: destination.zipCode || '01000-000',
      address: destination.address || 'Endereço de Entrega',
      number: destination.number || 'S/N',
      neighborhood: destination.neighborhood || 'Comercial',
      city: destination.city,
      state: destination.state,
      date: destination.date || new Date().toISOString().split('T')[0],
      timeWindow: destination.timeWindow || '08:00 às 18:00',
      lat: Number.isFinite(Number(destination.lat)) ? Number(destination.lat) : undefined,
      lng: Number.isFinite(Number(destination.lng)) ? Number(destination.lng) : undefined,
      mapboxPlaceId: destination.mapboxPlaceId ? String(destination.mapboxPlaceId).slice(0, 180) : undefined,
      contactName: destination.contactName,
      contactPhone: destination.contactPhone
    },
    distanceKm: Number(distanceKm) || 450,
    routeGeometry: req.body?.routeGeometry && typeof req.body.routeGeometry === 'object' ? req.body.routeGeometry : undefined,
    cargo: {
      description: cargo?.description || 'Carga geral',
      type: cargo?.type || 'GERAL',
      weightKg: Number(cargo?.weightKg) || 8000,
      volumeCount: Number(cargo?.volumeCount) || 10,
      dimensions: cargo?.dimensions,
      requiresInsurance: cargo?.requiresInsurance ?? true,
      notes: cargo?.notes
    },
    requirements: {
      vehicleType: requirements?.vehicleType || 'TRUCK',
      bodyTypeRequired: requirements?.bodyTypeRequired || 'BAU',
      minCapacityKg: Number(requirements?.minCapacityKg) || 8000,
      helperRequired: requirements?.helperRequired || false,
      trackerRequired: requirements?.trackerRequired ?? true,
      cnhMinCategory: requirements?.cnhMinCategory || 'C'
    },
    payment: {
      price: Number(payment.price),
      paymentMethod: payment.paymentMethod || 'PIX',
      tollIncluded: payment.tollIncluded ?? true,
      advancePercentage: payment.advancePercentage || 70,
      notes: payment.notes
    },
    status: initialStatus,
    statusHistory: [
      {
        status: initialStatus,
        timestamp: now,
        changedByUserId: req.user!.id,
        changedByName: req.user!.name,
        notes: publishImmediately ? 'Frete criado e publicado imediatamente' : 'Rascunho criado'
      }
    ],
    createdByUserId: req.user!.id,
    createdByName: req.user!.name,
    requestedBudgetId: requestedBudgetId || undefined,
    createdAt: now,
    updatedAt: now,
    customData: requestedBudgetId ? { ...(customData || {}), budgetCode: linkedBudget?.code, budgetStatus: linkedBudget?.status, budgetVersion: linkedBudget?.version, budgetFinancials: linkedBudget?.financials, budgetTaxes: linkedBudget?.taxes, budgetExpenses: linkedBudget?.expenses } : customData,
    companyVehicleId: companyVehicleId || undefined,
    targetedDriverId: targetedDriver?.id,
    targetedDriverName: targetedDriver?.name,
    targetedDriverPhone: targetedDriver?.phone,
    targetedVehicleId: targetedVehicle?.id,
    targetedVehiclePlate: targetedVehicle?.plate,
    targetedAt: targetedDriver ? now : undefined,
    publicListingEnabled: safePublicListing,
    publicPriceVisibleToRegistered: safePublicListing && publicPriceVisibleToRegistered !== false,
    publicInterestEnabled: safePublicListing && publicInterestEnabled !== false,
    publicPublishedAt: safePublicListing && publishImmediately ? now : undefined
    ,publicTrackingToken: randomBytes(16).toString('hex')
  };

  db.freights.unshift(newFreight);
  if (linkedBudget) {
    linkedBudget.convertedFreightId = newFreight.id;
    linkedBudget.status = 'CONVERTIDO';
    linkedBudget.updatedAt = now;
  }

  db.addAuditLog({ ip: requestIp(req),
    tenantId: tenantId || undefined,
    tenantName: tenant?.name,
    userId: req.user!.id,
    userName: req.user!.name,
    userRole: req.user!.role,
    action: publishImmediately ? 'CRIACAO_E_PUBLICACAO_FRETE' : 'CRIACAO_RASCUNHO_FRETE',
    entity: 'Freight',
    entityId: newFreight.id,
    details: `Criou frete ${newFreight.code}: ${newFreight.origin.city}/${newFreight.origin.state} ➡️ ${newFreight.destination.city}/${newFreight.destination.state} por R$ ${newFreight.payment.price.toFixed(2)}`
  });

  if (publishImmediately) notifyFreightAvailable(newFreight, targetedDriver || undefined);

  res.status(201).json(newFreight);
});

// Update freight details (only while in draft or available)
apiRouter.put('/freights/:id', (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || isTestOrDemoUser(req.user) || req.user.role === 'MOTORISTA' || !['SUPER_ADMIN', 'EMPRESA_SUPER_ADMIN', 'ADMIN'].includes(req.user.role)) {
    return res.status(403).json({ error: 'Somente administradores reais podem editar fretes.' });
  }
  const freight = db.freights.find(f => f.id === req.params.id);
  if (!freight) return res.status(404).json({ error: 'Frete não encontrado' });

  // Security check: ensure tenant matches
  if (req.user?.role !== 'SUPER_ADMIN' && freight.tenantId !== req.user?.tenantId) {
    return res.status(403).json({ error: 'Acesso não autorizado. Este frete pertence a outra empresa.' });
  }

  if (['RESERVADO', 'EM_COLETA', 'COLETADO', 'EM_TRANSITO', 'ENTREGUE', 'FINALIZADO'].includes(freight.status)) {
    return res.status(400).json({ error: 'Não é possível editar frete que já foi reservado ou iniciado' });
  }

  const body = req.body && typeof req.body === 'object' ? req.body as Record<string, any> : {};
  const nextCompanyVehicleId = body.companyVehicleId !== undefined ? (body.companyVehicleId ? String(body.companyVehicleId) : undefined) : freight.companyVehicleId;
  if (nextCompanyVehicleId && !db.companyVehicles.some(vehicle => vehicle.id === nextCompanyVehicleId && vehicle.tenantId === freight.tenantId && vehicle.status === 'ATIVO')) return res.status(400).json({ error: 'Veículo próprio selecionado não pertence à empresa ou está inativo.' });
  const nextTargetedDriverId = body.targetedDriverId !== undefined ? (body.targetedDriverId ? String(body.targetedDriverId) : undefined) : freight.targetedDriverId;
  const nextTargetedDriver = nextTargetedDriverId ? db.drivers.find(driver => driver.id === nextTargetedDriverId && driver.status !== 'INATIVO' && driverApprovedForTenant(driver.id, freight.tenantId)) : undefined;
  if (nextTargetedDriverId && !nextTargetedDriver) return res.status(400).json({ error: 'Motorista direcionado não está aprovado para esta empresa ou está inativo.' });
  const nextTargetedVehicleId = body.targetedVehicleId !== undefined ? (body.targetedVehicleId ? String(body.targetedVehicleId) : undefined) : freight.targetedVehicleId;
  const nextTargetedVehicle = nextTargetedVehicleId ? db.vehicles.find(vehicle => vehicle.id === nextTargetedVehicleId && vehicle.driverId === nextTargetedDriver?.id && vehicle.status !== 'INATIVO') : undefined;
  if (nextTargetedVehicleId && !nextTargetedVehicle) return res.status(400).json({ error: 'Veículo direcionado não pertence ao motorista selecionado ou está inativo.' });
  const nextOperationType = body.operationType !== undefined ? body.operationType : (freight.operationType || 'CARGA_GERAL');
  if (!['CARGA_GERAL', 'LOGISTICA_VEICULOS'].includes(nextOperationType)) return res.status(400).json({ error: 'Tipo de operação inválido.' });
  const statusBeforeUpdate = freight.status;
  const requestedStatus = body.status !== undefined ? body.status : (body.publishImmediately === true && freight.status === 'RASCUNHO' ? 'DISPONIVEL' : freight.status);
  const nextStatus = requestedStatus as FreightStatus;
  if (nextStatus !== freight.status && !(VALID_STATUS_TRANSITIONS[freight.status] || []).includes(nextStatus)) return res.status(400).json({ error: 'Transição de status inválida. Use o endpoint específico de status para esta operação.' });

  const text = (value: unknown, fallback: string, max = 500) => typeof value === 'string' ? value.trim().slice(0, max) : fallback;
  const finiteNumber = (value: unknown, fallback: number, min = 0, max = 1000000000) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
  };
  const updateLocation = (current: Freight['origin'], incoming: any): Freight['origin'] => {
    if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) return current;
    const lat = Number(incoming.lat);
    const lng = Number(incoming.lng);
    return {
      ...current,
      zipCode: text(incoming.zipCode, current.zipCode, 20), address: text(incoming.address, current.address, 300),
      number: text(incoming.number, current.number, 30), neighborhood: text(incoming.neighborhood, current.neighborhood || '', 160),
      city: text(incoming.city, current.city, 120), state: text(incoming.state, current.state, 2).toUpperCase(),
      date: text(incoming.date, current.date, 32), timeWindow: text(incoming.timeWindow, current.timeWindow || '', 100),
      contactName: text(incoming.contactName, current.contactName || '', 160), contactPhone: text(incoming.contactPhone, current.contactPhone || '', 30),
      lat: Number.isFinite(lat) ? lat : current.lat,
      lng: Number.isFinite(lng) ? lng : current.lng,
      mapboxPlaceId: typeof incoming.mapboxPlaceId === 'string' ? incoming.mapboxPlaceId.trim().slice(0, 180) || undefined : current.mapboxPlaceId
    };
  };
  if (body.customData !== undefined && body.customData && typeof body.customData === 'object' && !Array.isArray(body.customData)
    && JSON.stringify(body.customData).length > 50000) {
    return res.status(400).json({ error: 'Dados adicionais excedem o limite permitido.' });
  }
  const updatedAt = new Date().toISOString();
  if (body.origin !== undefined) freight.origin = updateLocation(freight.origin, body.origin);
  if (body.destination !== undefined) freight.destination = updateLocation(freight.destination, body.destination);
  if (body.distanceKm !== undefined) freight.distanceKm = finiteNumber(body.distanceKm, freight.distanceKm, 0, 10000000);
  if (body.cargo && typeof body.cargo === 'object' && !Array.isArray(body.cargo)) freight.cargo = {
    ...freight.cargo,
    description: text(body.cargo.description, freight.cargo.description, 500), type: text(body.cargo.type, freight.cargo.type, 80) as Freight['cargo']['type'],
    weightKg: finiteNumber(body.cargo.weightKg, freight.cargo.weightKg), volumeCount: finiteNumber(body.cargo.volumeCount, freight.cargo.volumeCount),
    dimensions: text(body.cargo.dimensions, freight.cargo.dimensions || '', 200), requiresInsurance: body.cargo.requiresInsurance === undefined ? freight.cargo.requiresInsurance : Boolean(body.cargo.requiresInsurance),
    notes: text(body.cargo.notes, freight.cargo.notes || '', 1000), vehicleProduct: text(body.cargo.vehicleProduct, freight.cargo.vehicleProduct || '', 300),
    chassis: text(body.cargo.chassis, freight.cargo.chassis || '', 100), nfVehicleSale: text(body.cargo.nfVehicleSale, freight.cargo.nfVehicleSale || '', 100),
    nfFacchini: text(body.cargo.nfFacchini, freight.cargo.nfFacchini || '', 100), trackerStatus: text(body.cargo.trackerStatus, freight.cargo.trackerStatus || '', 100), platesStatus: text(body.cargo.platesStatus, freight.cargo.platesStatus || '', 100)
  };
  if (body.requirements && typeof body.requirements === 'object' && !Array.isArray(body.requirements)) freight.requirements = {
    ...freight.requirements,
    vehicleType: text(body.requirements.vehicleType, freight.requirements.vehicleType, 80) as Freight['requirements']['vehicleType'],
    vehicleBrand: text(body.requirements.vehicleBrand, freight.requirements.vehicleBrand || '', 120), bodyTypeRequired: text(body.requirements.bodyTypeRequired, freight.requirements.bodyTypeRequired || '', 80) as Freight['requirements']['bodyTypeRequired'],
    minCapacityKg: finiteNumber(body.requirements.minCapacityKg, freight.requirements.minCapacityKg), helperRequired: body.requirements.helperRequired === undefined ? freight.requirements.helperRequired : Boolean(body.requirements.helperRequired),
    trackerRequired: body.requirements.trackerRequired === undefined ? freight.requirements.trackerRequired : Boolean(body.requirements.trackerRequired), cnhMinCategory: text(body.requirements.cnhMinCategory, freight.requirements.cnhMinCategory || '', 1) as Freight['requirements']['cnhMinCategory']
  };
  if (body.payment && typeof body.payment === 'object' && !Array.isArray(body.payment)) freight.payment = {
    ...freight.payment,
    price: finiteNumber(body.payment.price, freight.payment.price), clientRevenue: body.payment.clientRevenue === undefined ? freight.payment.clientRevenue : finiteNumber(body.payment.clientRevenue, 0),
    driverCost: body.payment.driverCost === undefined ? freight.payment.driverCost : finiteNumber(body.payment.driverCost, 0), paymentMethod: text(body.payment.paymentMethod, freight.payment.paymentMethod, 50) as Freight['payment']['paymentMethod'],
    tollIncluded: body.payment.tollIncluded === undefined ? freight.payment.tollIncluded : Boolean(body.payment.tollIncluded), advancePercentage: body.payment.advancePercentage === undefined ? freight.payment.advancePercentage : finiteNumber(body.payment.advancePercentage, 0, 0, 100),
    notes: text(body.payment.notes, freight.payment.notes || '', 1000)
  };
  if (body.customData !== undefined && body.customData && typeof body.customData === 'object' && !Array.isArray(body.customData)) {
    freight.customData = body.customData;
  }
  freight.operationType = nextOperationType;
  freight.companyVehicleId = nextCompanyVehicleId;
  freight.targetedDriverId = nextTargetedDriver?.id;
  freight.targetedDriverName = nextTargetedDriver?.name;
  freight.targetedDriverPhone = nextTargetedDriver?.phone;
  freight.targetedVehicleId = nextTargetedVehicle?.id;
  freight.targetedVehiclePlate = nextTargetedVehicle?.plate;
  freight.targetedAt = nextTargetedDriver ? (freight.targetedAt || updatedAt) : undefined;
  freight.updatedAt = updatedAt;
  if (nextStatus !== freight.status) {
    const previousStatus = freight.status;
    freight.status = nextStatus;
    freight.statusHistory.push({ status: nextStatus, timestamp: updatedAt, changedByUserId: req.user!.id, changedByName: req.user!.name, notes: text(body.statusNotes, `Status atualizado de ${previousStatus} para ${nextStatus}`, 500) });
  }
  if (nextOperationType === 'LOGISTICA_VEICULOS' || !['DISPONIVEL', 'PUBLICADO'].includes(nextStatus)) {
    freight.publicListingEnabled = false;
    freight.publicInterestEnabled = false;
    freight.publicPriceVisibleToRegistered = false;
    freight.publicPublishedAt = undefined;
  } else {
    freight.publicListingEnabled = body.publicListingEnabled === undefined ? freight.publicListingEnabled : Boolean(body.publicListingEnabled);
    freight.publicInterestEnabled = freight.publicListingEnabled && (body.publicInterestEnabled === undefined ? freight.publicInterestEnabled !== false : Boolean(body.publicInterestEnabled));
    freight.publicPriceVisibleToRegistered = freight.publicListingEnabled && (body.publicPriceVisibleToRegistered === undefined ? freight.publicPriceVisibleToRegistered !== false : Boolean(body.publicPriceVisibleToRegistered));
    if (freight.publicListingEnabled && !freight.publicPublishedAt) freight.publicPublishedAt = updatedAt;
  }

  db.addAuditLog({ ip: requestIp(req),
    tenantId: freight.tenantId,
    userId: req.user!.id,
    userName: req.user!.name,
    userRole: req.user!.role,
    action: 'EDICAO_FRETE',
    entity: 'Freight',
    entityId: freight.id,
    details: `Editou dados do frete ${freight.code}`
  });
  if (['DISPONIVEL', 'PUBLICADO'].includes(freight.status) && !['DISPONIVEL', 'PUBLICADO'].includes(statusBeforeUpdate)) {
    notifyFreightAvailable(freight, nextTargetedDriver);
  }

  res.json(freight);
});

/* =========================================================================
   6. ATOMIC FREIGHT ACCEPTANCE (CONCURRENCY LOCK & GUARANTEE)
   ========================================================================= */

apiRouter.post('/freights/:id/accept', async (req: AuthenticatedRequest, res: Response) => {
  const freightId = req.params.id;
  const user = req.user;

  if (!user) {
    return res.status(401).json({ error: 'Não autenticado' });
  }

  if (user.role !== 'MOTORISTA') {
    return res.status(403).json({ error: 'Apenas usuários com perfil Motorista podem aceitar fretes' });
  }

  const driver = db.drivers.find(d => d.id === user.driverId || d.userId === user.id);
  if (!driver) {
    return res.status(400).json({ error: 'Perfil de motorista não configurado para este usuário' });
  }

  let vehicle: any;

  // Acquire atomic lock on freightId to guarantee transactional concurrency
  const result = await db.withLock(`freight-accept-${freightId}`, async () => {
    const freight = db.freights.find(f => f.id === freightId);

    if (!freight) {
      return { success: false, status: 404, error: 'Frete não encontrado' };
    }

    const isPrivateTarget = freight.targetedDriverId === driver.id;
    vehicle = db.vehicles.find(v => v.id === freight.targetedVehicleId && v.driverId === driver.id && v.status !== 'INATIVO') || db.vehicles.find(v => v.driverId === driver.id && v.status !== 'INATIVO');
    // Public freights require DISPONIVEL/PUBLICADO; private targets can accept after company approval.
    if ((!isPrivateTarget && freight.status !== 'DISPONIVEL' && freight.status !== 'PUBLICADO') || (isPrivateTarget && !['APROVADO', 'DISPONIVEL', 'PUBLICADO'].includes(freight.status))) {
      return {
        success: false,
        status: 409,
        error: `Frete indisponível para aceite. Status atual: ${freight.status}. Outro motorista pode ter aceitado primeiro.`
      };
    }

    if (user.driverId && !db.hasDriverCompanyAccess(user.driverId, freight.tenantId, false, freight.id)) {
      return { success: false, status: 403, error: 'A empresa ainda não aprovou este motorista para seus fretes.' };
    }
    if (freight.targetedDriverId && freight.targetedDriverId !== driver.id) {
      return { success: false, status: 403, error: 'Este frete foi direcionado a outro motorista.' };
    }
    if (freight.assignedDriverId) {
      return {
        success: false,
        status: 409,
        error: 'Este frete já foi reservado por outro motorista.'
      };
    }

    const now = new Date().toISOString();

    // Assign driver and update status to RESERVADO
    freight.status = 'RESERVADO';
    freight.assignedDriverId = driver.id;
    freight.assignedDriverName = driver.name;
    freight.assignedDriverPhone = driver.phone;
    freight.assignedVehiclePlate = vehicle?.plate || 'Não inf.';
    freight.assignedVehicleModel = vehicle ? `${vehicle.brand} ${vehicle.model}` : 'Veículo padrão';
    freight.assignedAt = now;
    freight.updatedAt = now;

    freight.statusHistory.push({
      status: 'RESERVADO',
      timestamp: now,
      changedByUserId: user.id,
      changedByName: driver.name,
      notes: `Frete aceito e reservado pelo motorista ${driver.name} (Veículo: ${freight.assignedVehiclePlate})`
    });

    const companyAdmins = db.users.filter(u => u.tenantId === freight.tenantId && ['EMPRESA_SUPER_ADMIN', 'ADMIN', 'SUPERVISOR'].includes(u.role));
    void dispatchConfiguredNotification('FRETE_ACEITO', [...companyAdmins, user], {
      codigoFrete: freight.code,
      nomeMotorista: driver.name,
      empresa: freight.tenantName,
      status: freight.status,
      tenantId: freight.tenantId,
      freightId: freight.id,
      link: process.env.APP_URL || ''
    });
    // Audit Log
    db.addAuditLog({ ip: requestIp(req),
      tenantId: freight.tenantId,
      tenantName: freight.tenantName,
      userId: user.id,
      userName: driver.name,
      userRole: 'MOTORISTA',
      action: 'ACEITE_FRETE_TRANSACIONAL',
      entity: 'Freight',
      entityId: freight.id,
      details: `Motorista ${driver.name} (CPF: ${driver.cpf}) aceitou e reservou o frete ${freight.code}`
    });

    return { success: true, freight };
  });

  if (!result.success) {
    return res.status(result.status || 400).json({ error: result.error });
  }

  res.json({
    message: 'Frete aceito com sucesso.',
    freight: redactDriverFreightPayment(result.freight, driver.id)
  });
});

// Internal acceptance/driver assignment. Only administrators can make a manual
// assignment; the driver self-service flow uses /accept instead.
apiRouter.post('/freights/:id/assign-driver', async (req: AuthenticatedRequest, res: Response) => {
  const user = req.user;
  if (!user) return res.status(401).json({ error: 'Não autenticado.' });
  if (isTestOrDemoUser(user) || !['SUPER_ADMIN', 'EMPRESA_SUPER_ADMIN', 'ADMIN'].includes(user.role)) {
    return res.status(403).json({ error: 'Somente administradores reais podem direcionar um frete.' });
  }
  const freight = db.freights.find(item => item.id === req.params.id);
  if (!freight) return res.status(404).json({ error: 'Frete não encontrado.' });
  if (user.role !== 'SUPER_ADMIN' && freight.tenantId !== user.tenantId) return res.status(403).json({ error: 'Este frete pertence a outra empresa.' });
  const driverId = String(req.body?.driverId || '').trim();
  const driver = db.drivers.find(item => item.id === driverId);
  if (!driver) return res.status(404).json({ error: 'Motorista não encontrado.' });
  if (!driverApprovedForTenant(driver.id, freight.tenantId, freight.id)) return res.status(403).json({ error: 'O motorista não está aprovado para esta empresa.' });
  if (driver.status === 'INATIVO') return res.status(409).json({ error: 'Motorista inativo não pode ser vinculado ao frete.' });

  const result = await db.withLock(`freight-accept-${freight.id}`, async () => {
    if (freight.status !== 'DISPONIVEL' && freight.status !== 'PUBLICADO') return { ok: false, status: 409, error: `Frete indisponível para aceite. Status atual: ${freight.status}.` };
    if (freight.assignedDriverId) return { ok: false, status: 409, error: 'Este frete já foi reservado por outro motorista.' };
    const vehicle = db.vehicles.find(item => item.driverId === driver.id);
    const now = new Date().toISOString();
    freight.status = 'RESERVADO';
    freight.assignedDriverId = driver.id;
    freight.assignedDriverName = driver.name;
    freight.assignedDriverPhone = driver.phone;
    freight.assignedVehiclePlate = vehicle?.plate || 'Não inf.';
    freight.assignedVehicleModel = vehicle ? `${vehicle.brand} ${vehicle.model}` : 'Veículo padrão';
    freight.assignedAt = now;
    freight.updatedAt = now;
    freight.statusHistory.push({ status: 'RESERVADO', timestamp: now, changedByUserId: user.id, changedByName: user.name, notes: `Frete aceito internamente e vinculado ao motorista ${driver.name}.` });
    db.addAuditLog({ ip: requestIp(req), tenantId: freight.tenantId, tenantName: freight.tenantName, userId: user.id, userName: user.name, userRole: user.role, action: 'VINCULO_MOTORISTA_INTERNO', entity: 'Freight', entityId: freight.id, details: `Frete ${freight.code} aceito internamente e vinculado ao motorista ${driver.name}.` });
    await db.persistNow();
    return { ok: true, freight };
  });
  if (!result.ok) return res.status(result.status || 409).json({ error: result.error });
  return res.json({ message: 'Frete aceito e motorista vinculado com sucesso.', freight: result.freight });
});

/* =========================================================================
   7. STATE MACHINE TRANSITION (EM_COLETA, COLETADO, EM_TRANSITO, ENTREGUE, etc.)
   ========================================================================= */

apiRouter.get('/freights/:id/locations', (req: AuthenticatedRequest, res: Response) => {
  const freight = db.freights.find(item => item.id === req.params.id);
  if (!freight) return res.status(404).json({ error: 'Frete não encontrado.' });
  if (req.user?.role !== 'SUPER_ADMIN' && freight.tenantId !== req.user?.tenantId) return res.status(403).json({ error: 'Acesso não autorizado.' });
  return res.json(db.freightLocations.filter(item => item.freightId === freight.id).slice(0, 2000));
});

apiRouter.post('/freights/:id/location', async (req: AuthenticatedRequest, res: Response) => {
  const freight = db.freights.find(item => item.id === req.params.id);
  if (!freight) return res.status(404).json({ error: 'Frete não encontrado.' });
  const isAssignedDriver = req.user?.role === 'MOTORISTA' && freight.assignedDriverId === req.user.driverId;
  const isTenantOperator = req.user?.role !== 'MOTORISTA' && req.user?.role !== 'SUPER_ADMIN' && freight.tenantId === req.user?.tenantId;
  if (!isAssignedDriver && !isTenantOperator && req.user?.role !== 'SUPER_ADMIN') return res.status(403).json({ error: 'Acesso não autorizado a este frete.' });
  const lat = Number(req.body?.lat);
  const lng = Number(req.body?.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return res.status(400).json({ error: 'Coordenadas GPS inválidas.' });
  }
  const now = new Date().toISOString();
  freight.currentLocation = {
    lat,
    lng,
    speedKmh: Number.isFinite(Number(req.body?.speedKmh)) ? Math.max(0, Math.min(250, Number(req.body.speedKmh))) : undefined,
    heading: Number.isFinite(Number(req.body?.heading)) ? Math.max(0, Math.min(360, Number(req.body.heading))) : undefined,
    accuracyMeters: Number.isFinite(Number(req.body?.accuracyMeters)) ? Math.max(0, Math.min(10000, Number(req.body.accuracyMeters))) : undefined,
    label: typeof req.body?.label === 'string' ? req.body.label.trim().slice(0, 120) : undefined,
    recordedAt: now
  };
  freight.publicTrackingEnabled = true;
  freight.updatedAt = now;
  const historyEntry = { freightId: freight.id, tenantId: freight.tenantId, ...freight.currentLocation };
  db.freightLocations = db.freightLocations.filter(item => item.freightId !== freight.id || item.recordedAt !== now);
  db.freightLocations.unshift(historyEntry);
  db.freightLocations = db.freightLocations.filter(item => item.freightId !== freight.id || Date.now() - new Date(item.recordedAt).getTime() < 90 * 24 * 60 * 60 * 1000).slice(0, 100000);
  await db.persistNow();
  if (freight.publicTrackingToken) {
    const message = `event: tracking\ndata: ${JSON.stringify(publicTrackingPayload(freight))}\n\n`;
    trackingSubscribers.get(freight.publicTrackingToken)?.forEach(listener => { try { listener.write(message); } catch { trackingSubscribers.get(freight.publicTrackingToken!)?.delete(listener); } });
  }
  return res.json(req.user?.role === 'MOTORISTA' ? redactDriverFreightPayment(freight, req.user.driverId) : freight);
});

apiRouter.post('/freights/:id/status', (req: AuthenticatedRequest, res: Response) => {
  const { newStatus, notes, location } = req.body as { newStatus: FreightStatus; notes?: string; location?: string };
  const freight = db.freights.find(f => f.id === req.params.id);

  if (!freight) {
    return res.status(404).json({ error: 'Frete não encontrado' });
  }

  if (!req.user || isTestOrDemoUser(req.user)) {
    return res.status(403).json({ error: 'Contas de teste e demonstração não podem alterar o status do frete.' });
  }

  // A driver can update only their assigned freight. Company status changes
  // are reserved for the two administrative roles and the SaaS administrator.
  const isAssignedDriver = req.user.role === 'MOTORISTA' && freight.assignedDriverId === req.user.driverId;
  const isCompanyAdmin = ['SUPER_ADMIN', 'EMPRESA_SUPER_ADMIN', 'ADMIN'].includes(req.user.role)
    && (req.user.role === 'SUPER_ADMIN' || freight.tenantId === req.user.tenantId);
  if (!isAssignedDriver && !isCompanyAdmin) {
    if (req.user.role === 'MOTORISTA') {
      if (freight.assignedDriverId !== req.user.driverId) {
        return res.status(403).json({ error: 'Acesso não autorizado. Este frete não está atribuído a você.' });
      }
    }
    return res.status(403).json({ error: 'Somente o motorista atribuído ou um administrador da empresa pode alterar este frete.' });
  }

  const currentStatus = freight.status;
  if (['AGUARDANDO_APROVACAO', 'APROVADO'].includes(newStatus) && !['SUPER_ADMIN', 'EMPRESA_SUPER_ADMIN', 'ADMIN'].includes(req.user?.role || '')) {
    return res.status(403).json({ error: 'Somente Super Admin, Super Admin da empresa ou Admin podem aprovar o frete.' });
  }
  const allowedTransitions = VALID_STATUS_TRANSITIONS[currentStatus] || [];

  if (!allowedTransitions.includes(newStatus)) {
    return res.status(400).json({
      error: `Transição inválida: Não é permitido mudar de '${currentStatus}' para '${newStatus}'. Transições permitidas: ${allowedTransitions.join(', ')}`
    });
  }

  const now = new Date().toISOString();
  freight.status = newStatus;
  freight.updatedAt = now;
  if (!['DISPONIVEL', 'PUBLICADO'].includes(newStatus)) {
    freight.publicListingEnabled = false;
    freight.publicInterestEnabled = false;
    freight.publicPriceVisibleToRegistered = false;
    freight.publicPublishedAt = undefined;
  }

  if (newStatus === 'EM_COLETA') freight.startedAt = now;
  if (newStatus === 'COLETADO') freight.collectedAt = now;
  if (newStatus === 'EM_TRANSITO') freight.inTransitAt = now;
  if (newStatus === 'ENTREGUE') freight.deliveredAt = now;
  if (newStatus === 'FINALIZADO') freight.completedAt = now;
  if (['ENTREGUE', 'FINALIZADO'].includes(newStatus) && !freight.publicTrackingExpiresAt) {
    freight.publicTrackingExpiresAt = new Date(Date.parse(freight.deliveredAt || now) + PUBLIC_TRACKING_EXPIRY_AFTER_DELIVERY_MS).toISOString();
  }
  if (newStatus === 'CANCELADO') {
    freight.cancelledAt = now;
    freight.cancelReason = notes || 'Cancelado pelo operador';
  }

  freight.statusHistory.push({
    status: newStatus,
    timestamp: now,
    changedByUserId: req.user!.id,
    changedByName: req.user!.name,
    notes: notes || `Status atualizado para ${newStatus}`,
    location
  });

  const relevantUsers = [
    ...db.users.filter(user => user.tenantId === freight.tenantId && ['EMPRESA_SUPER_ADMIN', 'ADMIN', 'SUPERVISOR'].includes(user.role)),
    ...db.users.filter(user => user.driverId === freight.assignedDriverId),
    req.user!
  ];
  void dispatchConfiguredNotification('STATUS_ATUALIZADO', relevantUsers, {
    codigoFrete: freight.code,
    nomeMotorista: freight.assignedDriverName || req.user?.name || '',
    empresa: freight.tenantName,
    status: newStatus,
    tenantId: freight.tenantId,
    freightId: freight.id,
    link: process.env.APP_URL || ''
  });
  if (['DISPONIVEL', 'PUBLICADO'].includes(newStatus) && !['DISPONIVEL', 'PUBLICADO'].includes(currentStatus)) {
    notifyFreightAvailable(freight);
  }
  if (newStatus === 'CANCELADO') {
    void dispatchConfiguredNotification('FRETE_CANCELADO', relevantUsers, {
      codigoFrete: freight.code,
      empresa: freight.tenantName,
      motivo: notes || 'Cancelado pelo operador',
      status: newStatus,
      tenantId: freight.tenantId,
      freightId: freight.id,
      link: process.env.APP_URL || ''
    });
  }
  db.addAuditLog({ ip: requestIp(req),
    tenantId: freight.tenantId,
    tenantName: freight.tenantName,
    userId: req.user!.id,
    userName: req.user!.name,
    userRole: req.user!.role,
    action: `STATUS_${newStatus}`,
    entity: 'Freight',
    entityId: freight.id,
    details: `Transição de ${currentStatus} para ${newStatus}${location ? ` (Local: ${location})` : ''}`
  });

  res.json(req.user.role === 'MOTORISTA' ? redactDriverFreightPayment(freight, req.user.driverId) : freight);
});

/* =========================================================================
   8. DYNAMIC FORM BUILDER & FORM RESPONSES
   ========================================================================= */

const canManageLocalResources = (user: User | undefined) => Boolean(user && DIRECTORY_ADMIN_ROLES.includes(user.role) && !isTestOrDemoUser(user));
const resourceTenantId = (req: AuthenticatedRequest) => {
  const requestedTenantId = req.user?.role === 'SUPER_ADMIN'
    ? String(req.body?.tenantId || req.query?.tenantId || '').trim()
    : String(req.user?.tenantId || '').trim();
  if (!requestedTenantId || !db.tenants.some(tenant => tenant.id === requestedTenantId)) return '';
  if (req.user?.role !== 'SUPER_ADMIN' && requestedTenantId !== req.user?.tenantId) return '';
  return requestedTenantId;
};
const FORM_FIELD_TYPES = new Set<FormFieldType>(['text', 'textarea', 'number', 'cpf', 'cnpj', 'phone', 'email', 'date', 'time', 'select', 'radio', 'checkbox', 'file', 'photo', 'signature']);
const FORM_OPTION_TYPES = new Set<FormFieldType>(['select', 'radio', 'checkbox']);

function normalizeFormFields(input: unknown): FormField[] | null {
  if (!Array.isArray(input) || input.length < 1 || input.length > 80) return null;
  const names = new Set<string>();
  const fields: FormField[] = [];
  for (let index = 0; index < input.length; index += 1) {
    const raw = input[index] as any;
    if (!raw || typeof raw !== 'object') return null;
    const type = String(raw.type || '').trim() as FormFieldType;
    const name = String(raw.name || '').trim().slice(0, 80);
    const label = String(raw.label || '').trim().slice(0, 240);
    if (!FORM_FIELD_TYPES.has(type) || !/^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(name) || !label || names.has(name)) return null;
    names.add(name);
    const options: string[] | undefined = FORM_OPTION_TYPES.has(type)
      ? (Array.from(new Set((Array.isArray(raw.options) ? raw.options : []).map((item: unknown) => String(item || '').trim().slice(0, 160)).filter(Boolean))) as string[]).slice(0, 40)
      : undefined;
    if (FORM_OPTION_TYPES.has(type) && (!options || options.length < 1)) return null;
    fields.push({
      id: String(raw.id || `field-${randomUUID().slice(0, 8)}`).slice(0, 100),
      name,
      label,
      type,
      placeholder: raw.placeholder === undefined ? undefined : String(raw.placeholder).trim().slice(0, 240),
      required: raw.required === true,
      defaultValue: ['string', 'number', 'boolean'].includes(typeof raw.defaultValue) ? raw.defaultValue : undefined,
      options,
      order: index + 1
    });
  }
  return fields;
}

function validateFormAnswers(form: FormDefinition, answers: unknown, isDraft: boolean): string | null {
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) return 'Respostas inválidas.';
  const record = answers as Record<string, unknown>;
  if (JSON.stringify(record).length > 100000) return 'Respostas acima do limite permitido.';
  if (containsUnsafeDataUrl(record)) return 'Arquivo não permitido. Envie apenas foto (JPG, PNG, WEBP ou GIF) ou PDF válido.';
  if (isDraft) return null;
  for (const field of form.fields) {
    const value = record[field.id] ?? record[field.name];
    const empty = value === undefined || value === null || (typeof value === 'string' && !value.trim()) || (Array.isArray(value) && value.length === 0);
    if (field.required && empty) return `O campo obrigatório "${field.label}" não foi preenchido.`;
    if (empty) continue;
    if (field.type === 'number' && (Array.isArray(value) || !Number.isFinite(Number(value)))) return `A resposta do campo "${field.label}" deve ser numérica.`;
    if (['text', 'textarea', 'cpf', 'cnpj', 'phone', 'email', 'date', 'time', 'select', 'radio', 'signature'].includes(field.type) && typeof value !== 'string') return `A resposta do campo "${field.label}" é inválida.`;
    if (field.type === 'email' && typeof value === 'string' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim())) return `O e-mail informado em "${field.label}" é inválido.`;
    if (field.type === 'date' && typeof value === 'string' && !/^\d{4}-\d{2}-\d{2}$/.test(value)) return `A data informada em "${field.label}" é inválida.`;
    if (field.type === 'time' && typeof value === 'string' && !/^\d{2}:\d{2}$/.test(value)) return `O horário informado em "${field.label}" é inválido.`;
    if (['text', 'textarea', 'cpf', 'cnpj', 'phone', 'email', 'date', 'time', 'select', 'radio', 'signature'].includes(field.type) && typeof value === 'string' && value.length > 10000) return `O campo "${field.label}" excede o limite permitido.`;
    if (['file', 'photo'].includes(field.type) && typeof value !== 'string' && !Array.isArray(value)) return `O arquivo informado em "${field.label}" é inválido.`;
    if (field.type === 'photo' && typeof value === 'string' && value && !SAFE_IMAGE_DATA_URL.test(value.trim())) return `A foto informada em "${field.label}" é inválida.`;
    if (field.type === 'signature' && typeof value === 'string' && value && value.trim().startsWith('data:') && !SAFE_IMAGE_DATA_URL.test(value.trim())) return `A assinatura informada em "${field.label}" é inválida.`;
    if (value !== undefined && FORM_OPTION_TYPES.has(field.type)) {
      const values = Array.isArray(value) ? value : [value];
      if (values.some(item => typeof item !== 'string' || !field.options?.includes(item))) return `A resposta do campo "${field.label}" é inválida.`;
    }
  }
  return null;
}

apiRouter.get('/company-stops', (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || !TENANT_USER_ROLES.includes(req.user.role)) return res.status(403).json({ error: 'Acesso não autorizado.' });
  const tenantId = req.user.role === 'SUPER_ADMIN' ? String(req.query.tenantId || '') : req.user.tenantId;
  if (!tenantId) return res.status(400).json({ error: 'Empresa obrigatória.' });
  return res.json(db.companyStops.filter(stop => stop.tenantId === tenantId && stop.active));
});
apiRouter.post('/company-stops', async (req: AuthenticatedRequest, res: Response) => {
  if (!canManageLocalResources(req.user)) return res.status(403).json({ error: 'Somente administradores podem cadastrar paradas.' });
  const tenantId = resourceTenantId(req);
  const { name, type = 'PARADA', address, city, state, phone, notes } = req.body || {};
  if (!tenantId || !name || !address || !city || !state) return res.status(400).json({ error: 'Nome, endereço, cidade e estado são obrigatórios.' });
  const now = new Date().toISOString();
  const stop: CompanyStop = { id: `stop-${randomUUID()}`, tenantId, name: String(name).trim(), type, address: String(address).trim(), city: String(city).trim(), state: String(state).trim().toUpperCase(), phone: phone ? String(phone).trim() : undefined, notes: notes ? String(notes).trim() : undefined, active: true, createdAt: now, updatedAt: now };
  db.companyStops.push(stop); await db.persistNow(); return res.status(201).json(stop);
});
apiRouter.put('/company-stops/:id', async (req: AuthenticatedRequest, res: Response) => {
  if (!canManageLocalResources(req.user)) return res.status(403).json({ error: 'Somente administradores podem editar paradas.' });
  const tenantId = resourceTenantId(req);
  const stop = db.companyStops.find(item => item.id === req.params.id && item.tenantId === tenantId && item.active);
  if (!stop) return res.status(404).json({ error: 'Local não encontrado.' });
  const { name, type, address, city, state, phone, notes } = req.body || {};
  if (!name || !address || !city || !state) return res.status(400).json({ error: 'Nome, endereço, cidade e estado são obrigatórios.' });
  Object.assign(stop, { name: String(name).trim(), type: type || stop.type, address: String(address).trim(), city: String(city).trim(), state: String(state).trim().toUpperCase(), phone: phone ? String(phone).trim() : undefined, notes: notes ? String(notes).trim() : undefined, updatedAt: new Date().toISOString() });
  await db.persistNow(); return res.json(stop);
});
apiRouter.get('/lodging-partners', (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || !TENANT_USER_ROLES.includes(req.user.role)) return res.status(403).json({ error: 'Acesso não autorizado.' });
  const tenantId = req.user.role === 'SUPER_ADMIN' ? String(req.query.tenantId || '') : req.user.tenantId;
  if (!tenantId) return res.status(400).json({ error: 'Empresa obrigatória.' });
  return res.json(db.lodgingPartners.filter(partner => partner.tenantId === tenantId && partner.active));
});
apiRouter.post('/lodging-partners', async (req: AuthenticatedRequest, res: Response) => {
  if (!canManageLocalResources(req.user)) return res.status(403).json({ error: 'Somente administradores podem cadastrar hospedagens.' });
  const tenantId = resourceTenantId(req);
  const { name, address, city, state, phone, discount, rules } = req.body || {};
  if (!tenantId || !name || !address || !city || !state) return res.status(400).json({ error: 'Nome, endereço, cidade e estado são obrigatórios.' });
  const now = new Date().toISOString();
  const partner: LodgingPartner = { id: `lodging-${randomUUID()}`, tenantId, name: String(name).trim(), address: String(address).trim(), city: String(city).trim(), state: String(state).trim().toUpperCase(), phone: phone ? String(phone).trim() : undefined, discount: discount ? String(discount).trim() : undefined, rules: rules ? String(rules).trim() : undefined, active: true, createdAt: now, updatedAt: now };
  db.lodgingPartners.push(partner); await db.persistNow(); return res.status(201).json(partner);
});

apiRouter.put('/lodging-partners/:id', async (req: AuthenticatedRequest, res: Response) => {
  if (!canManageLocalResources(req.user)) return res.status(403).json({ error: 'Somente administradores podem editar hospedagens.' });
  const tenantId = resourceTenantId(req);
  const partner = db.lodgingPartners.find(item => item.id === req.params.id && item.tenantId === tenantId && item.active);
  if (!partner) return res.status(404).json({ error: 'Hospedagem não encontrada.' });
  const { name, address, city, state, phone, discount, rules } = req.body || {};
  if (!name || !address || !city || !state) return res.status(400).json({ error: 'Nome, endereço, cidade e estado são obrigatórios.' });
  Object.assign(partner, { name: String(name).trim(), address: String(address).trim(), city: String(city).trim(), state: String(state).trim().toUpperCase(), phone: phone ? String(phone).trim() : undefined, discount: discount ? String(discount).trim() : undefined, rules: rules ? String(rules).trim() : undefined, updatedAt: new Date().toISOString() });
  await db.persistNow(); return res.json(partner);
});
// List forms for tenant
apiRouter.get('/forms', (req: AuthenticatedRequest, res: Response) => {
  const { triggerEvent } = req.query;
  let forms = db.forms;

  if (req.user?.role !== 'SUPER_ADMIN') {
    forms = forms.filter(f => sameTenantId(f.tenantId, req.user?.tenantId));
  }

  if (triggerEvent) {
    forms = forms.filter(f => f.triggerEvent === triggerEvent && f.active);
  }

  res.json(forms);
});

// Create new form definition
apiRouter.post('/forms', (req: AuthenticatedRequest, res: Response) => {
  if (!canManageTenantDirectory(req.user) || isTestOrDemoUser(req.user)) {
    return res.status(403).json({ error: 'Somente administradores reais podem criar formulários.' });
  }

  const { title, description, category, triggerEvent, fields, tenantId } = req.body;
  const targetTenantId = req.user?.role === 'SUPER_ADMIN' ? (tenantId || db.tenants[0].id) : req.user?.tenantId;

  const normalizedFields = normalizeFormFields(fields);
  const validCategories = new Set(['CHECKLIST_COLETA', 'CHECKLIST_ENTREGA', 'COMPROVANTE_ENTREGA', 'AVALIACAO_MOTORISTA', 'CADASTRO_MOTORISTA', 'OCORRENCIA']);
  const validTriggers = new Set(['ANTES_COLETA', 'DURANTE_COLETA', 'EM_TRANSITO', 'NA_ENTREGA', 'FINALIZACAO', 'MANUAL']);
  if (typeof title !== 'string' || title.trim().length < 2 || title.trim().length > 160 || !normalizedFields || !validCategories.has(String(category || 'CHECKLIST_COLETA')) || !validTriggers.has(String(triggerEvent || 'MANUAL'))) {
    return res.status(400).json({ error: 'Título e campos do formulário são obrigatórios' });
  }

  const newForm: FormDefinition = {
    id: `form-${randomUUID()}`,
    tenantId: targetTenantId!,
    title: title.trim().slice(0, 160),
    description: typeof description === 'string' ? description.trim().slice(0, 1000) : '',
    category: category || 'CHECKLIST_COLETA',
    triggerEvent: triggerEvent || 'MANUAL',
    fields: normalizedFields,
    active: true,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  db.forms.push(newForm);

  db.addAuditLog({ ip: requestIp(req),
    tenantId: targetTenantId || undefined,
    userId: req.user!.id,
    userName: req.user!.name,
    userRole: req.user!.role,
    action: 'CRIACAO_FORMULARIO',
    entity: 'FormDefinition',
    entityId: newForm.id,
    details: `Formulário '${newForm.title}' criado com ${newForm.fields.length} campos`
  });

  void db.persistNow();
  res.status(201).json(newForm);
});

apiRouter.post('/forms/:id/copy', async (req: AuthenticatedRequest, res: Response) => {
  if (!canManageTenantDirectory(req.user) || isTestOrDemoUser(req.user)) return res.status(403).json({ error: 'Somente administradores reais podem copiar formulários.' });
  const source = db.forms.find(form => form.id === req.params.id);
  if (!source) return res.status(404).json({ error: 'Modelo de formulário não encontrado.' });
  if (req.user.role !== 'SUPER_ADMIN' && source.tenantId !== req.user.tenantId) return res.status(403).json({ error: 'Este formulário pertence a outra empresa.' });
  const targetTenantId = req.user.role === 'SUPER_ADMIN' ? (req.body?.tenantId || source.tenantId) : req.user.tenantId;
  if (!targetTenantId || !db.tenants.some(tenant => tenant.id === targetTenantId)) return res.status(400).json({ error: 'Empresa de destino inválida.' });
  const now = new Date().toISOString();
  const copy: FormDefinition = {
    ...source,
    id: `form-${randomUUID()}`,
    tenantId: targetTenantId,
    title: String(req.body?.title || `${source.title} (Cópia)`).trim().slice(0, 160),
    fields: source.fields.map((field, index) => ({ ...field, id: `field-${randomUUID().slice(0, 8)}`, order: index + 1 })),
    createdAt: now,
    updatedAt: now
  };
  db.forms.push(copy);
  db.addAuditLog({ ip: requestIp(req), tenantId: targetTenantId, userId: req.user.id, userName: req.user.name, userRole: req.user.role, action: 'COPIAR_FORMULARIO_MODELO', entity: 'FormDefinition', entityId: copy.id, details: `Formulário '${source.title}' copiado como '${copy.title}'.` });
  await db.persistNow();
  return res.status(201).json(copy);
});

apiRouter.put('/forms/:id', async (req: AuthenticatedRequest, res: Response) => {
  if (!canManageTenantDirectory(req.user) || isTestOrDemoUser(req.user)) return res.status(403).json({ error: 'Somente administradores reais podem editar formulários.' });
  const form = db.forms.find(item => item.id === req.params.id);
  if (!form) return res.status(404).json({ error: 'Formulário não encontrado.' });
  if (req.user.role !== 'SUPER_ADMIN' && form.tenantId !== req.user.tenantId) return res.status(403).json({ error: 'Este formulário pertence a outra empresa.' });
  const normalizedFields = req.body?.fields !== undefined ? normalizeFormFields(req.body.fields) : undefined;
  if (req.body?.fields !== undefined && !normalizedFields) return res.status(400).json({ error: 'Campos inválidos. Revise nomes, tipos, opções e limites.' });
  if (typeof req.body?.title === 'string' && req.body.title.trim()) form.title = req.body.title.trim().slice(0, 160);
  if (typeof req.body?.description === 'string') form.description = req.body.description.trim().slice(0, 1000);
  if (normalizedFields) form.fields = normalizedFields;
  if (req.body?.category && ['CHECKLIST_COLETA', 'CHECKLIST_ENTREGA', 'COMPROVANTE_ENTREGA', 'AVALIACAO_MOTORISTA', 'CADASTRO_MOTORISTA', 'OCORRENCIA'].includes(req.body.category)) form.category = req.body.category;
  if (req.body?.triggerEvent && ['ANTES_COLETA', 'DURANTE_COLETA', 'EM_TRANSITO', 'NA_ENTREGA', 'FINALIZACAO', 'MANUAL'].includes(req.body.triggerEvent)) form.triggerEvent = req.body.triggerEvent;
  form.updatedAt = new Date().toISOString();
  db.addAuditLog({ ip: requestIp(req), tenantId: form.tenantId, userId: req.user.id, userName: req.user.name, userRole: req.user.role, action: 'EDITAR_FORMULARIO', entity: 'FormDefinition', entityId: form.id, details: `Formulário '${form.title}' editado.` });
  await db.persistNow();
  return res.json(form);
});

// Submit or Update Form Response (Supports Saving Partial / Retirada / Final Entrega)
apiRouter.post('/forms/responses', async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user) return res.status(401).json({ error: 'Não autenticado.' });
  const { responseId, formId, freightId, answers, stage, isDraft } = req.body || {};
  const form = db.forms.find(f => f.id === formId);

  if (!form) {
    return res.status(404).json({ error: 'Formulário não encontrado' });
  }
  if (req.user.role !== 'SUPER_ADMIN' && form.tenantId !== req.user.tenantId) return res.status(403).json({ error: 'Este formulário pertence a outra empresa.' });
  if (stage !== undefined && !['RETIRADA_INICIADA', 'FINALIZADO_ENTREGA', 'COMPLETO'].includes(stage)) return res.status(400).json({ error: 'Etapa de formulário inválida.' });
  if (answers !== undefined) {
    const answerError = validateFormAnswers(form, answers, isDraft === true);
    if (answerError) return res.status(400).json({ error: answerError });
  }

  // Security check: ensure associated freight belongs to user's tenant or assigned driver
  if (freightId) {
    const freight = db.freights.find(f => f.id === freightId);
    if (!freight) return res.status(404).json({ error: 'Frete não encontrado.' });
    if (freight) {
      if (req.user?.role !== 'SUPER_ADMIN') {
        if (req.user?.role === 'MOTORISTA') {
          if (freight.assignedDriverId !== req.user.driverId) {
            return res.status(403).json({ error: 'Acesso não autorizado. Este frete não está atribuído a você.' });
          }
        } else if (freight.tenantId !== req.user?.tenantId) {
          return res.status(403).json({ error: 'Acesso não autorizado a este frete.' });
        }
      }
    }
  }

  // Check if updating an existing response by ID or by freightId + formId
  let existingResponse: FormResponse | undefined;
  if (responseId) {
    existingResponse = db.formResponses.find(r => r.id === String(responseId) && r.tenantId === form.tenantId);
  } else if (freightId && formId) {
    existingResponse = db.formResponses.find(r => r.freightId === freightId && r.formId === formId && r.tenantId === form.tenantId && (req.user?.role !== 'MOTORISTA' || r.filledByUserId === req.user.id || r.driverId === req.user.driverId));
  }
  if (existingResponse && req.user.role === 'MOTORISTA' && existingResponse.filledByUserId !== req.user.id && existingResponse.driverId !== req.user.driverId) return res.status(403).json({ error: 'Você só pode alterar suas próprias respostas.' });

  const now = new Date().toISOString();

  if (existingResponse) {
    // IMMUTABILITY RULE: If origin was already signed and saved, preserve origin answers and signature
    const prevAnswers = existingResponse.answers || {};
    const originAlreadySigned = Boolean(prevAnswers.origem?.assinado && prevAnswers.origem?.signatureImage);

    let updatedAnswers = {
      ...prevAnswers,
      ...(answers && typeof answers === 'object' && !Array.isArray(answers) ? answers : {})
    };

    if (originAlreadySigned) {
      // Keep locked origin fields strictly untouched
      updatedAnswers.talaoNumber = prevAnswers.talaoNumber || updatedAnswers.talaoNumber;
      updatedAnswers.cliente = prevAnswers.cliente || updatedAnswers.cliente;
      updatedAnswers.clienteEmail = prevAnswers.clienteEmail || updatedAnswers.clienteEmail;
      updatedAnswers.clienteTelefone = prevAnswers.clienteTelefone || updatedAnswers.clienteTelefone;
      updatedAnswers.retirada = prevAnswers.retirada || updatedAnswers.retirada;
      updatedAnswers.veiculo = prevAnswers.veiculo || updatedAnswers.veiculo;
      updatedAnswers.documentos = prevAnswers.documentos || updatedAnswers.documentos;
      updatedAnswers.avarias = prevAnswers.avarias || updatedAnswers.avarias;
      updatedAnswers.equipamentos = prevAnswers.equipamentos || updatedAnswers.equipamentos;
      updatedAnswers.origem = prevAnswers.origem || updatedAnswers.origem;
      updatedAnswers.condutor = prevAnswers.condutor || updatedAnswers.condutor;
      updatedAnswers.condutorTelefone = prevAnswers.condutorTelefone || updatedAnswers.condutorTelefone;
    }

    // Update existing response
    existingResponse.answers = updatedAnswers;
    if (stage) existingResponse.stage = stage;
    if (isDraft !== undefined) existingResponse.isDraft = isDraft;
    existingResponse.updatedAt = now;

    db.addAuditLog({ ip: requestIp(req),
      tenantId: form.tenantId,
      userId: req.user!.id,
      userName: req.user!.name,
      userRole: req.user!.role,
      action: isDraft ? 'RASCUNHO_FORMULARIO' : 'ATUALIZACAO_FORMULARIO',
      entity: 'FormResponse',
      entityId: existingResponse.id,
      details: `${isDraft ? 'Salvo rascunho de progresso' : 'Atualizado formulário'} '${form.title}' (Etapa: ${stage || 'Andamento'})${freightId ? ` para o frete #${freightId}` : ''}`
    });

    await db.persistNow();
    return res.json(existingResponse);
  }

  const newResponse: FormResponse = {
    id: `resp-${randomUUID()}`,
    formId,
    formTitle: form.title,
    tenantId: form.tenantId,
    freightId,
    driverId: req.user?.driverId,
    filledByUserId: req.user!.id,
    filledByName: req.user!.name,
    stage: stage || (isDraft ? 'RETIRADA_INICIADA' : 'COMPLETO'),
    isDraft: isDraft || false,
    answers: answers && typeof answers === 'object' && !Array.isArray(answers) ? answers : {},
    createdAt: now,
    updatedAt: now
  };

  db.formResponses.push(newResponse);

  // Update freight response counter
  if (freightId) {
    const freight = db.freights.find(f => f.id === freightId);
    if (freight) {
      freight.formResponsesCount = (freight.formResponsesCount || 0) + 1;
    }
  }

  db.addAuditLog({ ip: requestIp(req),
    tenantId: form.tenantId,
    userId: req.user!.id,
    userName: req.user!.name,
    userRole: req.user!.role,
    action: isDraft ? 'RASCUNHO_FORMULARIO' : 'RESPOSTA_FORMULARIO',
    entity: 'FormResponse',
    entityId: newResponse.id,
    details: `${isDraft ? 'Iniciou e salvou etapa de retirada' : 'Respondeu e finalizou formulário'} '${form.title}'${freightId ? ` para o frete #${freightId}` : ''}`
  });

  await db.persistNow();
  res.status(201).json(newResponse);
});

function resolveWhatsAppConfig(tenantId?: string): WhatsAppConfig {
  const tenant = tenantId ? db.tenants.find(item => item.id === tenantId) : undefined;
  if (!tenantOwnWhatsAppIncluded(tenant)) {
    if (tenant?.notificationPlan === 'SAAS_FREE') return db.globalWhatsAppConfig;
    if (tenant?.notificationPlan === 'OWN_NUMBER' && tenant.notificationBillingStatus !== 'ACTIVE') return db.globalWhatsAppConfig;
  }
  const tenantConfig = tenantId ? db.whatsappConfigs.get(tenantId) : undefined;
  // Persisted tenant configs may have a redacted/empty token after hydration when
  // no matching encrypted tenant secret exists. Never let that shadow the valid
  // global SaaS gateway used by Super Admin and SaaS-free tenants.
  if (tenantConfig?.token && tenantConfig.baseUrl) return tenantConfig;
  return db.globalWhatsAppConfig;
}

function normalizeWhatsAppTenantId(rawTenantId: unknown): string | undefined {
  if (typeof rawTenantId !== 'string') return undefined;
  const value = rawTenantId.trim();
  return value || undefined;
}

function canManageWhatsAppTenant(req: AuthenticatedRequest, tenantId?: string): boolean {
  if (!req.user) return false;
  if (req.user.role === 'SUPER_ADMIN') {
    return Boolean(tenantId && db.tenants.some(tenant => tenant.id === tenantId));
  }
  return Boolean(
    tenantId &&
    req.user.tenantId === tenantId &&
    ['ADMIN', 'EMPRESA_SUPER_ADMIN'].includes(req.user.role)
  );
}

function getWhatsAppScope(req: AuthenticatedRequest, rawTenantId?: unknown): { tenantId?: string; isGlobal: boolean } | null {
  const requestedTenantId = normalizeWhatsAppTenantId(rawTenantId);
  if (req.user?.role === 'SUPER_ADMIN' && !requestedTenantId) {
    return { isGlobal: true };
  }
  const tenantId = requestedTenantId || normalizeWhatsAppTenantId(req.user?.tenantId);
  if (!tenantId || !canManageWhatsAppTenant(req, tenantId)) return null;
  return { tenantId, isGlobal: false };
}

function safeWhatsAppConfig(config: WhatsAppConfig, scope: { tenantId?: string; isGlobal: boolean }) {
  return {
    ...config,
    token: '',
    tokenMasked: config.token ? '********' : '',
    tenantId: scope.tenantId || null,
    scope: scope.isGlobal ? 'GLOBAL' : 'TENANT'
  };
}

function isPrivateOrLocalHostname(rawHostname: string): boolean {
  const hostname = String(rawHostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!hostname || ['localhost', 'localhost.localdomain', 'metadata.google.internal'].includes(hostname) || hostname.endsWith('.local') || hostname.endsWith('.internal') || !hostname.includes('.')) return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname)) {
    const octets = hostname.split('.').map(Number);
    if (octets.some(octet => octet > 255)) return true;
    const [first, second, third] = octets;
    return first === 0 || first === 10 || first === 127
      || (first === 100 && second >= 64 && second <= 127)
      || (first === 169 && second === 254)
      || (first === 172 && second >= 16 && second <= 31)
      || (first === 192 && second === 168)
      || (first === 192 && second === 0 && third === 0)
      || first >= 224;
  }
  if (hostname.includes(':')) {
    if (hostname === '::1' || hostname === '::') return true;
    if (/^f[cd][0-9a-f]{2}:/.test(hostname) || /^fe[89ab][0-9a-f]:/.test(hostname) || hostname.startsWith('2001:db8:')) return true;
    const mapped = hostname.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
    if (mapped) return isPrivateOrLocalHostname(mapped[1]);
    return false;
  }
  return false;
}

function validateWhatsAppBaseUrl(rawValue: string): string {
  const value = String(rawValue || '').trim().replace(/\/+$/, '');
  if (!value) return '';
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('A URL da API WhatsApp é inválida.');
  }
  const localDevelopment = process.env.NODE_ENV !== 'production' && ['localhost', '127.0.0.1'].includes(parsed.hostname);
  if (!localDevelopment && isPrivateOrLocalHostname(parsed.hostname)) throw new Error('A URL da API WhatsApp não pode apontar para rede local.');
  if (parsed.protocol !== 'https:' && !localDevelopment) {
    throw new Error('A URL da API WhatsApp deve usar HTTPS.');
  }
  return value;
}

function extractWhatsAppProviderField(data: any, fieldNames: string[]): string | null {
  const wanted = new Set(fieldNames.map(name => name.toLowerCase()));
  const queue: Array<{ value: any; depth: number }> = [{ value: data, depth: 0 }];
  const visited = new Set<any>();
  let inspected = 0;
  while (queue.length > 0 && inspected < 1000) {
    const current = queue.shift()!;
    inspected += 1;
    if (!current.value || typeof current.value !== 'object' || current.depth > 6 || visited.has(current.value)) continue;
    visited.add(current.value);
    for (const [key, value] of Object.entries(current.value)) {
      if (wanted.has(key.toLowerCase()) && typeof value === 'string' && value.trim()) return value.trim();
      if (value && typeof value === 'object') queue.push({ value, depth: current.depth + 1 });
    }
  }
  return null;
}

function extractWhatsAppQrCode(data: any): string | null {
  return extractWhatsAppProviderField(data, ['QRCode', 'qrcode', 'qrCode']);
}

function extractWhatsAppPairingCode(data: any): string | null {
  return extractWhatsAppProviderField(data, ['pairingCode', 'pairing_code', 'pairingcode']);
}

function mapWhatsAppConnectionStatus(data: any): WhatsAppConnectionStatus {
  const normalized = JSON.stringify(data || {}).toLowerCase();
  if (data?.connected === true || data?.Connected === true || data?.isConnected === true || data?.status === 'connected' || data?.status === 'online') return 'CONNECTED';
  if (data?.connected === false || data?.Connected === false || data?.isConnected === false || /disconnected|offline|desconectad/.test(normalized)) return 'DISCONNECTED';
  if (extractWhatsAppPairingCode(data)) return 'PAIRING_CODE_AVAILABLE';
  if (extractWhatsAppQrCode(data) || /qrcode|qr_code|qr code|aguardando.*qr/.test(normalized)) return 'QR_AVAILABLE';
  return 'UNKNOWN';
}

async function callWhatsAppGateway(config: WhatsAppConfig, pathName: string, options: RequestInit = {}): Promise<{ ok: boolean; status: number; data?: any }> {
  if (!config.baseUrl || !config.token) return { ok: false, status: 0 };
  const baseUrl = config.baseUrl.replace(/\/+$/, '');
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch(`${baseUrl}${pathName}`, {
      ...options,
      headers: {
        Authorization: `Bearer ${config.token.trim()}`,
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...(options.headers || {})
      },
      signal: controller.signal
    });
    const contentType = response.headers.get('content-type') || '';
    const data = contentType.includes('application/json') ? await response.json() : await response.text();
    return { ok: response.ok, status: response.status, data };
  } finally {
    clearTimeout(timeoutId);
  }
}

// Helper to format phone number for the Omnichannel Gateway API
function formatPhoneForWhatsApp(rawPhone: string): string {
  let cleaned = (rawPhone || '').replace(/\D/g, '');
  if (!cleaned) return '';
  // If Brazilian number without country code (10 or 11 digits), prepend 55
  if (cleaned.length === 10 || cleaned.length === 11) {
    cleaned = `55${cleaned}`;
  }
  return cleaned;
}

// Function to call the external WhatsApp API Gateway matching the Postman specification
async function sendToWhatsAppGateway(config: WhatsAppConfig, payload: {
  number: string;
  body: string;
  externalKey?: string;
  mediaUrl?: string;
  useButtonApi?: boolean;
  buttons?: Array<{ id: string; text: string }>;
}): Promise<{ success: boolean; data?: any; message: string; rawResponse?: any }> {
  const cleanNumber = formatPhoneForWhatsApp(payload.number);
  const extKey = payload.externalKey || `ext-${randomUUID()}`;

  if (config.isActive === false) {
    return { success: false, message: 'A integração WhatsApp está desativada para esta empresa.' };
  }

  if (!config.baseUrl || !config.token) {
    const simulated = process.env.NODE_ENV !== 'production';
    return {
      success: simulated,
      message: simulated
        ? 'Notificação simulada fora da produção. Configure a URL e o token da API para envio real.'
        : 'API WhatsApp não configurada para envio em produção.',
      data: simulated ? { simulated: true, recipient: cleanNumber, externalKey: extKey } : undefined
    };
  }

  const cleanBaseUrl = config.baseUrl.replace(/\/+$/, '');

  let endpointUrl = cleanBaseUrl;
  let requestBody: any;

  if (payload.useButtonApi && payload.buttons && payload.buttons.length > 0) {
    endpointUrl = `${cleanBaseUrl}/apiplus`;
    requestBody = {
      number: cleanNumber,
      contents: {
        type: 'button',
        body: {
          text: payload.body
        },
        action: {
          buttons: payload.buttons.map((b, idx) => ({
            type: 'reply',
            reply: {
              id: b.id || String(idx + 1),
              title: b.text.slice(0, 20)
            }
          }))
        }
      }
    };
  } else if (payload.mediaUrl) {
    requestBody = {
      body: payload.body,
      number: cleanNumber,
      externalKey: extKey,
      mediaUrl: payload.mediaUrl
    };
  } else {
    // Standard SendMessageAPIText (Postman collection item "SendMessageAPIText")
    requestBody = {
      body: payload.body,
      number: cleanNumber,
      externalKey: extKey
    };
  }

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 12000);

    const response = await fetch(endpointUrl, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${config.token.trim()}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(requestBody),
      signal: controller.signal
    });

    clearTimeout(timeoutId);

    const contentType = response.headers.get('content-type') || '';
    let responseData: any;
    if (contentType.includes('application/json')) {
      responseData = await response.json();
    } else {
      responseData = await response.text();
    }

    if (!response.ok) {
      db.addErrorLog({
        correlationId: extKey,
        service: 'whatsapp-gateway',
        route: 'external-send-message',
        method: 'POST',
        statusCode: response.status,
        event: 'WHATSAPP_SEND_REJECTED',
        message: 'O gateway WhatsApp rejeitou o envio da mensagem.'
      });
      return {
        success: false,
        message: `Gateway WhatsApp retornou erro (HTTP ${response.status}).`,
        rawResponse: responseData
      };
    }

    return {
      success: true,
      message: 'Mensagem transmitida com sucesso para o canal WhatsApp.',
      data: responseData
    };
  } catch (error: any) {
    db.addErrorLog({
      correlationId: extKey,
      service: 'whatsapp-gateway',
      route: 'external-send-message',
      method: 'POST',
      event: 'WHATSAPP_SEND_ERROR',
      message: 'Falha de comunicação com o gateway WhatsApp.'
    });
    return {
      success: false,
      message: 'Erro na comunicação com o Gateway WhatsApp.'
    };
  }
}

// WhatsApp integration authorization and tenant resolution
// Status/QR/pareamento: admin de empresa só acessa o canal PRÓPRIO da empresa.
// Sem config dedicada não há fallback para o canal global da plataforma —
// canal global é só do SUPER_ADMIN (escopo global).
function dedicatedWhatsAppConfig(tenantId?: string): WhatsAppConfig | undefined {
  if (!tenantId) return undefined;
  const config = db.whatsappConfigs.get(tenantId);
  return config?.baseUrl && config?.token ? config : undefined;
}

// Teto diário de disparos manuais por empresa no /integrations/whatsapp/notify.
const WHATSAPP_NOTIFY_DAILY_LIMIT_PER_TENANT = 200;
const whatsappNotifyDailyCounts = new Map<string, { day: string; count: number }>();
function consumeWhatsAppNotifyQuota(tenantKey: string): boolean {
  const day = new Date().toISOString().slice(0, 10);
  const current = whatsappNotifyDailyCounts.get(tenantKey);
  if (!current || current.day !== day) {
    whatsappNotifyDailyCounts.set(tenantKey, { day, count: 1 });
    if (whatsappNotifyDailyCounts.size > 10000) {
      for (const [key, value] of whatsappNotifyDailyCounts) if (value.day !== day) whatsappNotifyDailyCounts.delete(key);
    }
    return true;
  }
  if (current.count >= WHATSAPP_NOTIFY_DAILY_LIMIT_PER_TENANT) return false;
  current.count += 1;
  return true;
}

function getOperationalWhatsAppTenantId(req: AuthenticatedRequest, rawTenantId?: unknown): string | undefined | null {
  const requestedTenantId = normalizeWhatsAppTenantId(rawTenantId);
  if (req.user?.role === 'SUPER_ADMIN') return requestedTenantId;
  if (requestedTenantId && requestedTenantId !== req.user?.tenantId) return null;
  return normalizeWhatsAppTenantId(req.user?.tenantId);
}

function updateWhatsAppConnectionState(tenantId: string | undefined, patch: Partial<WhatsAppConfig>): WhatsAppConfig {
  const blankTenantConfig: WhatsAppConfig = { baseUrl: '', token: '', provider: 'WHAZING', defaultChannelNumber: '', isActive: false, connectionStatus: 'UNKNOWN', autoNotifyChecklist: false, autoNotifyFreightStatus: false };
  const current = tenantId ? (db.whatsappConfigs.get(tenantId) || blankTenantConfig) : db.globalWhatsAppConfig;
  const updated = { ...current, ...patch, provider: 'WHAZING' as const };
  if (tenantId) db.whatsappConfigs.set(tenantId, updated);
  else db.globalWhatsAppConfig = updated;
  return updated;
}

// 1. Get WhatsApp Gateway Configuration
apiRouter.get('/integrations/whatsapp/config', async (req: AuthenticatedRequest, res: Response) => {
  if (req.user?.role !== 'SUPER_ADMIN') return res.status(403).json({ error: 'A configuração da API está disponível somente no painel SaaS.' });
  await db.waitForPersistence();
  const scope = getWhatsAppScope(req, req.query.tenantId);
  if (!scope) {
    return res.status(403).json({ error: 'Você não tem permissão para consultar a configuração WhatsApp desta empresa.' });
  }

  const config = scope.isGlobal
    ? db.globalWhatsAppConfig
    : (db.whatsappConfigs.get(scope.tenantId!) || { ...db.globalWhatsAppConfig, token: '' });
  const tenantHasDedicatedConfig = Boolean(scope.tenantId && db.whatsappConfigs.has(scope.tenantId));

  res.json({
    ...safeWhatsAppConfig(config, scope),
    provider: 'WHAZING',
    tenantHasDedicatedConfig
  });
});

function isPublicDemoUser(user: any): boolean {
  return Boolean(
    user &&
    user.accountType === 'TEST' &&
    user.readOnly === true &&
    user.tenantId === PUBLIC_DEMO_TENANT_ID &&
    user.role !== 'SUPER_ADMIN'
  );
}

function isTestOrDemoUser(user: any): boolean {
  if (!user) return false;
  if (user.accountType === 'REAL' && user.readOnly !== true) return false;
  if (user.accountType === 'TEST' || user.readOnly === true) return true;
  const userId = String(user.id || '').toLowerCase();
  return userId === 'user-driver-test-17' || userId.includes('test') || userId.includes('demo');
}

// 2. Save / Update WhatsApp Gateway Configuration
apiRouter.post('/integrations/whatsapp/config', async (req: AuthenticatedRequest, res: Response) => {
  if (req.user?.role !== 'SUPER_ADMIN') return res.status(403).json({ error: 'A configuração da API está disponível somente no painel SaaS.' });
  await db.waitForPersistence();
  const scope = getWhatsAppScope(req, req.body?.tenantId);
  if (!scope) {
    return res.status(403).json({ error: 'Você não tem permissão para configurar o WhatsApp desta empresa.' });
  }
  if (isTestOrDemoUser(req.user)) {
    return res.status(403).json({ error: 'Perfis criados para teste não possuem permissão para editar ou alterar informações e configurações do sistema.' });
  }
  if (!scope.isGlobal && req.user?.role !== 'SUPER_ADMIN') {
    const tenant = db.tenants.find(item => item.id === scope.tenantId);
    if (!tenantOwnWhatsAppIncluded(tenant) && tenant?.notificationPlan === 'SAAS_FREE') return res.status(402).json({ error: 'Seu plano usa o WhatsApp da plataforma, incluído na mensalidade. O número próprio está incluído nos planos Profissional e Empresarial ou como módulo avulso.' });
    if (!tenantOwnWhatsAppIncluded(tenant) && tenant?.notificationPlan === 'OWN_NUMBER' && tenant.notificationBillingStatus !== 'ACTIVE') return res.status(402).json({ error: 'A assinatura do número próprio ainda não está ativa.' });
  }

  const { baseUrl, token, defaultChannelNumber, isActive, autoNotifyChecklist, autoNotifyFreightStatus } = req.body || {};
  const tenantId = scope.tenantId;
  const existingConfig: WhatsAppConfig = scope.isGlobal
    ? db.globalWhatsAppConfig
    : {
        ...db.globalWhatsAppConfig,
        ...(db.whatsappConfigs.get(tenantId!) || {}),
        baseUrl: db.whatsappConfigs.get(tenantId!)?.baseUrl || db.globalWhatsAppConfig.baseUrl,
        token: db.whatsappConfigs.get(tenantId!)?.token || ''
      };

  let normalizedBaseUrl: string;
  try {
    normalizedBaseUrl = baseUrl !== undefined ? validateWhatsAppBaseUrl(baseUrl) : existingConfig.baseUrl;
  } catch (error: any) {
    return res.status(400).json({ error: error?.message || 'URL da API WhatsApp inválida.' });
  }

  const normalizedToken = token && String(token).trim() !== '********' ? String(token).trim() : existingConfig.token;
  const newConfig: WhatsAppConfig = {
    ...existingConfig,
    provider: 'WHAZING',
    baseUrl: normalizedBaseUrl,
    token: normalizedToken,
    defaultChannelNumber: defaultChannelNumber !== undefined ? String(defaultChannelNumber).trim() : existingConfig.defaultChannelNumber,
    isActive: isActive !== undefined ? Boolean(isActive) : existingConfig.isActive,
    autoNotifyChecklist: autoNotifyChecklist !== undefined ? Boolean(autoNotifyChecklist) : existingConfig.autoNotifyChecklist,
    autoNotifyFreightStatus: autoNotifyFreightStatus !== undefined ? Boolean(autoNotifyFreightStatus) : existingConfig.autoNotifyFreightStatus,
    lastConnectionError: undefined
  };

  if (!newConfig.baseUrl || !newConfig.token) {
    return res.status(400).json({ error: 'URL e token do Gateway WhatsApp são necessários. Deixe o token vazio para manter o token atual.' });
  }

  try {
    if (scope.isGlobal) {
      await db.persistWhatsAppSecret(newConfig.baseUrl, newConfig.token);
      db.globalWhatsAppConfig = newConfig;
    } else {
      await db.persistWhatsAppSecretForTenant(tenantId!, newConfig.baseUrl, newConfig.token);
      db.whatsappConfigs.set(tenantId!, newConfig);
    }
  } catch (error: any) {
    return res.status(503).json({ error: error?.message || 'Não foi possível persistir a configuração WhatsApp com segurança.' });
  }
  await db.persistNow();

  db.addAuditLog({ ip: requestIp(req),
    tenantId: tenantId,
    userId: req.user!.id,
    userName: req.user!.name,
    userRole: req.user!.role,
    action: 'CONFIG_WHATSAPP',
    entity: 'WhatsAppGateway',
    entityId: `wa-config-${scope.isGlobal ? 'global' : tenantId}`,
    details: `Atualizou configuração Atendo CRM ${scope.isGlobal ? 'global' : 'da empresa'}; credenciais armazenadas de forma criptografada`
  });

  res.json({
    success: true,
    config: safeWhatsAppConfig(newConfig, scope)
  });
});

async function handleWhatsAppStatus(req: AuthenticatedRequest, res: Response, rawTenantId?: unknown) {
  await db.waitForPersistence();
  const scope = getWhatsAppScope(req, rawTenantId);
  if (!scope) {
    return res.status(403).json({ error: 'Você não tem permissão para consultar o status WhatsApp desta empresa.' });
  }
  const config = scope.isGlobal ? db.globalWhatsAppConfig : dedicatedWhatsAppConfig(scope.tenantId);
  if (!config) {
    return res.json({ success: false, status: 'UNKNOWN', message: 'Esta empresa ainda não possui uma configuração Atendo CRM própria.', config: safeWhatsAppConfig({ baseUrl: '', token: '', provider: 'WHAZING', isActive: false, autoNotifyChecklist: false, autoNotifyFreightStatus: false }, scope) });
  }
  if (!config.baseUrl || !config.token) {
    const updated = updateWhatsAppConnectionState(scope.tenantId, {
      connectionStatus: 'UNKNOWN',
      lastStatusCheckedAt: new Date().toISOString(),
      lastConnectionError: 'API WhatsApp não configurada.'
    });
    await db.persistNow();
    return res.json({ success: false, status: updated.connectionStatus, message: 'API WhatsApp não configurada.', config: safeWhatsAppConfig(updated, scope) });
  }
  if (config.isActive === false) {
    return res.json({ success: true, status: 'DISCONNECTED', message: 'Integração WhatsApp desativada.', config: safeWhatsAppConfig({ ...config, connectionStatus: 'DISCONNECTED' }, scope) });
  }

  try {
    const result = await callWhatsAppGateway(config, '/statuschannel', { method: 'GET' });
    const qrCode = result.ok ? extractWhatsAppQrCode(result.data) : null;
    const pairingCode = result.ok ? extractWhatsAppPairingCode(result.data) : null;
    const status: WhatsAppConnectionStatus = result.ok
      ? (pairingCode ? 'PAIRING_CODE_AVAILABLE' : qrCode ? 'QR_AVAILABLE' : mapWhatsAppConnectionStatus(result.data))
      : 'ERROR';
    const updated = updateWhatsAppConnectionState(scope.tenantId, {
      connectionStatus: status,
      lastStatusCheckedAt: new Date().toISOString(),
      lastConnectionError: result.ok ? undefined : `Gateway retornou HTTP ${result.status}.`
    });
    await db.persistNow();
    if (!result.ok) {
      db.addErrorLog({ service: 'whatsapp-gateway', route: 'external-status-channel', method: 'GET', statusCode: result.status, event: 'WHATSAPP_STATUS_REJECTED', message: 'O gateway WhatsApp rejeitou a consulta de status.' });
    }
    return res.json({
      success: result.ok,
      status,
      message: result.ok
        ? (pairingCode ? 'Código de pareamento disponível.' : qrCode ? 'QR Code disponível.' : 'Status do canal consultado.')
        : 'Não foi possível consultar o status do canal.',
      ...(pairingCode ? { pairingCode } : {}),
      ...(qrCode ? { qrCode } : {}),
      config: safeWhatsAppConfig(updated, scope)
    });
  } catch {
    const updated = updateWhatsAppConnectionState(scope.tenantId, {
      connectionStatus: 'ERROR',
      lastStatusCheckedAt: new Date().toISOString(),
      lastConnectionError: 'Falha de comunicação com o gateway WhatsApp.'
    });
    await db.persistNow();
    db.addErrorLog({ service: 'whatsapp-gateway', route: 'external-status-channel', method: 'GET', event: 'WHATSAPP_STATUS_ERROR', message: 'Falha de comunicação com o gateway WhatsApp.' });
    return res.status(502).json({ success: false, status: 'ERROR', message: 'Falha de comunicação com o gateway WhatsApp.', config: safeWhatsAppConfig(updated, scope) });
  }
}

// 3. Read Atendo CRM channel status without exposing provider response or credentials
apiRouter.get('/integrations/whatsapp/status', async (req: AuthenticatedRequest, res: Response) => {
  return handleWhatsAppStatus(req, res, req.query.tenantId);
});

apiRouter.post('/integrations/whatsapp/status', async (req: AuthenticatedRequest, res: Response) => {
  return handleWhatsAppStatus(req, res, req.body?.tenantId ?? req.query.tenantId);
});

// 4. Request a temporary QR Code or pairing code from Atendo CRM; neither is persisted
apiRouter.post('/integrations/whatsapp/qr', async (req: AuthenticatedRequest, res: Response) => {
  await db.waitForPersistence();
  const scope = getWhatsAppScope(req, req.body?.tenantId);
  if (!scope) {
    return res.status(403).json({ error: 'Você não tem permissão para conectar o WhatsApp desta empresa.' });
  }
  const config = scope.isGlobal ? db.globalWhatsAppConfig : dedicatedWhatsAppConfig(scope.tenantId);
  if (!config) {
    return res.status(400).json({ error: 'Configure uma URL e um token próprios do Atendo CRM para esta empresa antes de solicitar o QR Code.' });
  }
  if (!config.baseUrl || !config.token) {
    return res.status(400).json({ error: 'Configure a URL e o token da API Atendo CRM antes de solicitar o QR Code.' });
  }
  if (config.isActive === false) {
    return res.status(409).json({ error: 'A integração WhatsApp está desativada para esta empresa.' });
  }

  try {
    const requestedPhone = typeof req.body?.phone === 'string' ? req.body.phone.trim() : '';
    const requestedNumber = requestedPhone ? formatPhoneForWhatsApp(requestedPhone) : null;
    if (requestedPhone && !requestedNumber) {
      return res.status(400).json({ error: 'O número informado para o pareamento é inválido.' });
    }
    const result = await callWhatsAppGateway(config, '/qrcode', {
      method: 'POST',
      body: JSON.stringify({ number: requestedNumber })
    });
    if (!result.ok) {
      db.addErrorLog({ service: 'whatsapp-gateway', route: 'external-qrcode', method: 'POST', statusCode: result.status, event: 'WHATSAPP_QR_REJECTED', message: 'O gateway WhatsApp rejeitou a solicitação de QR Code.' });
      return res.status(502).json({ success: false, error: 'O gateway WhatsApp não gerou o QR Code.' });
    }
    let qrCode = extractWhatsAppQrCode(result.data);
    let pairingCode = extractWhatsAppPairingCode(result.data);
    // Atendo CRM acknowledges POST /qrcode asynchronously (often HTTP 202). The
    // temporary value is normally exposed by GET /statuschannel.
    if (!qrCode && !pairingCode) {
      await new Promise(resolve => setTimeout(resolve, 350));
      const statusResult = await callWhatsAppGateway(config, '/statuschannel', { method: 'GET' });
      if (statusResult.ok) {
        qrCode = extractWhatsAppQrCode(statusResult.data);
        pairingCode = extractWhatsAppPairingCode(statusResult.data);
      }
    }
    const status: WhatsAppConnectionStatus = pairingCode ? 'PAIRING_CODE_AVAILABLE' : qrCode ? 'QR_AVAILABLE' : 'PENDING';
    const updated = updateWhatsAppConnectionState(scope.tenantId, {
      connectionStatus: status,
      lastStatusCheckedAt: new Date().toISOString(),
      lastConnectionError: undefined
    });
    await db.persistNow();
    return res.json({
      success: true,
      status,
      message: pairingCode
        ? 'Código de pareamento temporário gerado.'
        : qrCode
          ? 'QR Code temporário gerado.'
          : (result.status === 202 ? 'Solicitação aceita. Aguardando o canal retornar o código.' : 'Solicitação aceita. Consulte o status do canal para obter o código.'),
      ...(pairingCode ? { pairingCode } : {}),
      ...(qrCode ? { qrCode, expiresInSeconds: 60 } : {}),
      config: safeWhatsAppConfig(updated, scope)
    });
  } catch {
    db.addErrorLog({ service: 'whatsapp-gateway', route: 'external-qrcode', method: 'POST', event: 'WHATSAPP_QR_ERROR', message: 'Falha de comunicação com o gateway WhatsApp ao solicitar QR Code.' });
    return res.status(502).json({ success: false, error: 'Falha de comunicação com o gateway WhatsApp ao solicitar QR Code.' });
  }
});

// 5. Test WhatsApp Gateway Connection. It remains an explicit real-message operation.
apiRouter.post('/integrations/whatsapp/test', async (req: AuthenticatedRequest, res: Response) => {
  if (req.user?.role !== 'SUPER_ADMIN') {
    return res.status(403).json({ error: 'Permissão exclusiva do Super Admin do Atendo One.' });
  }

  const tenantId = getOperationalWhatsAppTenantId(req, req.body?.tenantId);
  if (tenantId === null) return res.status(403).json({ error: 'Empresa WhatsApp inválida para este usuário.' });
  const { phone, message, baseUrl, token } = req.body || {};
  const savedConfig = tenantId ? (db.whatsappConfigs.get(tenantId) || db.globalWhatsAppConfig) : db.globalWhatsAppConfig;

  const testConfig: WhatsAppConfig = {
    ...savedConfig,
    baseUrl: baseUrl ? validateWhatsAppBaseUrl(baseUrl) : savedConfig.baseUrl,
    token: token ? String(token).trim() : savedConfig.token
  };

  const targetPhone = phone || testConfig.defaultChannelNumber;
  if (!targetPhone) {
    return res.status(400).json({ error: 'Telefone de destino não configurado.' });
  }
  const testMessage = message || `Mensagem de teste de conexão do sistema Gestor. Horário: ${new Date().toLocaleTimeString('pt-BR')}`;

  const result = await sendToWhatsAppGateway(testConfig, {
    number: targetPhone,
    body: testMessage,
    externalKey: `test-${randomUUID()}`
  });

  const updated = updateWhatsAppConnectionState(tenantId, {
    lastTestedAt: new Date().toISOString(),
    lastTestStatus: result.success ? 'SUCCESS' : 'ERROR',
    lastTestMessage: result.message
  });
  await db.persistNow();

  db.addAuditLog({ ip: requestIp(req),
    tenantId,
    userId: req.user!.id,
    userName: req.user!.name,
    userRole: req.user!.role,
    action: 'TESTE_WHATSAPP',
    entity: 'WhatsAppGateway',
    entityId: `wa-test-${randomUUID()}`,
    details: `Teste de envio WhatsApp para número informado: ${result.success ? 'SUCESSO' : 'FALHA'}`
  });

  res.json({
    success: result.success,
    message: result.message,
    recipient: formatPhoneForWhatsApp(targetPhone),
    details: result.data || result.rawResponse
  });
});

// 6. Send Freight / Checklist WhatsApp Notification using the requesting company's channel
apiRouter.post('/integrations/whatsapp/notify', async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || !DIRECTORY_ADMIN_ROLES.includes(req.user.role) || isTestOrDemoUser(req.user)) return res.status(403).json({ error: 'Somente administradores reais podem disparar mensagens WhatsApp.' });
  const { phone, message, freightCode, templateType, externalKey, mediaUrl, useButtonApi, buttons, tenantId: requestedTenantId } = req.body || {};
  const tenantId = getOperationalWhatsAppTenantId(req, requestedTenantId);
  if (tenantId === null) return res.status(403).json({ error: 'Empresa WhatsApp inválida para este usuário.' });
  const config = resolveWhatsAppConfig(tenantId || undefined);

  if (!phone || !message) {
    return res.status(400).json({ error: 'Número de telefone e mensagem são obrigatórios para envio.' });
  }
  if (!consumeWhatsAppNotifyQuota(tenantId || 'global')) {
    return res.status(429).json({ error: `Limite diário de ${WHATSAPP_NOTIFY_DAILY_LIMIT_PER_TENANT} mensagens por empresa atingido. Tente novamente amanhã.` });
  }

  const cleanPhone = formatPhoneForWhatsApp(phone);
  const result = await sendToWhatsAppGateway(config, {
    number: cleanPhone,
    body: message,
    externalKey: externalKey || (freightCode ? `freight-${freightCode}` : `notify-${randomUUID()}`),
    mediaUrl,
    useButtonApi,
    buttons
  });

  db.addAuditLog({ ip: requestIp(req),
    tenantId,
    userId: req.user!.id,
    userName: req.user!.name,
    userRole: req.user!.role,
    action: 'DISPARO_WHATSAPP',
    entity: 'WhatsAppNotification',
    entityId: `wa-${randomUUID()}`,
    details: `Notificação Atendo CRM (${templateType || 'Geral'}) para o número informado: ${result.success ? 'SUCESSO' : 'FALHA'}`
  });

  res.json({
    success: result.success,
    messageId: `wa-msg-${randomUUID()}`,
    recipient: cleanPhone,
    status: result.success ? 'ENVIADO' : 'ERRO',
    sentAt: new Date().toISOString(),
    details: result.message
  });
});

// Get Form Responses
apiRouter.get('/forms/responses', (req: AuthenticatedRequest, res: Response) => {
  const { freightId, formId } = req.query;
  let responses = db.formResponses;

  if (req.user?.role !== 'SUPER_ADMIN') {
    responses = responses.filter(r => sameTenantId(r.tenantId, req.user?.tenantId));
  }
  if (req.user?.role === 'MOTORISTA') {
    responses = responses.filter(r => r.filledByUserId === req.user?.id || r.driverId === req.user?.driverId);
  }
  if (freightId) {
    responses = responses.filter(r => r.freightId === freightId);
  }
  if (formId) {
    responses = responses.filter(r => r.formId === formId);
  }

  res.json(responses);
});

// Get next sequential talão number (e.g. 001, 002, 003...)
apiRouter.get('/forms/next-talao', (req: AuthenticatedRequest, res: Response) => {
  const nextNumber = db.getNextTalaoNumber();
  res.json({ nextNumber });
});

// Dispatch Digital Checklist Receipt via Email and/or WhatsApp with Masked Data
apiRouter.post('/forms/send-dispatch', async (req: AuthenticatedRequest, res: Response) => {
  const {
    responseId,
    stage,
    talaoNumber,
    freightCode,
    recipientType,
    recipientName,
    recipientEmail,
    recipientPhone,
    maskedData,
    receiptText
  } = req.body;

  if (!req.user) return res.status(401).json({ error: 'Não autenticado.' });
  if (!responseId || typeof responseId !== 'string') return res.status(400).json({ error: 'responseId é obrigatório.' });
  const response = db.formResponses.find(item => item.id === responseId);
  if (!response) return res.status(404).json({ error: 'Resposta de formulário não encontrada.' });
  const responseFreight = response.freightId ? db.freights.find(item => item.id === response.freightId) : undefined;
  const canAccessResponse = req.user.role === 'SUPER_ADMIN'
    ? true
    : response.tenantId === req.user.tenantId && (req.user.role !== 'MOTORISTA' || response.filledByUserId === req.user.id || response.driverId === req.user.driverId);
  if (!canAccessResponse) return res.status(403).json({ error: 'Você não tem permissão para despachar esta resposta.' });
  if (responseFreight && responseFreight.tenantId !== response.tenantId) return res.status(409).json({ error: 'A resposta está vinculada a um frete inconsistente.' });

  const tenantId = response.tenantId;
  const cleanPhone = recipientPhone ? formatPhoneForWhatsApp(recipientPhone) : '';

  let emailStatus = 'NAO_INFORMADO';
  if (recipientEmail && recipientEmail.includes('@')) {
    emailStatus = 'ENVIADO';
    // Create system notification for email dispatch
    db.notifications.unshift({
      id: `notif-email-${randomUUID()}`,
      tenantId,
      userId: req.user!.id,
      title: `📧 Comprovante de Checklist #${talaoNumber || '001'} Enviado por E-mail`,
      message: `Comprovante da etapa [${stage || 'VISTORIA'}] transmitido com sucesso para ${recipientEmail} (${recipientName || 'Responsável'}).`,
      read: false,
      createdAt: new Date().toISOString(),
      type: 'STATUS_ATUALIZADO'
    });
  }

  // Generate standard WhatsApp share link if phone exists
  let whatsappLink = '';
  if (cleanPhone && receiptText) {
    whatsappLink = `https://api.whatsapp.com/send?phone=${cleanPhone}&text=${encodeURIComponent(receiptText)}`;
  } else if (receiptText) {
    whatsappLink = `https://api.whatsapp.com/send?text=${encodeURIComponent(receiptText)}`;
  }

  // Audit log
  db.addAuditLog({ ip: requestIp(req),
    tenantId,
    userId: req.user!.id,
    userName: req.user!.name,
    userRole: req.user!.role,
    action: 'DISPARO_COMPROVANTE_CHECKLIST',
    entity: 'ChecklistReceipt',
    entityId: responseId || `talao-${talaoNumber}`,
    details: `Disparo de comprovante do Talão Nº ${talaoNumber || '001'} (${stage || 'VISTORIA'}) para ${recipientName || 'Responsável'}. E-mail: ${recipientEmail || 'N/A'} [${emailStatus}], WhatsApp: ${cleanPhone || 'N/A'}`
  });

  res.json({
    success: true,
    emailStatus,
    recipientEmail: recipientEmail || null,
    recipientPhone: cleanPhone || null,
    whatsappLink,
    sentAt: new Date().toISOString()
  });
});

/* =========================================================================
   9. NOTIFICATIONS
   ========================================================================= */

apiRouter.get('/notifications', (req: AuthenticatedRequest, res: Response) => {
  if (!req.user) return res.status(401).json({ error: 'Não autenticado' });

  const userNotifs = db.notifications.filter(n => n.userId === req.user?.id && (req.user?.role === 'SUPER_ADMIN' || n.tenantId === req.user?.tenantId || n.tenantId === null));
  res.json(userNotifs);
});

apiRouter.put('/notifications/:id/read', (req: AuthenticatedRequest, res: Response) => {
  const notif = db.notifications.find(n => n.id === req.params.id && n.userId === req.user?.id && (req.user?.role === 'SUPER_ADMIN' || n.tenantId === req.user?.tenantId || n.tenantId === null));
  if (notif) {
    notif.read = true;
  }
  res.json({ success: true });
});

apiRouter.put('/notifications/mark-all-read', (req: AuthenticatedRequest, res: Response) => {
  db.notifications.forEach(n => {
    if (n.userId === req.user?.id && (req.user?.role === 'SUPER_ADMIN' || n.tenantId === req.user?.tenantId || n.tenantId === null)) {
      n.read = true;
    }
  });
  res.json({ success: true });
});

/* =========================================================================
   10. AUDIT LOGS
   ========================================================================= */

apiRouter.get('/error-logs', (req: AuthenticatedRequest, res: Response) => {
  if (req.user?.role !== 'SUPER_ADMIN') return res.status(403).json({ error: 'Apenas o Super Admin pode consultar o log de erros.' });
  const limit = Math.min(Math.max(Number(req.query.limit || 100), 1), 500);
  const event = String(req.query.event || '').trim();
  const status = Number(req.query.status || 0);
  const filtered = db.errorLogs.filter(log => (!event || log.event === event) && (!status || log.statusCode === status));
  res.json({ items: filtered.slice(0, limit), total: filtered.length });
});
apiRouter.delete('/error-logs', (req: AuthenticatedRequest, res: Response) => {
  if (req.user?.role !== 'SUPER_ADMIN') return res.status(403).json({ error: 'Apenas o Super Admin pode limpar o log de erros.' });
  const days = Math.min(Math.max(Number(req.body?.olderThanDays || 90), 1), 3650);
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  const before = db.errorLogs.length;
  db.errorLogs = db.errorLogs.filter(log => new Date(log.createdAt).getTime() >= cutoff);
  res.json({ success: true, removed: before - db.errorLogs.length });
});

apiRouter.get('/audit-logs', (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || req.user.role === 'MOTORISTA') return res.status(403).json({ error: 'O histórico de auditoria não está disponível para este perfil.' });
  if (req.user?.role === 'SUPER_ADMIN') {
    return res.json(db.auditLogs);
  }
  if (!req.user.tenantId) return res.status(403).json({ error: 'Empresa não identificada.' });
  const logs = db.auditLogs.filter(l => sameTenantId(l.tenantId, req.user!.tenantId));
  res.json(logs);
});

/* =========================================================================
   11. DASHBOARD STATS
   ========================================================================= */

apiRouter.get('/admin/metrics', (req: AuthenticatedRequest, res: Response) => {
  if (req.user?.role !== 'SUPER_ADMIN') return res.status(403).json({ error: 'Acesso restrito ao Super Administrador.' });
  const recentCutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
  return res.json({
    totalTenants: db.tenants.length,
    activeTenants: db.tenants.filter(tenant => tenant.status === 'ATIVA').length,
    totalUsers: db.users.length,
    recentProvisionings: db.tenants.filter(tenant => {
      const date = tenant.updatedAt || tenant.createdAt;
      return date ? new Date(date).getTime() >= recentCutoff : false;
    }).length
  });
});

apiRouter.get('/stats', (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || req.user.role === 'MOTORISTA') return res.status(403).json({ error: 'As métricas operacionais não estão disponíveis para este perfil.' });
  let freights = db.freights;
  let drivers = db.drivers;
  let vehicles = db.vehicles;
  let users = db.users;

  if (req.user?.role !== 'SUPER_ADMIN') {
    freights = freights.filter(f => sameTenantId(f.tenantId, req.user?.tenantId));
    drivers = req.user?.tenantId ? drivers.filter(d => driverApprovedForTenant(d.id, req.user!.tenantId!)) : [];
    vehicles = vehicles.filter(v => sameTenantId(v.tenantId, req.user?.tenantId));
    users = users.filter(u => sameTenantId(u.tenantId, req.user?.tenantId));
  }

  const availableFreights = freights.filter(f => ['PUBLICADO', 'DISPONIVEL'].includes(f.status)).length;
  const reservedFreights = freights.filter(f => f.status === 'RESERVADO').length;
  const inProgressFreights = freights.filter(f => ['EM_COLETA', 'COLETADO', 'EM_TRANSITO'].includes(f.status)).length;
  const completedFreights = freights.filter(f => ['ENTREGUE', 'FINALIZADO'].includes(f.status)).length;
  const cancelledFreights = freights.filter(f => f.status === 'CANCELADO').length;
  const totalFreightValue = freights.reduce((acc, f) => acc + (f.payment?.price || 0), 0);

  const activeDrivers = drivers.filter(d => d.status === 'DISPONIVEL' || d.status === 'EM_VIAGEM').length;

  res.json({
    totalFreights: freights.length,
    availableFreights,
    reservedFreights,
    inProgressFreights,
    completedFreights,
    cancelledFreights,
    totalFreightValue,
    totalDrivers: drivers.length,
    activeDrivers,
    totalVehicles: vehicles.length,
    totalUsers: users.length,
    recentFreights: freights.slice(0, 5),
    recentActivities: db.auditLogs.filter(l => req.user?.role === 'SUPER_ADMIN' || sameTenantId(l.tenantId, req.user?.tenantId)).slice(0, 8)
  });
});

/* =========================================================================
   12. DELETE ENDPOINTS
   ========================================================================= */

apiRouter.delete('/freights/:id', async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || isTestOrDemoUser(req.user) || !['SUPER_ADMIN', 'EMPRESA_SUPER_ADMIN', 'ADMIN'].includes(req.user.role)) {
    return res.status(403).json({ error: 'Somente administradores reais podem cancelar fretes.' });
  }
  const freight = db.freights.find(f => f.id === req.params.id);
  if (!freight) return res.status(404).json({ error: 'Frete não encontrado' });
  if (req.user?.role !== 'SUPER_ADMIN' && freight.tenantId !== req.user?.tenantId) {
    return res.status(403).json({ error: 'Acesso não autorizado. Este frete pertence a outra empresa.' });
  }
  const now = new Date().toISOString();
  freight.status = 'CANCELADO';
  freight.cancelledAt = now;
  freight.cancelReason = 'Cancelado pelo operador';
  freight.updatedAt = now;
  freight.statusHistory = freight.statusHistory || [];
  freight.statusHistory.push({ status: 'CANCELADO', timestamp: now, changedByUserId: req.user?.id || 'system', changedByName: req.user?.name || 'Sistema', notes: freight.cancelReason });
  db.addAuditLog({ ip: requestIp(req),
    tenantId: freight.tenantId,
    userId: req.user?.id || 'system',
    userName: req.user?.name || 'Sistema',
    userRole: req.user?.role || 'ADMIN',
    action: 'EXCLUIR_FRETE',
    entity: 'Freight',
    entityId: freight.id,
    details: `Frete ${freight.code} cancelado logicamente; histórico e registros operacionais preservados.`
  });
  await db.persistNow();
  res.json({ success: true, message: 'Frete cancelado e preservado no histórico.', freight });
});

apiRouter.delete('/drivers/:id', async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || !['SUPER_ADMIN', 'EMPRESA_SUPER_ADMIN', 'ADMIN'].includes(req.user.role) || isTestOrDemoUser(req.user)) return res.status(403).json({ error: 'Somente administradores reais podem desativar motoristas.' });
  const driver = db.drivers.find(d => d.id === req.params.id);
  if (!driver) return res.status(404).json({ error: 'Motorista não encontrado' });
  if (req.user?.role !== 'SUPER_ADMIN' && (!req.user?.tenantId || !driverApprovedForTenant(driver.id, req.user.tenantId))) {
    return res.status(403).json({ error: 'Acesso não autorizado. Somente vínculo aprovado permite desativar o motorista.' });
  }
  const now = new Date().toISOString();
  driver.status = 'INATIVO';
  for (const link of db.driverCompanyLinks.filter(item => item.driverId === driver.id)) {
    if (req.user?.role === 'SUPER_ADMIN' || link.tenantId === req.user?.tenantId) {
      link.status = 'BLOQUEADO'; link.updatedAt = now;
    }
  }
  db.addAuditLog({ ip: requestIp(req),
    tenantId: req.user?.role === 'SUPER_ADMIN' ? driver.tenantId : req.user?.tenantId,
    userId: req.user?.id || 'system',
    userName: req.user?.name || 'Sistema',
    userRole: req.user?.role || 'ADMIN',
    action: 'DESATIVAR_MOTORISTA',
    entity: 'Driver',
    entityId: driver.id,
    details: `Motorista ${driver.name} desativado sem apagar a identidade global ou o histórico.`
  });
  await db.persistNow();
  res.json({ success: true, message: 'Motorista desativado; cadastro global e histórico preservados.' });
});

apiRouter.delete('/forms/:id', async (req: AuthenticatedRequest, res: Response) => {
  if (!canManageTenantDirectory(req.user) || isTestOrDemoUser(req.user)) return res.status(403).json({ error: 'Somente administradores reais podem desativar formulários.' });
  const form = db.forms.find(item => item.id === req.params.id);
  if (!form) return res.status(404).json({ error: 'Formulário não encontrado' });
  if (req.user?.role !== 'SUPER_ADMIN' && form.tenantId !== req.user?.tenantId) {
    return res.status(403).json({ error: 'Acesso não autorizado. Este formulário pertence a outra empresa.' });
  }
  form.active = false;
  form.updatedAt = new Date().toISOString();
  db.addAuditLog({ ip: requestIp(req),
    tenantId: form.tenantId || undefined,
    userId: req.user?.id || 'system',
    userName: req.user?.name || 'Sistema',
    userRole: req.user?.role || 'ADMIN',
    action: 'DESATIVAR_FORMULARIO',
    entity: 'FormDefinition',
    entityId: form.id,
    details: `Formulário ${form.title} desativado sem apagar respostas ou histórico.`
  });
  await db.persistNow();
  res.json({ success: true, message: 'Formulário desativado; respostas e histórico preservados.' });
});

apiRouter.delete('/vehicles/:id', async (req: AuthenticatedRequest, res: Response) => {
  const vehicle = db.vehicles.find(v => v.id === req.params.id);
  if (!vehicle) return res.status(404).json({ error: 'Veículo não encontrado' });
  const isOwnDriverVehicle = req.user?.role === 'MOTORISTA' && req.user.driverId === vehicle.driverId;
  const isCompanyAdmin = canManageTenantDirectory(req.user) && (req.user?.role === 'SUPER_ADMIN' || sameTenantId(vehicle.tenantId, req.user?.tenantId));
  if (!isCompanyAdmin && !isOwnDriverVehicle) {
    return res.status(403).json({ error: 'Acesso não autorizado. Veículos de parceiros só podem ser desativados pelo próprio motorista ou pelo Super Admin.' });
  }
  vehicle.status = 'INATIVO';
  db.addAuditLog({ ip: requestIp(req),
    tenantId: vehicle.tenantId || req.user?.tenantId || undefined,
    userId: req.user?.id || 'system',
    userName: req.user?.name || 'Sistema',
    userRole: req.user?.role || 'ADMIN',
    action: 'DESATIVAR_VEICULO',
    entity: 'Vehicle',
    entityId: vehicle.id,
    details: `Veículo placa ${vehicle.plate} desativado sem apagar histórico.`
  });
  await db.persistNow();
  res.json({ success: true, message: 'Veículo desativado; histórico preservado.' });
});

// Web Push Notifications endpoints
apiRouter.get('/push/vapid-key', (req: AuthenticatedRequest, res: Response) => {
  res.json({ publicKey: publicVapidKey });
});

apiRouter.post('/mobile/push-token', async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || req.user.role !== 'MOTORISTA' || isTestOrDemoUser(req.user)) return res.status(403).json({ error: 'Somente motoristas reais podem registrar notificações.' });
  const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
  const platform = typeof req.body?.platform === 'string' ? req.body.platform.trim().slice(0, 20) : 'android';
  const isExpoToken = /^(?:ExponentPushToken|ExpoPushToken)\[[A-Za-z0-9_-]+\]$/.test(token);
  const isFcmToken = /^[A-Za-z0-9_:.-]{50,4096}$/.test(token) && !isExpoToken;
  if ((!isExpoToken && !isFcmToken) || (isExpoToken && token.length > 256)) return res.status(400).json({ error: 'Token de notificação inválido.' });
  const tokenKind = isExpoToken ? 'expo' : 'fcm';
  if (!(db as any).pushSubscriptions) (db as any).pushSubscriptions = [];
  const subs = (db as any).pushSubscriptions;
  const existing = subs.find((item: any) => item?.kind === tokenKind && item.token === token);
  if (existing && existing.userId !== req.user.id) return res.status(409).json({ error: 'Este dispositivo já está vinculado a outra conta.' });
  const record = { kind: tokenKind, token, platform, userId: req.user.id, tenantId: req.user.tenantId || '', updatedAt: new Date().toISOString() };
  if (existing) Object.assign(existing, record); else subs.push(record);
  await db.persistNow();
  return res.json({ success: true });
});

apiRouter.delete('/mobile/push-token', async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user) return res.status(401).json({ error: 'Sessão necessária para remover a notificação.' });
  const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
  const subs = (db as any).pushSubscriptions || [];
  const before = subs.length;
  (db as any).pushSubscriptions = subs.filter((item: any) => !((item?.kind === 'expo' || item?.kind === 'fcm') && item.userId === req.user!.id && (!token || item.token === token)));
  if ((db as any).pushSubscriptions.length !== before) await db.persistNow();
  return res.json({ success: true });
});

apiRouter.post('/push/subscribe', async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || isTestOrDemoUser(req.user)) return res.status(403).json({ error: 'Perfis de teste e demo não podem registrar notificações.' });
  const subscription = req.body;
  const endpoint = typeof subscription?.endpoint === 'string' ? subscription.endpoint.trim() : '';
  const keys = subscription?.keys;
  let endpointUrl: URL;
  try {
    endpointUrl = new URL(endpoint);
  } catch {
    return res.status(400).json({ error: 'Endpoint de subscription inválido.' });
  }
  if (endpointUrl.protocol !== 'https:' || endpoint.length > 2048 || !keys || typeof keys.p256dh !== 'string' || typeof keys.auth !== 'string' || keys.p256dh.length > 512 || keys.auth.length > 256 || !/^[A-Za-z0-9_-]+$/.test(keys.p256dh) || !/^[A-Za-z0-9_-]+$/.test(keys.auth)) {
    return res.status(400).json({ error: 'Subscription Web Push inválida.' });
  }
  if (await hostResolvesToPrivateAddress(endpointUrl.hostname)) {
    return res.status(400).json({ error: 'Subscription Web Push inválida.' });
  }

  if (!(db as any).pushSubscriptions) {
    (db as any).pushSubscriptions = [];
  }

  const subs = (db as any).pushSubscriptions;
  const existing = subs.find((item: any) => item.endpoint === endpoint);
  if (existing && existing.userId !== req.user.id) return res.status(409).json({ error: 'Este dispositivo já está vinculado a outra sessão.' });
  if (existing) {
    Object.assign(existing, {
      expirationTime: subscription.expirationTime === null ? null : undefined,
      keys: { p256dh: keys.p256dh, auth: keys.auth },
      userId: req.user.id,
      tenantId: req.user.tenantId,
      updatedAt: new Date().toISOString()
    });
    await db.persistNow();
  } else {
    subs.push({
      endpoint,
      expirationTime: subscription.expirationTime === null ? null : undefined,
      keys: { p256dh: keys.p256dh, auth: keys.auth },
      userId: req.user.id,
      tenantId: req.user.tenantId,
      createdAt: new Date().toISOString()
    });
    await db.persistNow();
  }

  res.json({ success: true, message: 'Push subscription registrada com sucesso' });
});

apiRouter.delete('/push/subscribe', async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user) return res.status(401).json({ error: 'Sessão necessária para remover a assinatura Push.' });
  const endpoint = typeof req.body?.endpoint === 'string' ? req.body.endpoint.trim() : '';
  const subs = (db as any).pushSubscriptions || [];
  const before = subs.length;
  (db as any).pushSubscriptions = subs.filter((item: any) => !(item.userId === req.user!.id && (!endpoint || item.endpoint === endpoint)));
  if ((db as any).pushSubscriptions.length !== before) await db.persistNow();
  return res.json({ success: true });
});

apiRouter.post('/push/test', async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user || isTestOrDemoUser(req.user)) return res.status(403).json({ error: 'Somente usuários reais podem testar as próprias notificações.' });
  if (!publicVapidKey || !privateVapidKey) return res.status(503).json({ error: 'Notificações Push não estão configuradas.' });
  try {
    const result = await sendPushNotificationToUsers([req.user], {
      title: 'Atendo One — Push ativado',
      body: 'Este é um teste individual. O PWA pode permanecer fechado para receber novos alertas.',
      url: '/freights',
      tag: `push-test-${req.user.id}`
    });
    if (result.sent === 0) return res.status(409).json({ error: 'Nenhuma assinatura Push ativa foi encontrada para esta conta. Ative o Push neste dispositivo primeiro.' });
    res.json({ success: true, message: 'Notificação de teste enviada para este dispositivo.' });
  } catch (err: any) {
    res.status(500).json({ error: 'Não foi possível enviar a notificação de teste.' });
  }
});

// Delivery ledger is visible only to the platform Super Admin and stores no recipient contact.
apiRouter.get('/notification-deliveries', (req: AuthenticatedRequest, res: Response) => {
  if (req.user?.role !== 'SUPER_ADMIN') return res.status(403).json({ error: 'Apenas o Super Admin pode consultar as entregas.' });
  const limit = Math.min(Math.max(Number(req.query.limit || 100), 1), 500);
  res.json(db.notificationDeliveries.slice(0, limit));
});

apiRouter.get('/tenant/email-config', async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user?.tenantId || !TENANT_ADMIN_ROLES.includes(req.user.role)) return res.status(403).json({ error: 'Somente o administrador da empresa pode consultar o SMTP.' });
  await db.waitForPersistence();
  const config = db.tenantEmailConfigs.get(req.user.tenantId);
  return res.json({ ...(config || {}), password: config?.password ? '********' : '' });
});

apiRouter.put('/tenant/email-config', async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user?.tenantId || !TENANT_ADMIN_ROLES.includes(req.user.role) || isTestOrDemoUser(req.user)) return res.status(403).json({ error: 'Somente o administrador real da empresa pode configurar o SMTP.' });
  const current: any = db.tenantEmailConfigs.get(req.user.tenantId) || {};
  const body = req.body || {};
  const password = body.password && body.password !== '********' ? String(body.password) : String(current.password || '');
  const config: any = { host: String(body.host || current.host || '').trim(), port: Number(body.port || current.port || 587), user: String(body.user || current.user || '').trim(), password, senderEmail: String(body.senderEmail || current.senderEmail || '').trim(), testEmail: String(body.testEmail || current.testEmail || '').trim(), isActive: body.isActive === undefined ? current.isActive !== false : Boolean(body.isActive) };
  if (!config.host || !config.user || !config.password) return res.status(400).json({ error: 'Servidor, usuário e senha SMTP são obrigatórios.' });
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) return res.status(400).json({ error: 'Porta SMTP inválida.' });
  if (await hostResolvesToPrivateAddress(config.host)) return res.status(400).json({ error: 'Servidor SMTP não pode apontar para rede local ou endereço privado.' });
  try { await db.persistTenantEmailSecret(req.user.tenantId, config); } catch (error: any) { return res.status(503).json({ error: error?.message || 'Não foi possível salvar o SMTP com segurança.' }); }
  db.tenantEmailConfigs.set(req.user.tenantId, config);
  await db.persistNow();
  db.addAuditLog({ ip: requestIp(req), tenantId: req.user.tenantId, userId: req.user.id, userName: req.user.name, userRole: req.user.role, action: 'CONFIG_SMTP_EMPRESA', entity: 'TenantEmailConfig', entityId: req.user.tenantId, details: 'Atualizou a configuração SMTP da empresa.' });
  return res.json({ success: true, config: { ...config, password: '********' } });
});

// Editable notification templates. System/error templates remain locked.
apiRouter.get('/saas/notification-templates', (req: AuthenticatedRequest, res: Response) => {
  if (req.user?.role !== 'SUPER_ADMIN') return res.status(403).json({ error: 'Apenas o Super Admin pode consultar os modelos de mensagens.' });
  res.json((db.saasGlobalConfig.notificationTemplates || []).map(safeNotificationTemplate));
});
apiRouter.put('/saas/notification-templates/:id', async (req: AuthenticatedRequest, res: Response) => {
  if (req.user?.role !== 'SUPER_ADMIN') return res.status(403).json({ error: 'Apenas o Super Admin pode editar os modelos de mensagens.' });
  if (isTestOrDemoUser(req.user)) return res.status(403).json({ error: 'Contas de teste não podem alterar mensagens ou configurações.' });
  const templates = db.saasGlobalConfig.notificationTemplates || [];
  const template = templates.find(item => item.id === req.params.id);
  if (!template) return res.status(404).json({ error: 'Modelo de mensagem não encontrado.' });
  if (template.systemLocked || template.editable === false || template.eventKey === 'ERRO_SISTEMA') return res.status(403).json({ error: 'Mensagens de erro do sistema são protegidas e não podem ser editadas.' });
  const body = req.body || {};
  const nextWhatsappBody = String(body.whatsappBody ?? template.whatsappBody).replace(/[<>]/g, '').trim().slice(0, 1000);
  if (template.eventKey === LOGIN_OTP_EVENT_KEY) {
    const referencedVariables = Array.from(nextWhatsappBody.matchAll(/\{([a-zA-Z0-9_]+)\}/g), match => match[1]);
    const hasRequiredVariables = LOGIN_OTP_REQUIRED_VARIABLES.every(variable => referencedVariables.includes(variable));
    const hasOnlyAllowedVariables = referencedVariables.every(variable => LOGIN_OTP_ALLOWED_VARIABLES.has(variable));
    if (!nextWhatsappBody || nextWhatsappBody.length > 500 || !hasRequiredVariables || !hasOnlyAllowedVariables) {
      return res.status(400).json({ error: 'O modelo de OTP deve conter {codigo} e {validadeMinutos} e usar apenas variáveis permitidas.' });
    }
  }
  template.label = String(body.label ?? template.label).trim().slice(0, 140);
  template.description = String(body.description ?? template.description).trim().slice(0, 500);
  template.enabled = body.enabled === undefined ? template.enabled : Boolean(body.enabled);
  template.channels = {
    email: body.channels?.email === undefined ? template.channels.email : Boolean(body.channels.email),
    whatsapp: body.channels?.whatsapp === undefined ? template.channels.whatsapp : Boolean(body.channels.whatsapp),
    inApp: body.channels?.inApp === undefined ? template.channels.inApp : Boolean(body.channels.inApp)
  };
  template.emailSubject = String(body.emailSubject ?? template.emailSubject).replace(/[<>]/g, '').trim().slice(0, 240);
  template.emailBody = sanitizeServerHtml(String(body.emailBody ?? template.emailBody).slice(0, 5000));
  if (template.eventKey === LOGIN_OTP_EVENT_KEY) {
    template.enabled = true;
    template.channels = { email: false, whatsapp: true, inApp: false };
  }
  template.whatsappBody = nextWhatsappBody;
  template.updatedAt = new Date().toISOString();
  await db.persistNow();
  res.json(template);
});

const getTenantReportOwner = (req: AuthenticatedRequest): Tenant | undefined => {
  if (!req.user?.tenantId) return undefined;
  return db.tenants.find(item => item.id === req.user!.tenantId);
};

const getEditableTenantReportOwner = (req: AuthenticatedRequest): Tenant | undefined => {
  if (!req.user || !['EMPRESA_SUPER_ADMIN', 'ADMIN'].includes(req.user.role)) return undefined;
  return getTenantReportOwner(req);
};

const reportTemplateText = (value: unknown, fallback: string, maxLength: number, allowEmpty = false): string => {
  const text = String(value ?? fallback).replace(/[<>]/g, '').replace(/[\r\n]+/g, ' ').trim();
  if (!text && allowEmpty) return '';
  return text.slice(0, maxLength);
};

const reportTemplateTypes = new Set<ReportTemplateType>(['EXPENSE', 'CHECKLIST']);

apiRouter.get('/tenant/report-templates', (req: AuthenticatedRequest, res: Response) => {
  const tenant = getTenantReportOwner(req);
  if (!tenant) return res.status(403).json({ error: 'A edição dos modelos exige perfil administrador da empresa.' });
  if (isTestOrDemoUser(req.user)) return res.status(403).json({ error: 'Contas de teste não podem acessar a edição de modelos.' });
  return res.json(db.getTenantReportTemplates(tenant.id));
});

apiRouter.put('/tenant/report-templates/:type', async (req: AuthenticatedRequest, res: Response) => {
  const tenant = getEditableTenantReportOwner(req);
  if (!tenant) return res.status(403).json({ error: 'A edição dos modelos exige perfil administrador da empresa.' });
  if (isTestOrDemoUser(req.user)) return res.status(403).json({ error: 'Contas de teste não podem alterar modelos de relatório.' });

  const type = String(req.params.type || '').toUpperCase() as ReportTemplateType;
  if (!reportTemplateTypes.has(type)) return res.status(400).json({ error: 'Tipo de relatório inválido.' });
  const current = db.getTenantReportTemplates(tenant.id).find(template => template.type === type);
  if (!current) return res.status(404).json({ error: 'Modelo de relatório não encontrado.' });

  const body = req.body || {};
  const nextInput: Omit<TenantReportTemplate, 'tenantId' | 'updatedAt' | 'source'> = {
    type,
    title: reportTemplateText(body.title, current.title, 140),
    subtitle: reportTemplateText(body.subtitle, current.subtitle, 240),
    approvalLabel: reportTemplateText(body.approvalLabel, current.approvalLabel, 140),
    signatureLabel: reportTemplateText(body.signatureLabel, current.signatureLabel, 140),
    notes: reportTemplateText(body.notes, current.notes, 500, true)
  };
  if (!nextInput.title || !nextInput.subtitle || !nextInput.approvalLabel || !nextInput.signatureLabel) {
    return res.status(400).json({ error: 'Título, subtítulo, aprovação e assinatura são obrigatórios.' });
  }

  const saved = db.saveTenantReportTemplate(tenant.id, nextInput);
  const actor = safeTenantNotificationAuditActor(req);
  db.addAuditLog({ ip: requestIp(req),
    tenantId: tenant.id,
    tenantName: tenant.name,
    userId: actor.id,
    userName: actor.name,
    userRole: actor.role,
    action: 'TENANT_REPORT_TEMPLATE_UPDATED',
    entity: 'TenantReportTemplate',
    entityId: type,
    details: `Modelo ${type} personalizado pela empresa; identidade legal e rodapé do SaaS permanecem obrigatórios; sessão assistida ${req.supportSession ? 'sim' : 'não'}.`
  });
  await db.persistNow();
  return res.json(saved);
});

const getEditableTenantNotificationOwner = (req: AuthenticatedRequest): Tenant | undefined => {
  if (!req.user || !['EMPRESA_SUPER_ADMIN', 'ADMIN'].includes(req.user.role) || !req.user.tenantId) return undefined;
  const tenant = db.tenants.find(item => item.id === req.user!.tenantId);
  return tenant;
};

const safeTenantNotificationAuditActor = (req: AuthenticatedRequest): User => {
  if (req.supportSession) return db.users.find(user => user.id === req.supportSession!.actorUserId) || req.user!;
  return req.user!;
};

apiRouter.get('/tenant/notification-templates', (req: AuthenticatedRequest, res: Response) => {
  const tenant = getEditableTenantNotificationOwner(req);
  if (!tenant) return res.status(403).json({ error: 'Somente administradores da empresa podem consultar suas mensagens.' });
  return res.json(notificationTemplatesForTenant(tenant.id));
});

apiRouter.put('/tenant/notification-templates/:id', async (req: AuthenticatedRequest, res: Response) => {
  const tenant = getEditableTenantNotificationOwner(req);
  if (!tenant) return res.status(403).json({ error: 'Somente administradores da empresa podem editar suas mensagens.' });
  if (isTestOrDemoUser(req.user)) return res.status(403).json({ error: 'Contas de teste não podem alterar mensagens ou configurações.' });

  const globalTemplate = (db.saasGlobalConfig.notificationTemplates || []).find(item => item.id === req.params.id);
  if (!globalTemplate) return res.status(404).json({ error: 'Modelo de mensagem não encontrado.' });
  if (globalTemplate.systemLocked || globalTemplate.editable === false || globalTemplate.eventKey === 'ERRO_SISTEMA') {
    return res.status(403).json({ error: 'Este modelo é protegido e não pode ser personalizado pela empresa.' });
  }

  const body = req.body || {};
  const emailSubject = String(body.emailSubject ?? globalTemplate.emailSubject).trim();
  const emailBody = String(body.emailBody ?? globalTemplate.emailBody);
  const whatsappBody = String(body.whatsappBody ?? globalTemplate.whatsappBody).trim();
  const allowedVariables = globalTemplate.eventKey === LOGIN_OTP_EVENT_KEY
    ? Array.from(LOGIN_OTP_ALLOWED_VARIABLES)
    : [...globalTemplate.variables, 'nomePlataforma', 'nomeEmpresa', 'razaoSocial', 'cnpjEmpresa', 'emailEmpresa', 'telefoneEmpresa', 'cidadeEmpresa', 'estadoEmpresa'];
  const allTextSafe = notificationTemplateTextIsSafe(emailSubject, allowedVariables)
    && notificationTemplateTextIsSafe(emailBody, allowedVariables)
    && notificationTemplateTextIsSafe(whatsappBody, allowedVariables);
  const hasOtpVariables = globalTemplate.eventKey !== LOGIN_OTP_EVENT_KEY
    || LOGIN_OTP_REQUIRED_VARIABLES.every(variable => whatsappBody.includes(`{${variable}}`));
  if (!allTextSafe || !hasOtpVariables) {
    return res.status(400).json({ error: globalTemplate.eventKey === LOGIN_OTP_EVENT_KEY
      ? 'O modelo de OTP deve conter {codigo} e {validadeMinutos} e usar apenas variáveis permitidas.'
      : 'O modelo contém texto vazio, variável não permitida ou excede o limite de segurança.' });
  }

  const currentOverrides = db.tenantNotificationTemplates.get(tenant.id) || [];
  const nextTemplate: NotificationTemplate = {
    ...globalTemplate,
    label: String(body.label ?? globalTemplate.label).trim().slice(0, 140),
    description: String(body.description ?? globalTemplate.description).trim().slice(0, 500),
    enabled: globalTemplate.enabled,
    editable: true,
    channels: globalTemplate.eventKey === LOGIN_OTP_EVENT_KEY
      ? { email: false, whatsapp: true, inApp: false }
      : { ...globalTemplate.channels },
    emailSubject,
    emailBody,
    whatsappBody,
    variables: [...globalTemplate.variables],
    updatedAt: new Date().toISOString(),
    source: 'TENANT'
  };
  const nextOverrides = [...currentOverrides.filter(item => item.id !== globalTemplate.id), nextTemplate];
  db.tenantNotificationTemplates.set(tenant.id, nextOverrides);
  const actor = safeTenantNotificationAuditActor(req);
  db.addAuditLog({ ip: requestIp(req),
    tenantId: tenant.id,
    tenantName: tenant.name,
    userId: actor.id,
    userName: actor.name,
    userRole: actor.role,
    action: 'TENANT_NOTIFICATION_TEMPLATE_UPDATED',
    entity: 'NotificationTemplate',
    entityId: globalTemplate.id,
    details: `Modelo ${globalTemplate.eventKey} personalizado pela empresa; sessão assistida ${req.supportSession ? 'sim' : 'não'}.`
  });
  await db.persistNow();
  return res.json(nextTemplate);
});

// SaaS Global Configuration Endpoints
const safeConfigText = (value: unknown, maxLength = 500): string => typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
const safeConfigNumber = (value: unknown, fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER): number => {
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
};

const safePublicUrl = (value: unknown): string => {
  const candidate = safeConfigText(value, 2048);
  if (!candidate) return '';
  if (candidate.startsWith('/') && !candidate.startsWith('//')) return candidate;
  try {
    const parsed = new URL(candidate);
    return parsed.protocol === 'https:' ? parsed.toString() : '';
  } catch {
    return '';
  }
};

const safeSeoConfig = (seo: any) => seo ? {
  siteName: safeConfigText(seo.siteName),
  title: safeConfigText(seo.title),
  description: safeConfigText(seo.description, 2000),
  keywords: safeConfigText(seo.keywords, 1000),
  canonicalUrl: safePublicUrl(seo.canonicalUrl),
  ogImageUrl: safePublicUrl(seo.ogImageUrl) || undefined,
  locale: /^[a-z]{2}(?:-[A-Z]{2})?$/.test(String(seo.locale || '')) ? String(seo.locale) : 'pt-BR',
  allowIndexing: Boolean(seo.allowIndexing)
} : undefined;

const safeLayoutConfig = (layout: any) => layout ? {
  primaryColor: /^#[0-9a-fA-F]{6}$/.test(String(layout.primaryColor || '')) ? layout.primaryColor : '#059669',
  borderRadius: ['none', 'sm', 'md', 'lg', 'xl', '2xl'].includes(layout.borderRadius) ? layout.borderRadius : 'xl',
  fontFamily: ['sans', 'serif', 'mono', 'display'].includes(layout.fontFamily) ? layout.fontFamily : 'sans',
  navbarStyle: ['dark', 'light', 'colored'].includes(layout.navbarStyle) ? layout.navbarStyle : 'dark',
  logoText: safeConfigText(layout.logoText),
  logoImageUrl: safePublicUrl(layout.logoImageUrl) || undefined,
  faviconUrl: safePublicUrl(layout.faviconUrl) || undefined,
  appIconUrl: safePublicUrl(layout.appIconUrl) || undefined,
  homeHeroImageUrl: safePublicUrl(layout.homeHeroImageUrl) || undefined,
  browserTabTitle: safeConfigText(layout.browserTabTitle),
  footerText: safeConfigText(layout.footerText, 1000),
  systemBackground: ['minimal', 'warm', 'slate'].includes(layout.systemBackground) ? layout.systemBackground : 'minimal',
  homeBadgeText: safeConfigText(layout.homeBadgeText),
  homeTitle: safeConfigText(layout.homeTitle),
  homeTitleAccent: safeConfigText(layout.homeTitleAccent),
  homeSubtitle: safeConfigText(layout.homeSubtitle, 2000)
} : undefined;

const safeFormField = (field: any) => field && typeof field.id === 'string' ? {
  id: safeConfigText(field.id, 80),
  originalLabel: safeConfigText(field.originalLabel, 200),
  label: safeConfigText(field.label, 200),
  placeholder: safeConfigText(field.placeholder, 500),
  enabled: Boolean(field.enabled),
  required: Boolean(field.required)
} : null;

const safeFormFieldsConfig = (fields: any) => fields ? {
  userForm: Array.isArray(fields.userForm) ? fields.userForm.map(safeFormField).filter(Boolean) : [],
  freightForm: Array.isArray(fields.freightForm) ? fields.freightForm.map(safeFormField).filter(Boolean) : [],
  driverForm: Array.isArray(fields.driverForm) ? fields.driverForm.map(safeFormField).filter(Boolean) : [],
  expenseForm: Array.isArray(fields.expenseForm) ? fields.expenseForm.map(safeFormField).filter(Boolean) : []
} : undefined;

const safeNotificationTemplate = (template: any) => template && typeof template.id === 'string' ? {
  id: safeConfigText(template.id, 120),
  eventKey: safeConfigText(template.eventKey, 120),
  label: safeConfigText(template.label, 140),
  description: safeConfigText(template.description, 500),
  category: template.category,
  enabled: Boolean(template.enabled),
  editable: Boolean(template.editable),
  systemLocked: Boolean(template.systemLocked),
  channels: {
    email: Boolean(template.channels?.email),
    whatsapp: Boolean(template.channels?.whatsapp),
    inApp: Boolean(template.channels?.inApp)
  },
  emailSubject: safeConfigText(template.emailSubject, 240).replace(/[<>]/g, ''),
  emailBody: sanitizeServerHtml(String(template.emailBody || '').slice(0, 5000)),
  whatsappBody: safeConfigText(template.whatsappBody, 1000).replace(/[<>]/g, ''),
  variables: Array.isArray(template.variables) ? template.variables.filter((value: unknown) => /^[a-zA-Z0-9_]{1,80}$/.test(String(value))).slice(0, 50) : [],
  updatedAt: safeConfigText(template.updatedAt, 64),
  source: template.source === 'TENANT' ? 'TENANT' : 'GLOBAL'
} : null;

const safePlanConfig = (plan: any) => plan && typeof plan.id === 'string' ? {
  id: plan.id,
  name: safeConfigText(plan.name, 200),
  price: safeConfigNumber(plan.price, 0, 0, 100000000),
  maxFreightsMonthly: safeConfigNumber(plan.maxFreightsMonthly, 0, 0, 100000000),
  maxUsers: safeConfigNumber(plan.maxUsers, 0, 0, 1000000),
  maxDrivers: safeConfigNumber(plan.maxDrivers, 0, 0, 1000000),
  isActive: Boolean(plan.isActive),
  ownWhatsAppIncluded: Boolean(plan.ownWhatsAppIncluded)
} : null;

const safeNotificationModule = (module: any) => module ? {
  enabled: Boolean(module.enabled),
  freePlanName: safeConfigText(module.freePlanName, 200),
  freePlanDescription: safeConfigText(module.freePlanDescription, 1000),
  ownNumberPlanName: safeConfigText(module.ownNumberPlanName, 200),
  ownNumberPlanDescription: safeConfigText(module.ownNumberPlanDescription, 1000),
  ownNumberMonthlyPrice: safeConfigNumber(module.ownNumberMonthlyPrice, 0, 0, 100000000),
  assistedActivationPrice: safeConfigNumber(module.assistedActivationPrice, 0, 0, 100000000),
  extraNumberMonthlyPrice: safeConfigNumber(module.extraNumberMonthlyPrice, 0, 0, 100000000),
  includedMessagesMonthly: safeConfigNumber(module.includedMessagesMonthly, 1000, 0, 100000000),
  extraMessagePrice: safeConfigNumber(module.extraMessagePrice, 0.10, 0, 1000)
} : undefined;

const exposeSafeSaaSConfig = (config: any) => ({
  systemName: safeConfigText(config.systemName, 200),
  supportPhone: safeConfigText(config.supportPhone, 40),
  supportEmail: safeConfigText(config.supportEmail, 254),
  defaultCommissionPercent: safeConfigNumber(config.defaultCommissionPercent, 0, 0, 100),
  requireChecklistPhotos: Boolean(config.requireChecklistPhotos),
  minDriverAge: safeConfigNumber(config.minDriverAge, 18, 0, 120),
  otpExpirationMinutes: safeConfigNumber(config.otpExpirationMinutes, 5, 1, 60),
  allowSelfRegistration: Boolean(config.allowSelfRegistration),
  pricingVersion: safeConfigText(config.pricingVersion, 40),
  showDemoSwitcher: Boolean(config.showDemoSwitcher),
  plans: Array.isArray(config.plans) ? config.plans.map(safePlanConfig).filter(Boolean) : [],
  layout: safeLayoutConfig(config.layout),
  formFields: safeFormFieldsConfig(config.formFields),
  emailConfig: config.emailConfig ? {
    host: safeConfigText(config.emailConfig.host, 255),
    port: safeConfigNumber(config.emailConfig.port, 587, 1, 65535),
    user: safeConfigText(config.emailConfig.user, 254),
    password: config.emailConfig.password ? '********' : '',
    senderEmail: safeConfigText(config.emailConfig.senderEmail, 254),
    testEmail: safeConfigText(config.emailConfig.testEmail, 254),
    isActive: Boolean(config.emailConfig.isActive)
  } : undefined,
  databaseConfig: config.databaseConfig ? {
    enabled: Boolean(config.databaseConfig.enabled),
    dbType: ['postgres', 'mysql', 'sqlite'].includes(config.databaseConfig.dbType) ? config.databaseConfig.dbType : 'postgres',
    host: safeConfigText(config.databaseConfig.host, 255),
    port: safeConfigNumber(config.databaseConfig.port, 5432, 1, 65535),
    database: safeConfigText(config.databaseConfig.database, 255),
    username: safeConfigText(config.databaseConfig.username, 255),
    password: config.databaseConfig.password ? '********' : '',
    ssl: Boolean(config.databaseConfig.ssl),
    poolMax: safeConfigNumber(config.databaseConfig.poolMax, 10, 1, 1000),
    autoMigrate: Boolean(config.databaseConfig.autoMigrate),
    connectionStatus: config.databaseConfig.connectionStatus,
    lastTestedAt: safeConfigText(config.databaseConfig.lastTestedAt, 64)
  } : undefined,
  imageCompression: config.imageCompression ? {
    enabled: Boolean(config.imageCompression.enabled),
    maxWidth: safeConfigNumber(config.imageCompression.maxWidth, 1920, 1, 10000),
    maxHeight: safeConfigNumber(config.imageCompression.maxHeight, 1080, 1, 10000),
    quality: safeConfigNumber(config.imageCompression.quality, 0.8, 0.1, 1),
    format: ['image/jpeg', 'image/webp', 'image/png'].includes(config.imageCompression.format) ? config.imageCompression.format : 'image/webp',
    autoCompressDocuments: Boolean(config.imageCompression.autoCompressDocuments),
    maxFileSizeKB: safeConfigNumber(config.imageCompression.maxFileSizeKB, 10240, 1, 102400)
  } : undefined,
  mapboxConfig: config.mapboxConfig ? {
    enabled: Boolean(config.mapboxConfig.enabled),
    apiKey: config.mapboxConfig.apiKey ? '********' : '',
    defaultZoom: safeConfigNumber(config.mapboxConfig.defaultZoom, 7, 0, 24),
    defaultStyle: config.mapboxConfig.defaultStyle,
    enableLiveTracking: Boolean(config.mapboxConfig.enableLiveTracking),
    updateIntervalSeconds: safeConfigNumber(config.mapboxConfig.updateIntervalSeconds, 15, 1, 3600)
  } : undefined,
  asaasConfig: config.asaasConfig ? {
    enabled: Boolean(config.asaasConfig.enabled),
    environment: config.asaasConfig.environment === 'production' ? 'production' : 'sandbox',
    apiKey: config.asaasConfig.apiKey ? '********' : '',
    webhookToken: config.asaasConfig.webhookToken ? '********' : '',
    webhookUrl: safePublicUrl(config.asaasConfig.webhookUrl) || undefined
  } : undefined,
  notificationModule: safeNotificationModule(config.notificationModule),
  backupNotifications: safeBackupNotifications(),
  seo: safeSeoConfig(config.seo),
  notificationTemplates: Array.isArray(config.notificationTemplates) ? config.notificationTemplates.map(safeNotificationTemplate).filter(Boolean) : []
});

// Visitors need only public branding, registration, SEO and published pricing.
// Operational integrations, form rules and editable notification bodies remain authenticated-only.
const exposePublicSaaSConfig = (config: any) => ({
  systemName: safeConfigText(config.systemName, 200),
  supportPhone: safeConfigText(config.supportPhone, 40),
  supportEmail: safeConfigText(config.supportEmail, 254),
  allowSelfRegistration: Boolean(config.allowSelfRegistration),
  showDemoSwitcher: Boolean(config.showDemoSwitcher),
  plans: Array.isArray(config.plans) ? config.plans.map(safePlanConfig).filter((plan: any) => plan?.isActive) : [],
  notificationModule: safeNotificationModule(config.notificationModule),
  layout: safeLayoutConfig(config.layout),
  formFields: safeFormFieldsConfig(config.formFields),
  seo: safeSeoConfig(config.seo)
});

const AD_BANNER_FORMATS = new Set<AdBannerFormat>(['STRIP', 'CARD', 'SIDEBAR', 'MODAL']);
const AD_BANNER_PLACEMENTS = new Set<AdBannerPlacement>(['HOME', 'FREIGHTS', 'OPERATIONS', 'DRIVER_PORTAL', 'DASHBOARD']);
const AD_BANNER_ROLES = new Set<UserRole>(['SUPER_ADMIN', 'EMPRESA_SUPER_ADMIN', 'ADMIN', 'SUPERVISOR', 'USUARIO', 'MOTORISTA']);

function safeBannerUrl(value: unknown, required = false): string | undefined {
  const raw = String(value ?? '').trim().slice(0, 2000);
  if (!raw) return required ? undefined : undefined;
  if (raw.startsWith('/') && !raw.startsWith('//')) return raw;
  try {
    const parsed = new URL(raw);
    return ['https:', 'http:'].includes(parsed.protocol) ? parsed.toString() : undefined;
  } catch {
    return undefined;
  }
}

function bannerDate(value: unknown): string | undefined {
  const raw = String(value ?? '').trim();
  if (!raw) return undefined;
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function normalizeBannerInput(input: any, current?: AdBanner): AdBanner | null {
  const title = String(input?.title ?? current?.title ?? '').trim().slice(0, 120);
  const imageUrl = safeBannerUrl(input?.imageUrl ?? current?.imageUrl, true);
  const linkUrl = safeBannerUrl(input?.linkUrl ?? current?.linkUrl);
  const format = String(input?.format ?? current?.format ?? 'CARD').trim() as AdBannerFormat;
  const rawPlacements: string[] = (Array.isArray(input?.placements) ? input.placements : current?.placements || []).map((item: unknown) => String(item).trim());
  const rawRoles: string[] = (Array.isArray(input?.targetRoles) ? input.targetRoles : current?.targetRoles || []).map((item: unknown) => String(item).trim());
  const placements: AdBannerPlacement[] = Array.from(new Set(rawPlacements)).filter((item): item is AdBannerPlacement => AD_BANNER_PLACEMENTS.has(item as AdBannerPlacement));
  const targetRoles: UserRole[] = Array.from(new Set(rawRoles)).filter((item): item is UserRole => AD_BANNER_ROLES.has(item as UserRole));
  const targetTenantIds: string[] = Array.from(new Set((Array.isArray(input?.targetTenantIds) ? input.targetTenantIds : current?.targetTenantIds || []).map((item: unknown) => String(item).trim()).filter(Boolean) as string[])).slice(0, 200);
  const targetUserIds: string[] = Array.from(new Set((Array.isArray(input?.targetUserIds) ? input.targetUserIds : current?.targetUserIds || []).map((item: unknown) => String(item).trim()).filter(Boolean) as string[])).slice(0, 500);
  const startsAt = bannerDate(input?.startsAt ?? current?.startsAt);
  const endsAt = bannerDate(input?.endsAt ?? current?.endsAt);
  const priority = Number(input?.priority ?? current?.priority ?? 0);
  if (!title || !imageUrl || !AD_BANNER_FORMATS.has(format) || placements.length === 0 || !Number.isInteger(priority) || priority < 0 || priority > 999) return null;
  if (endsAt && startsAt && new Date(endsAt).getTime() < new Date(startsAt).getTime()) return null;
  return {
    id: current?.id || randomUUID(),
    title,
    imageUrl,
    ...(linkUrl ? { linkUrl } : {}),
    openInNewTab: input?.openInNewTab === undefined ? Boolean(current?.openInNewTab) : input.openInNewTab === true,
    format,
    placements,
    targetRoles,
    targetTenantIds,
    targetUserIds,
    isActive: input?.isActive === undefined ? current?.isActive !== false : input.isActive === true,
    ...(startsAt ? { startsAt } : {}),
    ...(endsAt ? { endsAt } : {}),
    priority,
    createdAt: current?.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
}

function bannerIsVisibleToUser(banner: AdBanner, user: User, placement?: AdBannerPlacement): boolean {
  const now = Date.now();
  if (!banner.isActive || (placement && !banner.placements.includes(placement))) return false;
  if (banner.startsAt && new Date(banner.startsAt).getTime() > now) return false;
  if (banner.endsAt && new Date(banner.endsAt).getTime() < now) return false;
  if (banner.targetRoles.length > 0 && !banner.targetRoles.includes(user.role)) return false;
  if (banner.targetTenantIds.length > 0 && (!user.tenantId || !banner.targetTenantIds.includes(user.tenantId))) return false;
  if (banner.targetUserIds.length > 0 && !banner.targetUserIds.includes(user.id)) return false;
  return true;
}

function publicBanner(banner: AdBanner) {
  return {
    id: banner.id,
    title: banner.title,
    imageUrl: banner.imageUrl,
    linkUrl: banner.linkUrl,
    openInNewTab: banner.openInNewTab,
    format: banner.format,
    placements: banner.placements,
    priority: banner.priority
  };
}

apiRouter.get('/ad-banners/visible', (req: AuthenticatedRequest, res: Response) => {
  if (!req.user) return res.status(401).json({ error: 'Não autenticado.' });
  const placement = String(req.query.placement || '').trim() as AdBannerPlacement;
  const banners = (db.saasGlobalConfig.adBanners || [])
    .filter(banner => bannerIsVisibleToUser(banner, req.user!, AD_BANNER_PLACEMENTS.has(placement) ? placement : undefined))
    .sort((a, b) => b.priority - a.priority || a.createdAt.localeCompare(b.createdAt))
    .map(publicBanner);
  return res.json(banners);
});

apiRouter.get('/saas/ad-banners', (req: AuthenticatedRequest, res: Response) => {
  if (req.user?.role !== 'SUPER_ADMIN' || isTestOrDemoUser(req.user)) return res.status(403).json({ error: 'Acesso restrito ao Super Administrador.' });
  return res.json(db.saasGlobalConfig.adBanners || []);
});

apiRouter.post('/saas/ad-banners', async (req: AuthenticatedRequest, res: Response) => {
  if (req.user?.role !== 'SUPER_ADMIN' || isTestOrDemoUser(req.user)) return res.status(403).json({ error: 'Acesso restrito ao Super Administrador.' });
  const banner = normalizeBannerInput(req.body);
  if (!banner) return res.status(400).json({ error: 'Preencha título, imagem, formato e pelo menos um local de exibição válidos.' });
  if (banner.targetTenantIds.some(id => !db.tenants.some(tenant => tenant.id === id)) || banner.targetUserIds.some(id => !db.users.some(user => user.id === id))) {
    return res.status(400).json({ error: 'A segmentação selecionada contém uma empresa ou usuário inválido.' });
  }
  db.saasGlobalConfig.adBanners = [...(db.saasGlobalConfig.adBanners || []), banner];
  db.addAuditLog({ ip: requestIp(req), tenantId: undefined, userId: req.user.id, userName: req.user.name, userRole: req.user.role, action: 'AD_BANNER_CREATED', entity: 'AdBanner', entityId: banner.id, details: `Banner ${banner.title} criado.` });
  await db.persistNow();
  return res.status(201).json(banner);
});

apiRouter.put('/saas/ad-banners/:id', async (req: AuthenticatedRequest, res: Response) => {
  if (req.user?.role !== 'SUPER_ADMIN' || isTestOrDemoUser(req.user)) return res.status(403).json({ error: 'Acesso restrito ao Super Administrador.' });
  const current = (db.saasGlobalConfig.adBanners || []).find(item => item.id === req.params.id);
  if (!current) return res.status(404).json({ error: 'Banner não encontrado.' });
  const banner = normalizeBannerInput(req.body, current);
  if (!banner) return res.status(400).json({ error: 'Os dados do banner são inválidos.' });
  if (banner.targetTenantIds.some(id => !db.tenants.some(tenant => tenant.id === id)) || banner.targetUserIds.some(id => !db.users.some(user => user.id === id))) {
    return res.status(400).json({ error: 'A segmentação selecionada contém uma empresa ou usuário inválido.' });
  }
  db.saasGlobalConfig.adBanners = (db.saasGlobalConfig.adBanners || []).map(item => item.id === current.id ? banner : item);
  db.addAuditLog({ ip: requestIp(req), tenantId: undefined, userId: req.user.id, userName: req.user.name, userRole: req.user.role, action: 'AD_BANNER_UPDATED', entity: 'AdBanner', entityId: banner.id, details: `Banner ${banner.title} atualizado.` });
  await db.persistNow();
  return res.json(banner);
});

apiRouter.delete('/saas/ad-banners/:id', async (req: AuthenticatedRequest, res: Response) => {
  if (req.user?.role !== 'SUPER_ADMIN' || isTestOrDemoUser(req.user)) return res.status(403).json({ error: 'Acesso restrito ao Super Administrador.' });
  const before = db.saasGlobalConfig.adBanners || [];
  const found = before.find(item => item.id === req.params.id);
  if (!found) return res.status(404).json({ error: 'Banner não encontrado.' });
  db.saasGlobalConfig.adBanners = before.filter(item => item.id !== found.id);
  db.addAuditLog({ ip: requestIp(req), tenantId: undefined, userId: req.user.id, userName: req.user.name, userRole: req.user.role, action: 'AD_BANNER_DELETED', entity: 'AdBanner', entityId: found.id, details: `Banner ${found.title} removido.` });
  await db.persistNow();
  return res.json({ success: true });
});

apiRouter.get('/saas/config', (req: AuthenticatedRequest, res: Response) => {
  res.setHeader('Cache-Control', req.user?.role === 'SUPER_ADMIN' ? 'no-store' : 'public, max-age=300');
  res.json(req.user?.role === 'SUPER_ADMIN' ? exposeSafeSaaSConfig(db.saasGlobalConfig) : exposePublicSaaSConfig(db.saasGlobalConfig));
});
apiRouter.post('/saas/config', async (req: AuthenticatedRequest, res: Response) => {
  if (req.user?.role !== 'SUPER_ADMIN') {
    return res.status(403).json({ error: 'Permissão insuficiente para alterar configurações globais do SaaS.' });
  }
  if (isTestOrDemoUser(req.user)) {
    return res.status(403).json({ error: 'Perfis criados para teste não possuem permissão para editar ou salvar informações e configurações do sistema.' });
  }
  const newConfig = req.body;
  if (!newConfig) {
    return res.status(400).json({ error: 'Configuração inválida.' });
  }
  const existing = db.saasGlobalConfig;
  const keepSecret = (incoming: any, current: any, field: string) => {
    if (!incoming) return current;
    const value = incoming[field];
    return value === '********' || value === '' || value === undefined ? (current?.[field] || '') : value;
  };
  const emailConfig = newConfig.emailConfig
    ? { ...newConfig.emailConfig, password: keepSecret(newConfig.emailConfig, existing.emailConfig, 'password') }
    : existing.emailConfig;
  const databaseConfig = newConfig.databaseConfig
    ? { ...newConfig.databaseConfig, password: keepSecret(newConfig.databaseConfig, existing.databaseConfig, 'password') }
    : existing.databaseConfig;
  const mapboxConfig = newConfig.mapboxConfig
    ? { ...newConfig.mapboxConfig, apiKey: keepSecret(newConfig.mapboxConfig, existing.mapboxConfig, 'apiKey') }
    : existing.mapboxConfig;
  const asaasConfig = newConfig.asaasConfig
    ? {
        ...newConfig.asaasConfig,
        apiKey: keepSecret(newConfig.asaasConfig, existing.asaasConfig, 'apiKey'),
        webhookToken: keepSecret(newConfig.asaasConfig, existing.asaasConfig, 'webhookToken')
      }
    : existing.asaasConfig;
  let backupNotifications = existing.backupNotifications || defaultBackupNotificationConfig();
  if (newConfig.backupNotifications) {
    try {
      backupNotifications = backupNotificationConfigFromInput(newConfig.backupNotifications, backupNotifications);
    } catch (error: any) {
      return res.status(400).json({ error: error?.message || 'Alertas de backup inválidos.' });
    }
  }
  if (emailConfig?.host && await hostResolvesToPrivateAddress(String(emailConfig.host))) {
    return res.status(400).json({ error: 'Servidor SMTP não pode apontar para rede local ou endereço privado.' });
  }
  db.saasGlobalConfig = {
    ...existing,
    ...newConfig,
    emailConfig,
    databaseConfig,
    mapboxConfig,
    asaasConfig,
    backupNotifications
  };
  if (newConfig.databaseConfig) {
    sqlAdapter.updateConfig(databaseConfig);
  }
  if (mapboxConfig?.apiKey) {
    try {
      await db.persistMapboxSecret(mapboxConfig.apiKey);
    } catch (error: any) {
      db.saasGlobalConfig = existing;
      return res.status(500).json({ error: error?.message || 'Não foi possível armazenar a configuração Mapbox com segurança.' });
    }
  }
  if (emailConfig?.host && emailConfig?.user && emailConfig?.password) {
    try {
      await db.persistEmailSecret(emailConfig);
    } catch (error: any) {
      db.saasGlobalConfig = existing;
      return res.status(500).json({ error: 'Não foi possível armazenar a configuração SMTP com segurança.' });
    }
  }
  if (asaasConfig?.apiKey || asaasConfig?.webhookToken) {
    try {
      await db.persistAsaasSecret(asaasConfig);
    } catch (error: any) {
      db.saasGlobalConfig = existing;
      return res.status(500).json({ error: 'Não foi possível armazenar a configuração Asaas com segurança.' });
    }
  }
  db.addAuditLog({ ip: requestIp(req),
    tenantId: undefined,
    userId: req.user!.id,
    userName: req.user!.name,
    userRole: req.user!.role,
    action: 'CONFIG_SAAS',
    entity: 'SaaSConfig',
    entityId: 'global-saas-config',
    details: `Atualizou configurações globais do SaaS (Nome: ${db.saasGlobalConfig.systemName})`
  });
  await db.persistNow();
  res.json({ success: true, config: exposeSafeSaaSConfig(db.saasGlobalConfig) });
});
apiRouter.post('/saas/mapbox/test', async (req: AuthenticatedRequest, res: Response) => {
  if (req.user?.role !== 'SUPER_ADMIN') return res.status(403).json({ error: 'Acesso restrito ao Super Administrador.' });
  const incoming = typeof req.body?.apiKey === 'string' ? req.body.apiKey.trim() : '';
  const token = incoming && incoming !== '********' ? incoming : String(db.saasGlobalConfig.mapboxConfig?.apiKey || process.env.MAPBOX_ACCESS_TOKEN || '').trim();
  if (!token || !token.startsWith('pk.')) return res.status(400).json({ error: 'Insira um token público do Mapbox válido (iniciado por pk.).' });
  try {
    const response = await fetch(`https://api.mapbox.com/styles/v1/mapbox/streets-v12?access_token=${encodeURIComponent(token)}`);
    if (response.ok) return res.json({ success: true, message: 'Token do Mapbox verificado com sucesso! Conexão estabelecida.' });
    if (response.status === 401) return res.status(401).json({ error: 'Token inválido ou não autorizado pelo Mapbox.' });
    return res.status(502).json({ error: `Mapbox respondeu com status ${response.status}.` });
  } catch {
    return res.status(502).json({ error: 'Falha de comunicação com o Mapbox.' });
  }
});
/* =========================================================================
   13.1. SQL DATABASE & INSTALLATION MANAGEMENT (SUPER_ADMIN ONLY)
   ========================================================================= */

// Get SQL database status, connection health, and table counts
apiRouter.get('/database/status', async (req: AuthenticatedRequest, res: Response) => {
  if (req.user?.role !== 'SUPER_ADMIN') {
    return res.status(403).json({ error: 'Acesso restrito ao Super Administrador.' });
  }

  try {
    const status = await sqlAdapter.getStatus();
    res.json({
      success: true,
      ...status,
      imageCompression: db.saasGlobalConfig.imageCompression
    });
  } catch (err: any) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Test SQL connection with custom or stored credentials
apiRouter.post('/database/test', async (req: AuthenticatedRequest, res: Response) => {
  if (req.user?.role !== 'SUPER_ADMIN') {
    return res.status(403).json({ error: 'Acesso restrito ao Super Administrador.' });
  }

  const customConfig = req.body || {};
  const result = await sqlAdapter.testConnection(customConfig);
  res.json(result);
});

// Execute SQL migration (Create all tables, indexes, seeds)
apiRouter.post('/database/migrate', async (req: AuthenticatedRequest, res: Response) => {
  if (req.user?.role !== 'SUPER_ADMIN') {
    return res.status(403).json({ error: 'Acesso restrito ao Super Administrador.' });
  }

  const result = await sqlAdapter.runMigration();
  if (result.success) {
    db.addAuditLog({ ip: requestIp(req),
      tenantId: undefined,
      userId: req.user!.id,
      userName: req.user!.name,
      userRole: req.user!.role,
      action: 'MIGRATE_SQL_DATABASE',
      entity: 'Database',
      entityId: 'postgres',
      details: 'Executou a migração completa do banco de dados SQL (todas as tabelas criadas/atualizadas).'
    });
  }

  res.json(result);
});

// Get raw SQL schema script
apiRouter.get('/database/schema', (req: AuthenticatedRequest, res: Response) => {
  if (req.user?.role !== 'SUPER_ADMIN') {
    return res.status(403).json({ error: 'Acesso restrito ao Super Administrador.' });
  }

  const sql = sqlAdapter.getSchemaSql();
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.send(sql);
});

// Generate dynamic SSH installer script
apiRouter.get('/installation/ssh-script', (req: AuthenticatedRequest, res: Response) => {
  if (req.user?.role !== 'SUPER_ADMIN') return res.status(403).json({ error: 'Acesso restrito ao Super Administrador.' });
  const installScriptPath = path.join(process.cwd(), 'install.sh');

  if (fs.existsSync(installScriptPath)) {
    const script = fs.readFileSync(installScriptPath, 'utf-8');
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.send(script);
  } else {
    res.status(404).send('#!/bin/bash\necho "install.sh not found"\n');
  }
});

// Generate Portainer stack docker-compose YAML
apiRouter.get('/installation/portainer-stack', (req: AuthenticatedRequest, res: Response) => {
  if (req.user?.role !== 'SUPER_ADMIN') return res.status(403).json({ error: 'Acesso restrito ao Super Administrador.' });
  const portainerPath = path.join(process.cwd(), 'docker-compose.portainer.yml');

  if (fs.existsSync(portainerPath)) {
    const composeYaml = fs.readFileSync(portainerPath, 'utf-8');
    res.setHeader('Content-Type', 'text/yaml; charset=utf-8');
    res.send(composeYaml);
  } else {
    res.status(404).send('# docker-compose.portainer.yml not found');
  }
});

/* =========================================================================
   14. TRIP EXPENSES & ACCOUNTABILITY (PRESTAÇÃO DE CONTAS ELO LOG)
   ========================================================================= */

// List trip expense reports
apiRouter.get('/expenses', (req: AuthenticatedRequest, res: Response) => {
  let list = db.tripExpenses || [];
  const { freightId, driverId, status } = req.query;
  const includeArchived = req.query.includeArchived === 'true' && ['SUPER_ADMIN', 'EMPRESA_SUPER_ADMIN', 'ADMIN'].includes(req.user?.role || '');
  if (!includeArchived) list = list.filter(report => !report.archivedAt);

  if (req.user?.role === 'MOTORISTA') {
    // Drivers only see their own reports
    list = list.filter(e => Boolean(e.driverId) && (e.driverId === req.user?.id || e.driverId === req.user?.driverId));
  } else if (req.user?.role !== 'SUPER_ADMIN') {
    // Tenant users see their company's reports
    list = list.filter(e => Boolean(e.tenantId) && e.tenantId === req.user?.tenantId);
  }

  if (freightId) {
    list = list.filter(e => e.freightId === freightId);
  }

  if (driverId) {
    list = list.filter(e => e.driverId === driverId);
  }

  if (status) {
    list = list.filter(e => e.status === status);
  }

  res.json(list);
});

// Get single report
apiRouter.get('/expenses/:id', (req: AuthenticatedRequest, res: Response) => {
  const report = (db.tripExpenses || []).find(e => e.id === req.params.id);
  if (!report) {
    return res.status(404).json({ error: 'Relatório de prestação de contas não encontrado' });
  }

  if (req.user?.role !== 'SUPER_ADMIN') {
    if (req.user?.role === 'MOTORISTA') {
      const isOwner = Boolean(report.driverId) && (report.driverId === req.user?.id || report.driverId === req.user?.driverId);
      if (!isOwner) {
        return res.status(403).json({ error: 'Acesso não autorizado a este relatório' });
      }
    } else if (!report.tenantId || report.tenantId !== req.user?.tenantId) {
      return res.status(403).json({ error: 'Acesso não autorizado a relatórios de outra empresa' });
    }
  }

  res.json(report);
});

const normalizeExpenseText = (value: unknown, max = 500): string => typeof value === 'string' ? value.replace(/[\r\n]+/g, ' ').trim().slice(0, max) : '';
const normalizeExpenseItems = (raw: unknown, fallback: TripExpenseItem[] = []): TripExpenseItem[] => {
  if (!Array.isArray(raw)) return fallback;
  return raw.slice(0, 100).filter(item => item && typeof item === 'object' && !Array.isArray(item)).map((item: any, index) => ({
    id: normalizeExpenseText(item.id, 100) || `item-${randomUUID()}`,
    category: normalizeExpenseText(item.category, 60) as TripExpenseItem['category'],
    date: normalizeExpenseText(item.date, 32),
    description: normalizeExpenseText(item.description, 500),
    establishmentName: normalizeExpenseText(item.establishmentName, 200),
    documentNumber: normalizeExpenseText(item.documentNumber, 100),
    amount: Math.min(100000000, Math.max(0, Number.isFinite(Number(item.amount)) ? Number(item.amount) : 0)),
    paymentMethod: normalizeExpenseText(item.paymentMethod, 50) as TripExpenseItem['paymentMethod'],
    liters: item.liters === undefined ? undefined : Math.max(0, Number(item.liters) || 0),
    pricePerLiter: item.pricePerLiter === undefined ? undefined : Math.max(0, Number(item.pricePerLiter) || 0),
    odometerKm: item.odometerKm === undefined ? undefined : Math.max(0, Number(item.odometerKm) || 0),
    fuelType: item.fuelType ? normalizeExpenseText(item.fuelType, 40) as TripExpenseItem['fuelType'] : undefined,
    arlaLiters: item.arlaLiters === undefined ? undefined : Math.max(0, Number(item.arlaLiters) || 0),
    arlaAmount: item.arlaAmount === undefined ? undefined : Math.max(0, Number(item.arlaAmount) || 0),
    nightsCount: item.nightsCount === undefined ? undefined : Math.max(0, Number(item.nightsCount) || 0),
    transportOrigin: normalizeExpenseText(item.transportOrigin, 160),
    transportDestination: normalizeExpenseText(item.transportDestination, 160),
    receiptPhotoUrl: typeof item.receiptPhotoUrl === 'string' && /^(?:https:\/\/|data:image\/(?:png|jpeg|webp|gif);base64,)/i.test(item.receiptPhotoUrl) ? item.receiptPhotoUrl.slice(0, 200000) : undefined,
    receiptPhotoUrls: Array.isArray(item.receiptPhotoUrls) ? item.receiptPhotoUrls.filter((url: unknown) => typeof url === 'string' && /^(?:https:\/\/|data:image\/(?:png|jpeg|webp|gif);base64,)/i.test(url)).slice(0, 6).map((url: string) => url.slice(0, 200000)) : undefined,
    notes: normalizeExpenseText(item.notes, 1000),
    createdAt: normalizeExpenseText(item.createdAt, 32) || new Date().toISOString()
  }));
};

// Create new report
apiRouter.post('/expenses', async (req: AuthenticatedRequest, res: Response) => {
  const data = req.body && typeof req.body === 'object' ? req.body as Record<string, any> : null;
  if (!req.user || !data) return res.status(400).json({ error: 'Dados da prestação de contas inválidos.' });
  if (!sqlAdapter.isEnabled()) return res.status(503).json({ error: 'PostgreSQL não está configurado; a prestação não foi salva.' });
  const canSubmitExpense = req.user.role === 'SUPER_ADMIN' || ['EMPRESA_SUPER_ADMIN', 'ADMIN', 'SUPERVISOR', 'MOTORISTA'].includes(req.user.role);
  if (!canSubmitExpense) return res.status(403).json({ error: 'Este perfil não pode criar prestações de contas.' });

  const requestedTenantId = req.user.role === 'SUPER_ADMIN' || req.user.role === 'MOTORISTA'
    ? String(data.tenantId || req.user.tenantId || '')
    : String(req.user.tenantId || '');
  const assignedTenantId = requestedTenantId && db.tenants.some(tenant => tenant.id === requestedTenantId) ? requestedTenantId : '';
  if (!assignedTenantId) return res.status(400).json({ error: 'Empresa válida é obrigatória para a prestação de contas.' });
  const freight = data.freightId ? db.freights.find(item => item.id === String(data.freightId)) : undefined;
  if (data.freightId && (!freight || freight.tenantId !== assignedTenantId)) return res.status(403).json({ error: 'Frete não pertence à empresa informada.' });
  const requestedDriverId = req.user.role === 'MOTORISTA'
    ? (req.user.driverId || req.user.id)
    : String(data.driverId || freight?.assignedDriverId || '').trim();
  const driver = requestedDriverId ? db.drivers.find(item => item.id === requestedDriverId || item.userId === requestedDriverId) : undefined;
  const driverIsAuthorized = !driver
    ? req.user.role !== 'MOTORISTA'
    : (req.user.role === 'SUPER_ADMIN' ||
      (req.user.role === 'MOTORISTA' && (driver.userId === req.user.id || driver.id === req.user.driverId) && driverApprovedForTenant(driver.id, assignedTenantId, freight?.id)) ||
      (req.user.role !== 'MOTORISTA' && driverApprovedForTenant(driver.id, assignedTenantId, freight?.id)));
  if (!driverIsAuthorized) return res.status(403).json({ error: 'Motorista não autorizado para esta prestação de contas.' });

  const items = normalizeExpenseItems(data.items);
  const totalExpenses = items.reduce((acc: number, it: any) => acc + (Number(it.amount) || 0), 0);
  const totalLiters = items
    .filter((it: any) => it.category === 'ABASTECIMENTO' && it.liters)
    .reduce((acc: number, it: any) => acc + (Number(it.liters) || 0), 0);

  const initialKm = Number(data.initialKm) || 0;
  const finalKm = Number(data.finalKm) || 0;
  const totalKm = finalKm > initialKm ? finalKm - initialKm : (Number(data.totalKm) || 0);

  const averageKmPerLiter = totalLiters > 0 && totalKm > 0 ? totalKm / totalLiters : 0;
  const costPerKm = totalKm > 0 ? totalExpenses / totalKm : 0;

  const advanceAmount = Number(data.advanceAmount) || 0;
  const balanceAmount = advanceAmount - totalExpenses;
  const balanceStatus = balanceAmount >= 0 ? 'A_DEVOLVER' : 'REEMBOLSO_A_RECEBER';
  const publicToken = !freight?.id ? randomBytes(24).toString('hex') : undefined;
  const publicCode = publicToken ? `PAC-${new Date().getFullYear()}-${randomInt(100000, 1000000)}` : undefined;
  const publicExpiresAt = publicToken ? new Date(Date.now() + PUBLIC_EXPENSE_EXPIRY_MS).toISOString() : undefined;

  const newReport: TripExpenseReport = {
    id: `exp-${randomUUID()}`,
    publicCode,
    publicToken,
    publicExpiresAt,
    tenantId: assignedTenantId,
    freightId: freight?.id,
    freightCode: freight?.code,
    driverId: driver?.id,
    driverName: normalizeExpenseText(data.driverName, 255) || driver?.name || 'Motorista não informado',
    driverPhone: normalizeExpenseText(data.driverPhone, 32) || driver?.phone,
    vehiclePlate: normalizeExpenseText(data.vehiclePlate, 20),
    chassis: normalizeExpenseText(data.chassis, 100),
    vehicleModel: normalizeExpenseText(data.vehicleModel, 120),
    clientName: normalizeExpenseText(data.clientName, 200),
    startDate: normalizeExpenseText(data.startDate, 32) || new Date().toISOString().split('T')[0],
    endDate: normalizeExpenseText(data.endDate, 32) || new Date().toISOString().split('T')[0],
    tripDays: Math.min(366, Math.max(1, Number(data.tripDays) || 1)),
    initialKm,
    finalKm,
    totalKm,
    totalLiters,
    averageKmPerLiter,
    costPerKm,
    advanceAmount,
    driverLaborAmount: Math.max(0, Number(data.driverLaborAmount) || 0),
    totalExpenses,
    balanceAmount,
    balanceStatus,
    status: data.status === 'RASCUNHO' ? 'RASCUNHO' : 'ENVIADO',
    items,
    generalNotes: normalizeExpenseText(data.generalNotes, 2000),
    reviewerNotes: '',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  if (!db.tripExpenses) {
    db.tripExpenses = [];
  }
  db.tripExpenses.unshift(newReport);

  db.addAuditLog({ ip: requestIp(req),
    tenantId: newReport.tenantId,
    userId: req.user?.id || 'system',
    userName: req.user?.name || 'Sistema',
    userRole: req.user?.role || 'MOTORISTA',
    action: 'CRIACAO_PRESTACAO_CONTAS',
    entity: 'TripExpenseReport',
    entityId: newReport.id,
    details: `Prestação de contas criada para a viagem/frete ${newReport.freightCode || newReport.id} (Total: R$ ${totalExpenses.toFixed(2)})`
  });

  try {
    await db.persistTripExpense(newReport);
    await db.persistNow();
  } catch (error) {
    db.tripExpenses = db.tripExpenses.filter(item => item.id !== newReport.id);
    console.error('Falha ao persistir nova prestação no PostgreSQL:', error);
    return res.status(503).json({ error: 'Não foi possível salvar a prestação no PostgreSQL. Verifique a conexão e as migrações do banco.' });
  }
  res.status(201).json(newReport);
});

// Update report / change status / approve
apiRouter.put('/expenses/:id', async (req: AuthenticatedRequest, res: Response) => {
  if (!sqlAdapter.isEnabled()) return res.status(503).json({ error: 'PostgreSQL não está configurado; a prestação não foi salva.' });
  const index = (db.tripExpenses || []).findIndex(e => e.id === req.params.id);
  if (index === -1) {
    return res.status(404).json({ error: 'Relatório de despesas não encontrado' });
  }

  const existing = db.tripExpenses[index];
  const updates = req.body && typeof req.body === 'object' ? req.body as Record<string, any> : {};

  // Tenant isolation & authorization check
  const isSuperAdmin = req.user?.role === 'SUPER_ADMIN';
  const isCompanyStaff = (req.user?.role === 'ADMIN' || req.user?.role === 'EMPRESA_SUPER_ADMIN' || req.user?.role === 'SUPERVISOR') && Boolean(existing.tenantId && existing.tenantId === req.user?.tenantId);
  const isDriverOwner = req.user?.role === 'MOTORISTA' && Boolean(existing.driverId) && (existing.driverId === req.user?.id || existing.driverId === req.user?.driverId);

  if (!isSuperAdmin && !isCompanyStaff && !isDriverOwner) {
    return res.status(403).json({ error: 'Você não tem permissão para editar este relatório' });
  }

  const requestedStatus = updates.status === undefined ? existing.status : String(updates.status);
  if (!['RASCUNHO', 'ENVIADO', 'EM_ANALISE', 'APROVADO', 'REJEITADO', 'QUITADO'].includes(requestedStatus)) return res.status(400).json({ error: 'Status de prestação de contas inválido.' });
  const canApproveExpense = isSuperAdmin || (req.user?.role === 'EMPRESA_SUPER_ADMIN' || req.user?.role === 'ADMIN') && existing.tenantId === req.user?.tenantId;
  if (['APROVADO', 'QUITADO'].includes(requestedStatus) && !canApproveExpense) return res.status(403).json({ error: 'Apenas administradores da empresa podem aprovar ou quitar despesas.' });
  const requestedTenantIdForUpdate = isSuperAdmin && updates.tenantId !== undefined ? String(updates.tenantId || '') : String(existing.tenantId || '');
  if (!requestedTenantIdForUpdate || !db.tenants.some(tenant => tenant.id === requestedTenantIdForUpdate)) return res.status(400).json({ error: 'Empresa válida é obrigatória para a prestação de contas.' });
  const requestedFreightId = updates.freightId === undefined ? existing.freightId : String(updates.freightId || '').trim();
  const linkedFreight = requestedFreightId ? db.freights.find(item => item.id === requestedFreightId) : undefined;
  if (requestedFreightId && (!linkedFreight || linkedFreight.tenantId !== requestedTenantIdForUpdate)) return res.status(403).json({ error: 'Frete não pertence à empresa informada.' });
  const requestedDriverIdForUpdate = updates.driverId === undefined ? existing.driverId : String(updates.driverId || '').trim();
  const updatedDriver = requestedDriverIdForUpdate ? db.drivers.find(item => item.id === requestedDriverIdForUpdate || item.userId === requestedDriverIdForUpdate) : undefined;
  if (requestedDriverIdForUpdate && !updatedDriver) return res.status(400).json({ error: 'Motorista informado não encontrado.' });
  if (updatedDriver && !isSuperAdmin && !driverApprovedForTenant(updatedDriver.id, requestedTenantIdForUpdate, requestedFreightId || undefined)) return res.status(403).json({ error: 'Motorista não autorizado para esta empresa.' });
  // Drivers cannot approve their own expenses or modify reviewer fields.
  if (req.user?.role === 'MOTORISTA' && (existing.status === 'APROVADO' || existing.status === 'QUITADO')) return res.status(403).json({ error: 'Este relatório já foi aprovado/quitado e não pode mais ser alterado pelo motorista.' });

  const items = normalizeExpenseItems(updates.items, existing.items);
  const totalExpenses = items.reduce((acc: number, it: TripExpenseItem) => acc + (Number(it.amount) || 0), 0);
  const totalLiters = items
    .filter((it: TripExpenseItem) => it.category === 'ABASTECIMENTO' && it.liters)
    .reduce((acc: number, it: TripExpenseItem) => acc + (Number(it.liters) || 0), 0);
  const initialKm = updates.initialKm !== undefined ? Math.max(0, Number(updates.initialKm) || 0) : existing.initialKm;
  const finalKm = updates.finalKm !== undefined ? Math.max(0, Number(updates.finalKm) || 0) : existing.finalKm;
  const totalKm = finalKm > initialKm ? finalKm - initialKm : (updates.totalKm !== undefined ? Math.max(0, Number(updates.totalKm) || 0) : existing.totalKm);
  const averageKmPerLiter = totalLiters > 0 && totalKm > 0 ? totalKm / totalLiters : existing.averageKmPerLiter;
  const costPerKm = totalKm > 0 ? totalExpenses / totalKm : existing.costPerKm;
  const advanceAmount = updates.advanceAmount !== undefined ? Math.max(0, Number(updates.advanceAmount) || 0) : existing.advanceAmount;
  const balanceAmount = advanceAmount - totalExpenses;
  const balanceStatus: TripExpenseReport['balanceStatus'] = balanceAmount >= 0 ? 'A_DEVOLVER' : 'REEMBOLSO_A_RECEBER';
  const nextStandalone = !requestedFreightId;
  const publicToken = nextStandalone ? (existing.publicToken || randomBytes(24).toString('hex')) : undefined;
  const publicCode = nextStandalone ? (existing.publicCode || `PAC-${new Date().getFullYear()}-${randomInt(100000, 1000000)}`) : undefined;
  const publicExpiresAt = nextStandalone
    ? ((existing as any).publicExpiresAt || new Date(publicExpenseExpiresAt(existing) || Date.now() + PUBLIC_EXPENSE_EXPIRY_MS).toISOString())
    : undefined;
  const updatedReport: TripExpenseReport = {
    id: existing.id,
    publicCode,
    publicToken,
    publicExpiresAt,
    tenantId: requestedTenantIdForUpdate,
    freightId: requestedFreightId || undefined,
    freightCode: linkedFreight?.code || (requestedFreightId ? existing.freightCode : undefined),
    driverId: updatedDriver?.id,
    driverName: updates.driverName === undefined ? (updatedDriver?.name || existing.driverName || 'Motorista não informado') : (normalizeExpenseText(updates.driverName, 255) || 'Motorista não informado'),
    driverPhone: updates.driverPhone === undefined ? (updatedDriver?.phone || existing.driverPhone) : normalizeExpenseText(updates.driverPhone, 32),
    vehiclePlate: updates.vehiclePlate === undefined ? existing.vehiclePlate : normalizeExpenseText(updates.vehiclePlate, 20),
    chassis: updates.chassis === undefined ? existing.chassis : normalizeExpenseText(updates.chassis, 100),
    vehicleModel: updates.vehicleModel === undefined ? existing.vehicleModel : normalizeExpenseText(updates.vehicleModel, 120),
    clientName: updates.clientName === undefined ? existing.clientName : normalizeExpenseText(updates.clientName, 200),
    startDate: updates.startDate === undefined ? existing.startDate : normalizeExpenseText(updates.startDate, 32),
    endDate: updates.endDate === undefined ? existing.endDate : normalizeExpenseText(updates.endDate, 32),
    tripDays: updates.tripDays === undefined ? existing.tripDays : Math.min(366, Math.max(1, Number(updates.tripDays) || 1)),
    initialKm,
    finalKm,
    totalKm,
    totalLiters,
    averageKmPerLiter,
    costPerKm,
    advanceAmount,
    driverLaborAmount: updates.driverLaborAmount === undefined ? existing.driverLaborAmount : Math.max(0, Number(updates.driverLaborAmount) || 0),
    totalExpenses,
    balanceAmount,
    balanceStatus,
    status: requestedStatus as TripExpenseReport['status'],
    items,
    generalNotes: updates.generalNotes === undefined ? existing.generalNotes : normalizeExpenseText(updates.generalNotes, 2000),
    reviewerNotes: canApproveExpense && updates.reviewerNotes !== undefined ? normalizeExpenseText(updates.reviewerNotes, 2000) : existing.reviewerNotes,
    reviewedBy: canApproveExpense && updates.reviewedBy !== undefined ? normalizeExpenseText(updates.reviewedBy, 255) : existing.reviewedBy,
    reviewedAt: canApproveExpense && updates.reviewedAt !== undefined ? (updates.reviewedAt ? String(updates.reviewedAt) : undefined) : existing.reviewedAt,
    approvedAt: canApproveExpense && updates.approvedAt !== undefined ? (updates.approvedAt ? String(updates.approvedAt) : undefined) : existing.approvedAt,
    createdAt: existing.createdAt,
    updatedAt: new Date().toISOString(),
    archivedAt: canApproveExpense && updates.archivedAt !== undefined ? (updates.archivedAt ? String(updates.archivedAt) : undefined) : existing.archivedAt
  };

  if (requestedStatus === 'APROVADO' && existing.status !== 'APROVADO') {
    updatedReport.approvedAt = new Date().toISOString();
    if (updatedReport.publicToken) updatedReport.publicExpiresAt = new Date(Date.now() + PUBLIC_EXPENSE_EXPIRY_MS).toISOString();
    updatedReport.reviewedBy = req.user?.name || 'Administrador';
    updatedReport.reviewedAt = new Date().toISOString();
  }

  db.tripExpenses[index] = updatedReport;

  db.addAuditLog({ ip: requestIp(req),
    tenantId: updatedReport.tenantId,
    userId: req.user?.id || 'system',
    userName: req.user?.name || 'Sistema',
    userRole: req.user?.role || 'ADMIN',
    action: 'ATUALIZACAO_PRESTACAO_CONTAS',
    entity: 'TripExpenseReport',
    entityId: updatedReport.id,
    details: `Prestação de contas #${updatedReport.id.slice(0, 8)} atualizada (Status: ${updatedReport.status})`
  });

  try {
    await db.persistTripExpense(updatedReport);
    await db.persistNow();
  } catch (error) {
    db.tripExpenses[index] = existing;
    console.error('Falha ao persistir atualização da prestação no PostgreSQL:', error);
    return res.status(503).json({ error: 'Não foi possível atualizar a prestação no PostgreSQL. Verifique a conexão e as migrações do banco.' });
  }
  res.json(updatedReport);
});

// Delete report
apiRouter.delete('/expenses/:id', async (req: AuthenticatedRequest, res: Response) => {
  if (!sqlAdapter.isEnabled()) return res.status(503).json({ error: 'PostgreSQL não está configurado; a prestação não foi alterada.' });
  const index = (db.tripExpenses || []).findIndex(e => e.id === req.params.id);
  if (index === -1) {
    return res.status(404).json({ error: 'Relatório não encontrado' });
  }

  const report = db.tripExpenses[index];

  // Authorization check
  const isSuperAdmin = req.user?.role === 'SUPER_ADMIN';
  const isCompanyAdmin = (req.user?.role === 'ADMIN' || req.user?.role === 'EMPRESA_SUPER_ADMIN') && Boolean(report.tenantId && report.tenantId === req.user?.tenantId);
  const isDriverOwner = req.user?.role === 'MOTORISTA' && Boolean(report.driverId) && (report.driverId === req.user?.id || report.driverId === req.user?.driverId) && (report.status === 'RASCUNHO' || report.status === 'ENVIADO');

  if (!isSuperAdmin && !isCompanyAdmin && !isDriverOwner) {
    return res.status(403).json({ error: 'Você não tem permissão para excluir este relatório' });
  }

  const previousArchivedAt = report.archivedAt;
  const previousUpdatedAt = report.updatedAt;
  report.archivedAt = new Date().toISOString();
  report.updatedAt = report.archivedAt;

  db.addAuditLog({ ip: requestIp(req),
    tenantId: report.tenantId,
    userId: req.user?.id || 'system',
    userName: req.user?.name || 'Sistema',
    userRole: req.user?.role || 'ADMIN',
    action: 'ARQUIVAR_PRESTACAO_CONTAS',
    entity: 'TripExpenseReport',
    entityId: report.id,
    details: `Prestação de contas #${report.id} arquivada sem apagar recibos ou histórico.`
  });

  try {
    await db.persistTripExpense(report);
    await db.persistNow();
  } catch (error) {
    report.archivedAt = previousArchivedAt;
    report.updatedAt = previousUpdatedAt;
    console.error('Falha ao persistir arquivamento da prestação no PostgreSQL:', error);
    return res.status(503).json({ error: 'Não foi possível arquivar a prestação no PostgreSQL. Verifique a conexão e as migrações do banco.' });
  }
  res.json({ success: true, message: 'Relatório arquivado; recibos e histórico preservados.' });
});

// Help Pages Endpoints
apiRouter.get('/help', (req: AuthenticatedRequest, res: Response) => {
  res.json(db.helpPages.map(page => ({ ...page, content: sanitizeServerHtml(page.content) })));
});

apiRouter.post('/help', async (req: AuthenticatedRequest, res: Response) => {
  if (req.user?.role !== 'SUPER_ADMIN') {
    return res.status(403).json({ error: 'Apenas Super Administradores podem editar a ajuda.' });
  }
  const role = String(req.body?.role || '').trim().toUpperCase();
  const allowedRoles = new Set(['SUPER_ADMIN', 'ADMIN', 'SUPERVISOR', 'USER', 'DRIVER']);
  if (!allowedRoles.has(role)) return res.status(400).json({ error: 'Perfil de ajuda inválido.' });
  const content = sanitizeServerHtml(String(req.body?.content || '').slice(0, 20000));
  const index = db.helpPages.findIndex(h => h.role === role);
  if (index !== -1) {
    db.helpPages[index].content = content;
  } else {
    db.helpPages.push({ role, content });
  }
  await db.persistNow();
  res.json({ success: true });
});

// Email Test Endpoint (Strictly Super Admin only to prevent unauthorized relay / SSRF)
apiRouter.post('/integrations/email/test', async (req: AuthenticatedRequest, res: Response) => {
  if (req.user?.role !== 'SUPER_ADMIN' || isTestOrDemoUser(req.user)) {
    return res.status(403).json({ success: false, message: 'Apenas o Super Administrador real pode realizar testes de conexão SMTP.' });
  }

  const host = String(req.body?.host || '').trim();
  const port = Number(req.body?.port);
  const user = String(req.body?.user || '').trim();
  const incomingPassword = typeof req.body?.password === 'string' ? req.body.password : '';
  const password = incomingPassword && incomingPassword !== '********' ? incomingPassword : String(db.saasGlobalConfig.emailConfig?.password || '');
  const senderEmail = String(req.body?.senderEmail || '').trim().slice(0, 254);
  const testEmail = String(req.body?.testEmail || '').trim().slice(0, 254);

  if (!host || !Number.isInteger(port) || ![25, 465, 587, 2525].includes(port) || !user || !senderEmail || !testEmail || isPrivateOrLocalHostname(host) || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(senderEmail) || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(testEmail)) {
    return res.status(400).json({ success: false, message: 'Host, porta ou e-mails inválidos para teste SMTP.' });
  }
  if (await hostResolvesToPrivateAddress(host)) {
    return res.status(400).json({ success: false, message: 'Host SMTP não pode apontar para rede local ou endereço privado.' });
  }

  try {
    const transporter = nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      requireTLS: port === 587 || port === 2525,
      connectionTimeout: 15000,
      greetingTimeout: 15000,
      socketTimeout: 20000,
      auth: { user, pass: password }
    });
    await transporter.verify();
    await transporter.sendMail({
      from: senderEmail,
      to: testEmail,
      subject: 'Teste de conexão SMTP',
      text: 'A conexão SMTP foi configurada com sucesso.',
      html: '<p>A conexão SMTP foi configurada com sucesso.</p>'
    });
    res.json({ success: true, message: 'E-mail de teste enviado com sucesso!' });
  } catch (err: any) {
    console.error('SMTP test failed', { code: err?.code || 'UNKNOWN', name: err?.name || 'Error' });
    const message = err?.code === 'EAUTH' ? 'O servidor SMTP recusou as credenciais.' : err?.code === 'ETIMEDOUT' || err?.code === 'ESOCKET' ? 'O servidor SMTP não respondeu dentro do prazo.' : 'Não foi possível concluir o teste SMTP. Confira host, porta, TLS e remetente.';
    res.status(502).json({ success: false, message });
  }
});


// Budget / quotation domain (additive, tenant-scoped, server-calculated)
import { calculateBudget, normalizeExpense } from './budgetService';

const budgetActor = (req: AuthenticatedRequest) => req.user && (req.user.role === 'SUPER_ADMIN' || ['EMPRESA_SUPER_ADMIN', 'ADMIN'].includes(req.user.role)) ? req.user : null;
const budgetTenantId = (req: AuthenticatedRequest) => req.user?.role === 'SUPER_ADMIN' ? String(req.body?.tenantId || req.query?.tenantId || '') : String(req.user?.tenantId || '');
const budgetForRequest = (req: AuthenticatedRequest, id: string) => db.budgets.find(item => item.id === id && (req.user?.role === 'SUPER_ADMIN' || sameTenantId(item.tenantId, req.user?.tenantId)));
const validBudgetTransition: Record<string, string[]> = { RASCUNHO: ['EM_ANALISE', 'CANCELADO'], EM_ANALISE: ['APROVADO', 'REPROVADO', 'CANCELADO'], APROVADO: ['CONVERTIDO', 'CANCELADO'], REPROVADO: ['EM_ANALISE', 'CANCELADO'], CANCELADO: [], CONVERTIDO: [] };

const clientTenantId = (req: AuthenticatedRequest) => req.user?.role === 'SUPER_ADMIN' ? String(req.body?.tenantId || req.query?.tenantId || '') : String(req.user?.tenantId || '');
const clientForRequest = (req: AuthenticatedRequest, id: string) => db.clients.find(client => client.id === id && (req.user?.role === 'SUPER_ADMIN' || sameTenantId(client.tenantId, req.user?.tenantId)));
const clientCnpj = (value: unknown) => normalizePublicIdentity(value).slice(0, 14);
const clientLookupCache = new Map<string, { expiresAt: number; data: any }>();
const clientLookupRate = new Map<string, number[]>();
const CLIENT_LOOKUP_WINDOW_MS = 60_000;
const CLIENT_LOOKUP_LIMIT = 30;
const clientPayload = (body: any, tenantId: string, existing?: Client): Client => {
  const now = new Date().toISOString();
  return { ...(existing || { id: randomUUID(), createdAt: now }), tenantId, cnpj: clientCnpj(body?.cnpj), legalName: String(body?.legalName || body?.razaoSocial || '').trim().slice(0, 180), tradeName: String(body?.tradeName || body?.nomeFantasia || '').trim().slice(0, 180) || undefined, email: String(body?.email || '').trim().slice(0, 180) || undefined, phone: String(body?.phone || body?.telefone || '').trim().slice(0, 40) || undefined, address: String(body?.address || body?.logradouro || '').trim().slice(0, 240) || undefined, number: String(body?.number || body?.numero || '').trim().slice(0, 30) || undefined, complement: String(body?.complement || body?.complemento || '').trim().slice(0, 120) || undefined, neighborhood: String(body?.neighborhood || body?.bairro || '').trim().slice(0, 120) || undefined, zipCode: String(body?.zipCode || body?.cep || '').trim().slice(0, 20) || undefined, city: String(body?.city || body?.municipio || '').trim().slice(0, 120) || undefined, state: String(body?.state || body?.uf || '').trim().slice(0, 10) || undefined, status: String(body?.status || 'ATIVO').slice(0, 30), source: body?.source === 'CNPJ_WS' ? 'CNPJ_WS' : 'MANUAL', cnpjData: body?.cnpjData && typeof body.cnpjData === 'object' ? body.cnpjData : existing?.cnpjData, updatedAt: now };
};

apiRouter.get('/clients/cnpj/:cnpj/lookup', async (req: AuthenticatedRequest, res: Response) => {
  if (!budgetActor(req)) return res.status(403).json({ error: 'Sem permissão.' });
  const cnpj = clientCnpj(req.params.cnpj);
  if (cnpj.length !== 14) return res.status(400).json({ error: 'CNPJ inválido.' });
  const targetTenantId = req.user?.role === 'SUPER_ADMIN' ? String(req.query.tenantId || '') : String(req.user?.tenantId || '');
  if (req.user?.role === 'SUPER_ADMIN' && targetTenantId && !db.tenants.some(tenant => tenant.id === targetTenantId)) return res.status(400).json({ error: 'Empresa inválida.' });

  // O banco é a primeira fonte somente para clientes da própria empresa:
  // dados cadastrados por outra empresa (contato/endereço editados) não vazam.
  // Sem cliente próprio, a consulta cai para a fonte pública (cache/externa).
  const stored = db.clients.find(client => client.cnpj === cnpj && client.status !== 'ARQUIVADO' && (targetTenantId ? client.tenantId === targetTenantId : req.user?.role === 'SUPER_ADMIN'));
  if (stored) {
    return res.json({
      cnpj,
      source: 'DATABASE',
      cached: true,
      existingClient: targetTenantId && stored.tenantId === targetTenantId ? stored : undefined,
      data: stored.cnpjData || {
        razao_social: stored.legalName,
        nome_fantasia: stored.tradeName,
        logradouro: stored.address,
        numero: stored.number,
        bairro: stored.neighborhood,
        cep: stored.zipCode,
        municipio: stored.city,
        uf: stored.state,
        email: stored.email,
        telefone1: stored.phone
      }
    });
  }

  const ip = requestIp(req) || 'unknown';
  const nowMs = Date.now();
  const attempts = (clientLookupRate.get(ip) || []).filter(timestamp => nowMs - timestamp < CLIENT_LOOKUP_WINDOW_MS);
  if (attempts.length >= CLIENT_LOOKUP_LIMIT) return res.status(429).json({ error: 'Limite de consultas atingido. Tente novamente em alguns instantes.' });
  attempts.push(nowMs);
  clientLookupRate.set(ip, attempts);
  const cached = clientLookupCache.get(cnpj);
  if (cached && cached.expiresAt > nowMs) return res.json({ cnpj, data: cached.data, source: 'CACHE' });

  try {
    const response = await fetch(`https://publica.cnpj.ws/cnpj/${cnpj}`, { headers: { Accept: 'application/json', 'X-Forwarded-For': ip, 'X-Real-IP': ip }, signal: AbortSignal.timeout(10000) });
    const data: any = await response.json().catch(() => ({}));
    if (!response.ok) return res.status(response.status === 404 ? 404 : 502).json({ error: data?.detalhes || data?.message || 'Não foi possível consultar o CNPJ.' });
    clientLookupCache.set(cnpj, { data, expiresAt: nowMs + 10 * 60_000 });
    db.auditLogs.unshift({ id: randomUUID(), tenantId: req.user?.tenantId, tenantName: req.tenant?.name, userId: req.user!.id, userName: req.user!.name, userRole: req.user!.role, action: 'CONSULTA_CNPJ', entity: 'CLIENT', entityId: cnpj, details: `Consulta cadastral realizada${ip !== 'unknown' ? ` pelo IP ${ip}` : ''}`, ip, createdAt: new Date().toISOString() });
    await db.persistNow();
    return res.json({ cnpj, data, source: 'EXTERNAL' });
  } catch (error) {
    console.error('CNPJ lookup failed', error);
    return res.status(502).json({ error: 'Serviço de consulta cadastral indisponível no momento.' });
  }
});
apiRouter.get('/clients', (req: AuthenticatedRequest, res: Response) => { if (!budgetActor(req)) return res.status(403).json({ error: 'Sem permissão.' }); const tenantId = req.user?.role === 'SUPER_ADMIN' ? String(req.query.tenantId || '') : String(req.user?.tenantId || ''); const search = String(req.query.search || '').trim().toLowerCase(); return res.json(db.clients.filter(client => ((req.user?.role === 'SUPER_ADMIN' && !tenantId) || (Boolean(tenantId) && client.tenantId === tenantId)) && client.status !== 'ARQUIVADO' && (!search || [client.cnpj, client.legalName, client.tradeName, client.email].some(value => String(value || '').toLowerCase().includes(search))))); });
apiRouter.post('/clients', async (req: AuthenticatedRequest, res: Response) => { if (!budgetActor(req)) return res.status(403).json({ error: 'Sem permissão.' }); const tenantId = clientTenantId(req); const cnpj = clientCnpj(req.body?.cnpj); if (!tenantId || !db.tenants.some(tenant => tenant.id === tenantId)) return res.status(400).json({ error: 'Empresa inválida.' }); if (!isValidCnpj(cnpj) || !String(req.body?.legalName || req.body?.razaoSocial || '').trim()) return res.status(400).json({ error: 'CNPJ e razão social são obrigatórios.' }); if (db.clients.some(client => client.tenantId === tenantId && client.cnpj === cnpj && client.status !== 'ARQUIVADO')) return res.status(409).json({ error: 'Este CNPJ já está cadastrado.' }); const client = clientPayload(req.body, tenantId); db.clients.unshift(client); await db.persistNow(); return res.status(201).json(client); });
apiRouter.put('/clients/:id', async (req: AuthenticatedRequest, res: Response) => { if (!budgetActor(req)) return res.status(403).json({ error: 'Sem permissão.' }); const client = clientForRequest(req, req.params.id); if (!client) return res.status(404).json({ error: 'Cliente não encontrado.' }); const next = clientPayload(req.body, client.tenantId, client); if ((next.cnpj !== client.cnpj && !isValidCnpj(next.cnpj)) || next.cnpj.length !== 14 || !next.legalName) return res.status(400).json({ error: 'CNPJ válido e razão social são obrigatórios.' }); Object.assign(client, next); await db.persistNow(); return res.json(client); });
apiRouter.delete('/clients/:id', async (req: AuthenticatedRequest, res: Response) => { if (!budgetActor(req)) return res.status(403).json({ error: 'Sem permissão.' }); const client = clientForRequest(req, req.params.id); if (!client) return res.status(404).json({ error: 'Cliente não encontrado.' }); client.status = 'ARQUIVADO'; client.updatedAt = new Date().toISOString(); await db.persistNow(); return res.json(client); });

apiRouter.get('/budget-forms', (req: AuthenticatedRequest, res: Response) => {
  if (!budgetActor(req)) return res.status(403).json({ error: 'Sem permissão.' });
  const tenantId = req.user?.role === 'SUPER_ADMIN' ? String(req.query.tenantId || '') : String(req.user?.tenantId || '');
  return res.json(db.tenantBudgetForms.filter(form => (req.user?.role === 'SUPER_ADMIN' && !tenantId) || (Boolean(tenantId) && form.tenantId === tenantId)));
});
apiRouter.put('/budget-forms/:kind', async (req: AuthenticatedRequest, res: Response) => {
  if (!budgetActor(req)) return res.status(403).json({ error: 'Sem permissão.' });
  const tenantId = budgetTenantId(req); const kind = String(req.params.kind || '').toUpperCase();
  if (!tenantId || !['BUDGET', 'EXPENSE'].includes(kind)) return res.status(400).json({ error: 'Empresa ou tipo inválido.' });
  const fields = Array.isArray(req.body?.fields) ? req.body.fields.slice(0, 100).map((field: any, index: number) => ({ ...field, id: String(field.id || randomUUID()), key: String(field.key || `campo_${index + 1}`).slice(0, 80), label: String(field.label || '').slice(0, 160), order: index })) : [];
  const current: any = db.tenantBudgetForms.find(form => form.tenantId === tenantId && form.kind === kind && form.active);
  const next: any = { id: randomUUID(), tenantId, kind, version: (current?.version || 0) + 1, fields, active: true, updatedAt: new Date().toISOString() };
  db.tenantBudgetForms.filter(form => form.tenantId === tenantId && form.kind === kind).forEach(form => { form.active = false; });
  db.tenantBudgetForms.unshift(next); await db.persistNow(); return res.json(next);
});

apiRouter.get('/budgets', (req: AuthenticatedRequest, res: Response) => {
  if (!budgetActor(req)) return res.status(403).json({ error: 'Sem permissão para orçamentos.' });
  const tenantId = req.user?.role === 'SUPER_ADMIN' ? String(req.query.tenantId || '') : req.user?.tenantId;
  res.json(db.budgets.filter(item => (req.user?.role === 'SUPER_ADMIN' && !tenantId) || (Boolean(tenantId) && item.tenantId === tenantId)));
});
apiRouter.post('/budgets/calculate', (req: AuthenticatedRequest, res: Response) => {
  if (!budgetActor(req)) return res.status(403).json({ error: 'Sem permissão para calcular orçamento.' });
  const expenses = Array.isArray(req.body?.expenses) ? req.body.expenses.map((item: any, index: number) => normalizeExpense(item, index)) : [];
  res.json({ expenses, financials: calculateBudget({ ...req.body, expenses }) });
});
apiRouter.post('/budgets', async (req: AuthenticatedRequest, res: Response) => {
  if (!budgetActor(req)) return res.status(403).json({ error: 'Sem permissão para criar orçamento.' });
  const tenantId = budgetTenantId(req); if (!tenantId || !db.tenants.some(item => item.id === tenantId)) return res.status(400).json({ error: 'Empresa inválida.' });
  if (req.body?.clientId && !db.clients.some(client => client.id === req.body.clientId && client.tenantId === tenantId && client.status !== 'ARQUIVADO')) return res.status(400).json({ error: 'Cliente inválido para esta empresa.' });
  const now = new Date().toISOString(); const expenses = Array.isArray(req.body?.expenses) ? req.body.expenses.map((item: any, index: number) => normalizeExpense(item, index)) : [];
  const base: any = { id: randomUUID(), tenantId, code: `ORC-${new Date().getFullYear()}-${String(db.budgets.length + 1).padStart(4, '0')}`, status: 'RASCUNHO', version: 1, clientId: req.body?.clientId || undefined, clientName: String(req.body?.clientName || '').trim().slice(0, 180), origin: req.body?.origin || {}, destination: req.body?.destination || {}, date: String(req.body?.date || ''), cargoType: String(req.body?.cargoType || ''), weightKg: Math.max(0, Number(req.body?.weightKg) || 0), quantity: Math.max(0, Number(req.body?.quantity) || 0), vehicleType: String(req.body?.vehicleType || ''), driverId: req.body?.driverId || undefined, distanceKm: Math.max(0, Number(req.body?.distanceKm) || 0), pricePerKm: Math.max(0, Number(req.body?.pricePerKm) || 0), priceTableReference: String(req.body?.priceTableReference || '').slice(0, 160), tolls: Math.max(0, Number(req.body?.tolls) || 0), insurance: Math.max(0, Number(req.body?.insurance) || 0), dailyRate: Math.max(0, Number(req.body?.dailyRate) || 0), dailyCount: Math.max(0, Number(req.body?.dailyCount) || 0), assistantCount: Math.max(0, Number(req.body?.assistantCount) || 0), assistantDailyRate: Math.max(0, Number(req.body?.assistantDailyRate) || 0), estimatedMinutes: Math.max(0, Number(req.body?.estimatedMinutes) || 0), routeGeometry: req.body?.routeGeometry && typeof req.body.routeGeometry === 'object' ? req.body.routeGeometry : undefined, notes: String(req.body?.notes || '').slice(0, 2000), expenses, taxes: Array.isArray(req.body?.taxes) ? req.body.taxes : [], profitType: req.body?.profitType === 'FIXO' ? 'FIXO' : 'PERCENTUAL', profitValue: Number(req.body?.profitValue) || 0, driverPassed: Number(req.body?.driverPassed) || 0, driverPaid: Number(req.body?.driverPaid) || 0, customFields: req.body?.customFields || {}, versions: [], createdAt: now, updatedAt: now };
  base.financials = calculateBudget(base); const version = { id: randomUUID(), budgetId: base.id, version: 1, snapshot: JSON.parse(JSON.stringify(base)), createdAt: now, createdByUserId: req.user!.id }; base.versions = [version]; db.budgets.unshift(base); await db.persistNow(); res.status(201).json(base);
});
apiRouter.get('/budgets/:id', (req: AuthenticatedRequest, res: Response) => { if (!budgetActor(req)) return res.status(403).json({ error: 'Sem permissão.' }); const budget = budgetForRequest(req, req.params.id); return budget ? res.json(budget) : res.status(404).json({ error: 'Orçamento não encontrado.' }); });
apiRouter.put('/budgets/:id', async (req: AuthenticatedRequest, res: Response) => {
  if (!budgetActor(req)) return res.status(403).json({ error: 'Sem permissão.' }); const budget: any = budgetForRequest(req, req.params.id); if (!budget) return res.status(404).json({ error: 'Orçamento não encontrado.' }); if (budget.status === 'CONVERTIDO') return res.status(409).json({ error: 'Orçamento convertido exige nova versão.' });
  const expectedVersion = req.body?.expectedVersion === undefined ? undefined : Number(req.body.expectedVersion);
  if (expectedVersion !== undefined && (!Number.isInteger(expectedVersion) || expectedVersion !== budget.version)) return res.status(409).json({ error: 'Este orçamento foi alterado por outra sessão. Recarregue os dados antes de salvar.', currentVersion: budget.version });
  if (req.body?.clientId !== undefined && !db.clients.some(client => client.id === req.body.clientId && client.tenantId === budget.tenantId && client.status !== 'ARQUIVADO')) return res.status(400).json({ error: 'Cliente inválido para esta empresa.' });
  const allowed = ['clientId','clientName','origin','destination','date','cargoType','weightKg','quantity','vehicleType','bodyType','bodyTypeOther','driverId','distanceKm','pricePerKm','priceTableReference','tolls','insurance','dailyRate','dailyCount','assistantCount','assistantDailyRate','estimatedMinutes','routeGeometry','notes','taxes','profitType','profitValue','driverPassed','driverPaid','customFields']; for (const key of allowed) if (req.body[key] !== undefined) budget[key] = req.body[key]; if (Array.isArray(req.body.expenses)) budget.expenses = req.body.expenses.map((item: any, index: number) => normalizeExpense(item, index)); budget.version += 1; budget.updatedAt = new Date().toISOString(); budget.financials = calculateBudget(budget); budget.versions.push({ id: randomUUID(), budgetId: budget.id, version: budget.version, snapshot: JSON.parse(JSON.stringify(budget)), createdAt: budget.updatedAt, createdByUserId: req.user!.id }); await db.persistNow(); res.json(budget);
});
apiRouter.post('/budgets/:id/status', async (req: AuthenticatedRequest, res: Response) => { if (!budgetActor(req)) return res.status(403).json({ error: 'Sem permissão.' }); const budget: any = budgetForRequest(req, req.params.id); if (!budget) return res.status(404).json({ error: 'Orçamento não encontrado.' }); const status = String(req.body?.status || ''); if (!validBudgetTransition[budget.status]?.includes(status)) return res.status(409).json({ error: `Transição ${budget.status} → ${status} não permitida.` }); budget.status = status; budget.updatedAt = new Date().toISOString(); await db.persistNow(); res.json(budget); });
apiRouter.post('/budgets/:id/duplicate', async (req: AuthenticatedRequest, res: Response) => { if (!budgetActor(req)) return res.status(403).json({ error: 'Sem permissão.' }); const source: any = budgetForRequest(req, req.params.id); if (!source) return res.status(404).json({ error: 'Orçamento não encontrado.' }); const now = new Date().toISOString(); const copy: any = { ...JSON.parse(JSON.stringify(source)), id: randomUUID(), code: `ORC-${new Date().getFullYear()}-${String(db.budgets.length + 1).padStart(4, '0')}`, status: 'RASCUNHO', version: 1, convertedFreightId: undefined, createdAt: now, updatedAt: now, versions: [] }; copy.expenses = copy.expenses.map((item: any, index: number) => ({ ...item, id: randomUUID() })); copy.financials = calculateBudget(copy); copy.versions = [{ id: randomUUID(), budgetId: copy.id, version: 1, snapshot: JSON.parse(JSON.stringify(copy)), createdAt: now, createdByUserId: req.user!.id }]; db.budgets.unshift(copy); await db.persistNow(); res.status(201).json(copy); });
apiRouter.post('/budgets/:id/convert', async (req: AuthenticatedRequest, res: Response) => { if (!budgetActor(req)) return res.status(403).json({ error: 'Sem permissão.' }); const budget: any = budgetForRequest(req, req.params.id); if (!budget) return res.status(404).json({ error: 'Orçamento não encontrado.' }); if (budget.convertedFreightId) return res.json({ budget, freightId: budget.convertedFreightId, idempotent: true }); if (req.user?.role !== 'SUPER_ADMIN' && budget.status !== 'APROVADO') return res.status(409).json({ error: 'Apenas orçamento aprovado pode virar frete.' });
  const missingFields: string[] = [];
  if (!String(budget.origin?.city || '').trim()) missingFields.push('origin.city (cidade de origem)');
  if (!String(budget.origin?.state || '').trim()) missingFields.push('origin.state (UF de origem)');
  if (!String(budget.destination?.city || '').trim()) missingFields.push('destination.city (cidade de destino)');
  if (!String(budget.destination?.state || '').trim()) missingFields.push('destination.state (UF de destino)');
  if (!(Number(budget.financials?.totalFreight) > 0)) missingFields.push('financials.totalFreight (valor total do frete)');
  if (missingFields.length) return res.status(409).json({ error: `Orçamento aprovado incompleto para virar frete. Campos faltantes: ${missingFields.join(', ')}.`, missingFields });
  const now = new Date().toISOString(); const inferredCargoType = ['VEICULO', 'GERAL', 'FRAGIL', 'REFRIGERADA', 'PERIGOSA', 'ALIMENTOS', 'CONSTRUCAO', 'MAQUINARIO', 'GRAOS'].includes(String(budget.cargoType || '').toUpperCase()) ? String(budget.cargoType).toUpperCase() : 'GERAL'; const freight: any = { id: randomUUID(), code: `FRT-${new Date().getFullYear()}-${String(db.freights.length + 1).padStart(4, '0')}`, tenantId: budget.tenantId, tenantName: db.tenants.find(t => t.id === budget.tenantId)?.name, origin: budget.origin, destination: budget.destination, distanceKm: budget.distanceKm, routeGeometry: budget.routeGeometry, cargo: { description: budget.cargoType || 'Carga geral', type: inferredCargoType, weightKg: budget.weightKg, volumeCount: budget.quantity, notes: budget.notes, requiresInsurance: Number(budget.insurance || 0) > 0 }, requirements: { vehicleType: budget.vehicleType || 'TRUCK', bodyTypeRequired: budget.bodyType || undefined, bodyTypeOther: budget.bodyType === 'OUTRO' ? budget.bodyTypeOther || undefined : undefined, minCapacityKg: budget.weightKg }, payment: { price: budget.financials.totalFreight, clientRevenue: budget.financials.totalFreight, driverCost: budget.financials.driverPaid, paymentMethod: 'A_VISTA', tollIncluded: Number(budget.tolls || 0) > 0, notes: budget.priceTableReference || budget.notes }, status: 'AGUARDANDO_APROVACAO', statusHistory: [{ status: 'AGUARDANDO_APROVACAO', timestamp: now, changedByUserId: req.user!.id, changedByName: req.user!.name, notes: 'Frete gerado a partir de orçamento e aguardando aprovação administrativa.' }], createdByUserId: req.user!.id, createdByName: req.user!.name, requestedBudgetId: budget.id, createdAt: now, updatedAt: now, customData: { budgetId: budget.id, budgetCode: budget.code, budgetStatus: budget.status, budgetVersion: budget.version, budgetFinancials: budget.financials, budgetTaxes: budget.taxes, budgetExpenses: budget.expenses, source: 'BUDGET_CONVERSION' }, publicTrackingEnabled: false, publicTrackingToken: randomBytes(16).toString('hex') }; db.freights.unshift(freight); notifyFreightAvailable(freight); budget.convertedFreightId = freight.id; budget.status = 'CONVERTIDO'; budget.updatedAt = now; await db.persistNow(); res.status(201).json({ budget, freightId: freight.id, idempotent: false }); });
apiRouter.delete('/budgets/:id', async (req: AuthenticatedRequest, res: Response) => { if (!budgetActor(req)) return res.status(403).json({ error: 'Sem permissão.' }); const budget: any = budgetForRequest(req, req.params.id); if (!budget) return res.status(404).json({ error: 'Orçamento não encontrado.' }); if (budget.status === 'CONVERTIDO') return res.status(409).json({ error: 'Orçamento convertido não pode ser apagado.' }); budget.status = 'CANCELADO'; budget.updatedAt = new Date().toISOString(); await db.persistNow(); res.json(budget); });
