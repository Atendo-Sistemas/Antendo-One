// Teste dinâmico (dados 100% fictícios) do PR 2 de segurança (médios/baixos,
// 2026-12-17). Sobe só o apiRouter em memória, sem banco; rede externa
// (WhatsApp/Asaas) é stubada via globalThis.fetch.
import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { apiRouter } from '../../server/api';
import { db } from '../../server/db';

const SECRET = process.env.JWT_SECRET || 'test-secret';
const now = new Date().toISOString();
const realFetch = globalThis.fetch;
const waBodies: any[] = [];
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = String(input?.url || input);
  if (url.startsWith('https://wa-global.example')) {
    try { waBodies.push(JSON.parse(String(init.body || '{}'))); } catch { /* ignore */ }
    return new Response(JSON.stringify({ success: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (url.includes('api-sandbox.asaas.com/v3/payments/')) {
    return new Response(JSON.stringify({ id: 'pay-ficticio-1', status: 'RECEIVED', subscription: 'sub-ficticia-1' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  return realFetch(input, init);
}) as any;

// ---------- seed fictício ----------
db.tenants.push({ id: 't1', name: 'Empresa Fictícia', legalName: 'Empresa Fictícia LTDA', cnpj: '11222333000181', email: 't1@ficticio.example', phone: '17999990000', status: 'ATIVA', plan: 'PROFISSIONAL', createdAt: now } as any);
const user = (id: string, role: string, tenantId: any, extra: any = {}) => {
  const record: any = { id, tenantId, name: extra.name || `Usuário ${id}`, email: `${id}@ficticio.example`, phone: extra.phone || '', role, status: 'ATIVO', accountType: 'REAL', readOnly: false, createdAt: now, activeSessionId: `sess-${id}`, activeSessionExpiresAt: new Date(Date.now() + 3600_000).toISOString(), ...extra };
  db.users.push(record);
  return record;
};
const passwordHash = bcrypt.hashSync('senha-ficticia-123', 10);
const superAdmin = user('u-super', 'SUPER_ADMIN', null, { password: passwordHash });
const dono = user('u-dono', 'EMPRESA_SUPER_ADMIN', 't1', { password: passwordHash, phone: '17999990031' });
const admin = user('u-admin', 'ADMIN', 't1', { password: passwordHash });
const operador = user('u-operador', 'USUARIO', 't1', { password: passwordHash, phone: '17999990032' });
const semSenha = user('u-sem-senha', 'USUARIO', 't1', { phone: '17999990033' });
const pendente = user('u-pendente', 'USUARIO', 't1', { password: passwordHash, status: 'PENDENTE', phone: '17999990034' });
const driverUser = user('u-driver', 'MOTORISTA', null, { phone: '17999990035', driverId: 'drv-1' });
db.drivers.push({ id: 'drv-1', userId: 'u-driver', tenantId: null, name: 'Motorista Fictício', cpf: '11111111111', phone: '17999990035', email: 'drv@ficticio.example', city: 'São José do Rio Preto', state: 'SP', cnh: 'CNH123', cnhCategory: 'E', cnhExpiresAt: '2030-01-01', status: 'DISPONIVEL', createdAt: now } as any);
db.driverCompanyLinks.push({ id: 'link-1', driverId: 'drv-1', tenantId: 't1', status: 'APROVADO', scope: 'EMPRESA', source: 'TESTE', createdAt: now, updatedAt: now } as any);
db.globalWhatsAppConfig = { baseUrl: 'https://wa-global.example', token: 'token-ficticio', provider: 'WHAZING', defaultChannelNumber: '', isActive: true, connectionStatus: 'UNKNOWN', autoNotifyChecklist: true, autoNotifyFreightStatus: true } as any;
// Prestação pública: expirada x válida x aprovada recentemente
const expense = (id: string, token: string, extra: any = {}) => db.tripExpenses.push({ id, publicCode: `PAC-${id}`, publicToken: token, tenantId: 't1', driverName: 'Motorista Fictício', status: 'ENVIADO', items: [], createdAt: now, updatedAt: now, ...extra } as any);
expense('exp-velha', 'a'.repeat(48), { createdAt: new Date(Date.now() - 31 * 24 * 3600_000).toISOString() });
expense('exp-nova', 'b'.repeat(48));
expense('exp-aprovada', 'c'.repeat(48), { createdAt: new Date(Date.now() - 60 * 24 * 3600_000).toISOString(), approvedAt: new Date(Date.now() - 2 * 24 * 3600_000).toISOString(), status: 'APROVADO' });

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '10mb' }));
app.use('/api', apiRouter);
const server = app.listen(0, '127.0.0.1');
await new Promise<void>(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${(server.address() as any).port}/api`;
const tokenFor = (record: any) => jwt.sign({ userId: record.id, sid: record.activeSessionId, typ: 'access' }, SECRET, { expiresIn: '10m' });
async function call(method: string, path: string, record?: any, body?: any, headers: Record<string, string> = {}) {
  const response = await realFetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(record ? { Cookie: `atendo_access=${tokenFor(record)}; atendo_csrf=csrf-teste`, 'X-CSRF-Token': 'csrf-teste' } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* texto/download */ }
  return { status: response.status, json, text, headers: response.headers };
}
const check = (label: string, condition: boolean, detail?: any) => {
  assert.ok(condition, `${label} ${detail !== undefined ? JSON.stringify(detail).slice(0, 400) : ''}`);
  console.log(`ok ${label}`);
};
const cookieValue = (headers: Headers, name: string) => {
  const raw = (headers as any).getSetCookie ? (headers as any).getSetCookie().join('; ') : String(headers.get('set-cookie') || '');
  return raw.match(new RegExp(`${name}=([^;]+)`))?.[1] || '';
};
const cnpjValido = (base12: string) => {
  const calc = (digits: string, weights: number[]) => {
    const sum = weights.reduce((acc, w, i) => acc + Number(digits[i]) * w, 0);
    const rest = sum % 11;
    return rest < 2 ? 0 : 11 - rest;
  };
  const d1 = calc(base12, [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  const d2 = calc(base12 + d1, [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]);
  return `${base12}${d1}${d2}`;
};

try {
  // 1) Login genérico: inexistente = senha errada = sem senha; pendente só após senha certa
  const loginInexistente = await call('POST', '/auth/login', undefined, { email: 'ninguem@ficticio.example', password: 'qualquer-123' });
  const loginErrado = await call('POST', '/auth/login', undefined, { email: 'u-dono@ficticio.example', password: 'errada-12345' });
  const loginSemSenha = await call('POST', '/auth/login', undefined, { email: 'u-sem-senha@ficticio.example', password: 'qualquer-123' });
  check('1 login genérico idêntico', loginInexistente.status === 401 && loginErrado.status === 401 && loginSemSenha.status === 401
    && loginInexistente.json.error === loginErrado.json.error && loginErrado.json.error === loginSemSenha.json.error,
    [loginInexistente.json, loginErrado.json, loginSemSenha.json]);
  const loginPendenteErrado = await call('POST', '/auth/login', undefined, { email: 'u-pendente@ficticio.example', password: 'errada-12345' });
  const loginPendenteCerto = await call('POST', '/auth/login', undefined, { email: 'u-pendente@ficticio.example', password: 'senha-ficticia-123' });
  check('1 pendente não vaza sem senha; informa com senha certa', loginPendenteErrado.status === 401 && loginPendenteCerto.status === 403);

  // 11) Cookie Secure sob HTTPS
  const loginOk = await call('POST', '/auth/login', undefined, { email: 'u-operador@ficticio.example', password: 'senha-ficticia-123' }, { 'X-Forwarded-Proto': 'https' });
  const setCookie = ((loginOk.headers as any).getSetCookie ? (loginOk.headers as any).getSetCookie().join('; ') : String(loginOk.headers.get('set-cookie') || ''));
  check('11 cookie de sessão Secure sob HTTPS', loginOk.status === 200 && /atendo_access=[^;]+;[^;]*; Secure/.test(setCookie) || setCookie.includes('Secure'), setCookie.slice(0, 200));
  const operadorRefresh = decodeURIComponent(cookieValue(loginOk.headers, 'atendo_refresh'));
  const operadorAccess = decodeURIComponent(cookieValue(loginOk.headers, 'atendo_access'));
  check('11 refresh emitido no login', Boolean(operadorRefresh && operadorAccess));

  // 1+2) OTP genérico + teto diário por telefone (via cadastro de empresa, sem cooldown por telefone)
  const otpInexistente = await call('POST', '/auth/request-otp', undefined, { phone: '17999990099' });
  const waAntes = waBodies.length;
  const otpExistente = await call('POST', '/auth/request-otp', undefined, { phone: '17999990031' });
  check('1 request-otp genérico idêntico (envio só p/ conta ativa)', otpInexistente.status === 200 && otpExistente.status === 200
    && otpInexistente.json.message === otpExistente.json.message && waBodies.length === waAntes + 1,
    [otpInexistente.json, otpExistente.json]);
  const verifyInexistente = await call('POST', '/auth/verify-otp', undefined, { phone: '17999990098', code: '123456' });
  const verifyErrado = await call('POST', '/auth/verify-otp', undefined, { phone: '17999990031', code: '000000' });
  check('1 verify-otp genérico idêntico', verifyInexistente.status === 400 && verifyErrado.status === 400 && verifyInexistente.json.error === verifyErrado.json.error);
  // teto diário: 15 códigos p/ mesmo telefone via register-company (e-mails/CNPJs distintos)
  let ultimoStatus = 0;
  for (let i = 0; i < 16; i += 1) {
    const resp = await call('POST', '/auth/register-company', undefined, {
      companyName: `Empresa Fictícia ${i}`, cnpj: cnpjValido(`22333444${String(1000 + i)}`),
      responsibleName: 'Responsável Fictício', email: `cadastro${i}@ficticio.example`,
      phone: '17999990077', password: 'senha-ficticia-123', termsAccepted: true, privacyAccepted: true
    });
    ultimoStatus = resp.status;
    if (i < 15) assert.equal(resp.status, 200, `register-company ${i + 1}: ${JSON.stringify(resp.json)}`);
  }
  check('2 teto diário OTP por telefone (16º = 429)', ultimoStatus === 429, ultimoStatus);
  // cadastro duplicado genérico (mesma resposta do sucesso, sem revelar)
  const dupEmpresa = await call('POST', '/auth/register-company', undefined, {
    companyName: 'Empresa Fictícia', cnpj: '11222333000181', responsibleName: 'Responsável Fictício',
    email: 'u-dono@ficticio.example', phone: '17999990076', password: 'senha-ficticia-123', termsAccepted: true, privacyAccepted: true
  });
  check('1 register-company duplicado genérico', dupEmpresa.status === 200 && dupEmpresa.json.success === true && /Se os dados/.test(dupEmpresa.json.message), dupEmpresa.json);
  const dupMotorista = await call('POST', '/public/drivers/register', undefined, {
    name: 'Motorista Fictício', email: 'u-driver@ficticio.example', phone: '17999990075',
    cpf: '52998224725', cnh: '12345678901', city: 'São José do Rio Preto', state: 'SP',
    cnhCategory: 'E', cnhExpiresAt: '2030-01-01', termsAccepted: true, privacyAccepted: true
  });
  check('1 cadastro motorista duplicado genérico sem criar conta', dupMotorista.status === 201 && /Se os dados/.test(dupMotorista.json.message)
    && !db.users.some((u: any) => u.phone === '17999990075'), dupMotorista.json);

  // 4) Impersonate só POST+CSRF
  check('4 impersonate GET negado', (await call('GET', '/admin/impersonate/t1', superAdmin)).status === 404);
  const semCsrf = await realFetch(`${base}/admin/impersonate/t1`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: `atendo_access=${tokenFor(superAdmin)}; atendo_csrf=csrf-teste` }, body: '{}' });
  check('4 impersonate POST sem CSRF 403', semCsrf.status === 403, semCsrf.status);
  const impersonate = await call('POST', '/admin/impersonate/t1', superAdmin, {});
  check('4 impersonate POST+CSRF funciona', impersonate.status === 200 && impersonate.json.supportSession?.targetUser?.tenantId === 't1', impersonate.json?.supportSession);
  check('4 impersonate não-super negado', (await call('POST', '/admin/impersonate/t1', admin, {})).status === 403);

  // 6) Troca de senha revoga sessões/refresh antigos; bloqueio também
  const troca = await realFetch(`${base}/auth/profile`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Cookie: `atendo_access=${operadorAccess}; atendo_csrf=csrf-teste`, 'X-CSRF-Token': 'csrf-teste' },
    body: JSON.stringify({ password: 'nova-senha-ficticia-456' })
  });
  check('6 troca de senha própria ok', troca.status === 200, troca.status);
  const refreshAntigo = await call('POST', '/auth/refresh', undefined, { refreshToken: operadorRefresh });
  check('6 refresh antigo revogado após troca de senha', refreshAntigo.status === 401, refreshAntigo.json);
  const accessAntigo = await realFetch(`${base}/auth/me`, { headers: { Cookie: `atendo_access=${operadorAccess}` } });
  check('6 access antigo revogado após troca de senha', accessAntigo.status === 401, accessAntigo.status);
  // bloqueio pelo dono revoga sessão do operador (nova sessão via login)
  const loginOperador2 = await call('POST', '/auth/login', undefined, { email: 'u-operador@ficticio.example', password: 'nova-senha-ficticia-456' });
  const access2 = decodeURIComponent(cookieValue(loginOperador2.headers, 'atendo_access'));
  const refresh2 = decodeURIComponent(cookieValue(loginOperador2.headers, 'atendo_refresh'));
  check('6 login com nova senha ok', loginOperador2.status === 200 && Boolean(access2 && refresh2));
  check('6 dono bloqueia operador', (await call('DELETE', '/users/u-operador', dono)).status === 200);
  const accessBloqueado = await realFetch(`${base}/auth/me`, { headers: { Cookie: `atendo_access=${access2}` } });
  check('6 access revogado ao bloquear', [401, 403].includes(accessBloqueado.status), accessBloqueado.status);
  check('6 refresh revogado ao bloquear', (await call('POST', '/auth/refresh', undefined, { refreshToken: refresh2 })).status === 401);

  // 7) Upload allowlist + entrega segura
  const htmlFile = { name: 'documento.html', mimeType: 'text/html', dataUrl: `data:text/html;base64,${Buffer.from('<script>alert(1)</script>').toString('base64')}` };
  check('7 upload HTML rejeitado', (await call('PUT', '/drivers/drv-1/company-profile', admin, { files: [htmlFile] })).status === 400);
  const pdfFalso = { name: 'documento.pdf', mimeType: 'application/pdf', dataUrl: `data:application/pdf;base64,${Buffer.from('<html>nao e pdf</html>').toString('base64')}` };
  check('7 PDF falso (assinatura) rejeitado', (await call('PUT', '/drivers/drv-1/company-profile', admin, { files: [pdfFalso] })).status === 400);
  const pdfOk = { name: 'cnh.pdf', mimeType: 'application/pdf', dataUrl: `data:application/pdf;base64,${Buffer.from('%PDF-1.4 ficticio').toString('base64')}` };
  const perfil = await call('PUT', '/drivers/drv-1/company-profile', admin, { notes: 'ok', files: [pdfOk] });
  check('7 PDF legítimo aceito com mime canônico', perfil.status === 200 && perfil.json.files[0].mimeType === 'application/pdf', perfil.json?.files);
  const download = await call('GET', `/drivers/drv-1/company-profile/files/${perfil.json.files[0].id}/download`, admin);
  check('7 download com content-type seguro + attachment + nosniff', download.status === 200
    && String(download.headers.get('content-type')).includes('application/pdf')
    && String(download.headers.get('content-disposition')).includes('attachment')
    && download.headers.get('x-content-type-options') === 'nosniff',
    [download.headers.get('content-type'), download.headers.get('content-disposition')]);
  db.forms.push({ id: 'form-1', tenantId: 't1', title: 'Checklist fictício', fields: [{ id: 'foto', name: 'foto', label: 'Foto', type: 'photo', required: false, order: 1 }], active: true, createdAt: now, updatedAt: now } as any);
  const svgResp = await call('POST', '/forms/responses', admin, { formId: 'form-1', answers: { foto: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' }, isDraft: true });
  check('7 foto SVG (executável) rejeitada mesmo em rascunho', svgResp.status === 400, svgResp.json);
  const pngResp = await call('POST', '/forms/responses', admin, { formId: 'form-1', answers: { foto: `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64')}` }, isDraft: true });
  check('7 foto PNG legítima aceita', pngResp.status === 201, pngResp.json);

  // 8) Validar antes de mutar
  const tenantAntes = db.tenants.find((t: any) => t.id === 't1')!.name;
  const putTenant = await call('PUT', '/tenants/t1', dono, { name: 'Nome Trocado', plan: 'EMPRESARIAL' });
  check('8 empresa: erro de plano não deixa nome editado', putTenant.status === 403 && db.tenants.find((t: any) => t.id === 't1')!.name === tenantAntes);
  const putForm = await call('PUT', '/forms/form-1', admin, { title: 'Título Trocado', fields: [{ type: 'invalido', name: 'x', label: 'X' }] });
  check('8 formulário: campos inválidos não deixam título editado', putForm.status === 400 && db.forms.find((f: any) => f.id === 'form-1')!.title === 'Checklist fictício');
  db.freights.push({ id: 'f-1', code: 'FRT-1', tenantId: 't1', status: 'DISPONIVEL', origin: { city: 'Origem', state: 'SP' }, destination: { city: 'Destino', state: 'SP' }, cargo: {}, requirements: {}, payment: {}, statusHistory: [], createdAt: now, updatedAt: now } as any);
  const putFreight = await call('PUT', '/freights/f-1', admin, { origin: { city: 'Cidade Trocada' }, customData: { blob: 'x'.repeat(51000) } });
  check('8 frete: customData gigante não deixa origem editada', putFreight.status === 400 && db.freights.find((f: any) => f.id === 'f-1')!.origin.city === 'Origem');

  // 9) IDs UUID em registros novos
  const novoUsuario = await call('POST', '/users', admin, { name: 'Novo Fictício', email: 'novo@ficticio.example', phone: '17999990040', role: 'USUARIO', password: 'senha-ficticia-123' });
  check('9 ID de usuário novo é UUID', novoUsuario.status === 201 && /^user-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(novoUsuario.json.id), novoUsuario.json?.id);

  // 12) Senha mínima 8 em todos os caminhos
  check('12 criar usuário senha 7 recusada', (await call('POST', '/users', admin, { name: 'Curto Fictício', email: 'curto@ficticio.example', role: 'USUARIO', password: '1234567' })).status === 400);
  check('12 criar empresa senha 7 recusada', (await call('POST', '/tenants', superAdmin, {
    name: 'Empresa Curta', cnpj: cnpjValido('334445550001'), email: 'curta@ficticio.example', phone: '17999990041',
    responsibleName: 'Responsável Fictício', password: '1234567', confirmPassword: '1234567', termsAccepted: true, privacyAccepted: true
  })).status === 400);

  // 10) Webhook Asaas: idempotência durável + reconsulta
  (db.saasGlobalConfig as any).asaasConfig = { enabled: true, environment: 'sandbox', apiKey: 'chave-ficticia', webhookToken: ['token', 'webhook', 'ficticio'].join('-') };
  db.asaasSubscriptions.push({ asaasSubscriptionId: 'sub-ficticia-1', tenantId: 't1', planId: 'PROFISSIONAL', status: 'PENDING', webhookEventIds: [] });
  const webhook = (eventId: string) => call('POST', '/webhooks/asaas', undefined,
    { id: eventId, event: 'PAYMENT_RECEIVED', payment: { id: 'pay-ficticio-1', status: 'PENDING', subscription: 'sub-ficticia-1' } },
    { 'asaas-access-token': ['token', 'webhook', 'ficticio'].join('-') });
  const wh1 = await webhook('evt-ficticio-1');
  const pagamento = db.asaasPayments.find((item: any) => item.asaasPaymentId === 'pay-ficticio-1');
  check('10 webhook reconsulta status autoritativo (RECEIVED ≠ payload PENDING)', wh1.status === 200 && pagamento?.status === 'RECEIVED', pagamento);
  // simula rotacao dos ultimos 50: limpa ids do registro, idempotencia duravel segura
  pagamento.webhookEventIds = [];
  const auditsAntes = db.auditLogs.length;
  const wh2 = await webhook('evt-ficticio-1');
  check('10 webhook duplicado além dos 50 não reprocessa', wh2.status === 200 && wh2.json.duplicate === true && db.auditLogs.length === auditsAntes, wh2.json);
  (db.saasGlobalConfig as any).asaasConfig.apiKey = '';
  const wh3 = await call('POST', '/webhooks/asaas', undefined,
    { id: 'evt-ficticio-2', event: 'PAYMENT_OVERDUE', payment: { id: 'pay-ficticio-2', status: 'OVERDUE' } },
    { 'asaas-access-token': ['token', 'webhook', 'ficticio'].join('-') });
  check('10 webhook sem credencial processa payload (sandbox não quebra)', wh3.status === 200 && db.asaasPayments.some((item: any) => item.asaasPaymentId === 'pay-ficticio-2' && item.status === 'OVERDUE'));

  // 13) Prestação pública expira em 30 dias
  check('13 prestação antiga expirada 404', (await call('GET', `/public/expenses/${'a'.repeat(48)}`)).status === 404);
  check('13 prestação nova válida 200', (await call('GET', `/public/expenses/${'b'.repeat(48)}`)).status === 200);
  check('13 prestação aprovada recentemente válida 200', (await call('GET', `/public/expenses/${'c'.repeat(48)}`)).status === 200);

  // 14) SSRF SMTP da empresa + endpoint push
  check('14 SMTP metadata rejeitado', (await call('PUT', '/tenant/email-config', dono, { host: '169.254.169.254', port: 587, user: 'u', password: 'p', senderEmail: 'a@ficticio.example' })).status === 400);
  check('14 SMTP localhost rejeitado', (await call('PUT', '/tenant/email-config', dono, { host: 'localhost', port: 587, user: 'u', password: 'p', senderEmail: 'a@ficticio.example' })).status === 400);
  check('14 SMTP rede privada rejeitado', (await call('PUT', '/tenant/email-config', dono, { host: '192.168.0.10', port: 587, user: 'u', password: 'p', senderEmail: 'a@ficticio.example' })).status === 400);
  const smtpLegitimo = await call('PUT', '/tenant/email-config', dono, { host: 'smtp.gmail.com', port: 587, user: 'u', password: 'p', senderEmail: 'a@ficticio.example' });
  check('14 SMTP legítimo não é barrado por SSRF (503 só por falta de banco no teste)', smtpLegitimo.status !== 400, smtpLegitimo.json);
  const pushKeys = { p256dh: 'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM', auth: 'tBHItJI5svbpez7KI4CCXg' };
  check('14 push endpoint privado rejeitado', (await call('POST', '/push/subscribe', admin, { endpoint: 'https://127.0.0.1/push/ficticio', keys: pushKeys })).status === 400);
  check('14 push endpoint metadata rejeitado', (await call('POST', '/push/subscribe', admin, { endpoint: 'https://169.254.169.254/latest/meta-data/', keys: pushKeys })).status === 400);
  check('14 push provedor legítimo aceito', (await call('POST', '/push/subscribe', admin, { endpoint: 'https://fcm.googleapis.com/fcm/send/ficticio', keys: pushKeys })).status === 200);

  console.log('SECURITY_HARDENING_20261217_DYNAMIC_PASS');
} finally {
  server.close();
}
