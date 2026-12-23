// AO-01 (interino) + AO-03 (MFA/recuperação) — auditoria 2026-12-23.
// AO-01: enquanto o estado vive num app_state único (migração relacional/RLS
// é decisão+janela do dono), nenhuma rota nova pode nascer sem classificação:
// públicas são lista fechada e toda rota com :id precisa referenciar guarda
// de tenant/papel/propriedade no handler.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const api = fs.readFileSync(path.join(root, 'server/api.ts'), 'utf8');
const db = fs.readFileSync(path.join(root, 'server/db.ts'), 'utf8');
const login = fs.readFileSync(path.join(root, 'src/components/common/GuestInstitutionalPage.tsx'), 'utf8');
const profile = fs.readFileSync(path.join(root, 'src/components/common/UserProfileModal.tsx'), 'utf8');

// --- Inventário de rotas e lista pública fechada ---
const routeMatches = [...api.matchAll(/apiRouter\.(get|post|put|patch|delete)\('([^']+)'/g)];
assert.ok(routeMatches.length >= 200, `inventário de rotas encolheu: ${routeMatches.length}`);

const publicBlock = api.match(/const publicPaths = \[([\s\S]*?)\];/)[1];
const publicPaths = [...publicBlock.matchAll(/'([^']+)'/g)].map(m => m[1]).sort();
assert.deepEqual(publicPaths, [
  '/analytics/visit',
  '/auth/demo-session',
  '/auth/login',
  '/auth/mfa/verify',
  '/auth/password-reset/confirm',
  '/auth/password-reset/request',
  '/auth/refresh',
  '/auth/register-company',
  '/auth/register-driver',
  '/auth/request-otp',
  '/auth/switch-demo',
  '/auth/verify-otp',
  '/auth/verify-registration',
  '/health',
  '/internal/backups/event',
  '/mapbox/client-config',
  '/mapbox/directions',
  '/mapbox/geocode',
  '/mapbox/geocode-tracking',
  '/public/cep',
  '/public/drivers/register',
  '/public/mapbox/client-config',
  '/public/mapbox/geocode'
].sort(), 'rota pública nova exige revisão de segurança e atualização consciente desta lista');

// Toda rota com parâmetro de id referencia guarda de tenant/papel/dono.
const guardPattern = /tenantId|SUPER_ADMIN|req\.user|isPublicDemo|supportSession|driverId|userId|budgetForRequest|clientForRequest|budgetActor|canManage|sameTenantId/;
// Públicas por desenho: rastreio por token opaco do frete e conteúdo público.
const publicByDesign = new Set(['GET /public/content/:slug', 'GET /public/tracking/:token', 'GET /public/tracking/:token/events']);
const unguarded = [];
routeMatches.forEach((match, index) => {
  const [, method, routePath] = match;
  if (!routePath.includes(':')) return;
  const end = index + 1 < routeMatches.length ? routeMatches[index + 1].index : api.length;
  const body = api.slice(match.index, end);
  const label = `${method.toUpperCase()} ${routePath}`;
  if (!guardPattern.test(body) && !publicByDesign.has(label)) unguarded.push(label);
});
assert.deepEqual(unguarded, [], `rotas com :id sem guarda aparente: ${unguarded.join(', ')}`);

// --- AO-03: MFA opt-in nos dois caminhos de login, sem travar quem não ativou ---
assert.equal((api.match(/mfaEnabled === true\) \{\s*\n\s*return res\.json\(\{ mfaRequired: true/g) || []).length, 2,
  'senha e OTP precisam exigir o segundo fator de quem ativou MFA');
for (const route of ['/auth/mfa/enroll', '/auth/mfa/confirm', '/auth/mfa/disable', '/auth/mfa/verify',
                     '/auth/password-reset/request', '/auth/password-reset/confirm']) {
  assert.ok(api.includes(`apiRouter.post('${route}'`), `rota ausente: ${route}`);
}
// Segredo nunca em claro nem vazado ao cliente.
assert.match(db, /encryptMfaSecret/);
assert.match(api, /mfaSecretEnc, mfaRecoveryCodeHashes, mfaLastUsedStep, \.\.\.safeUser/);
// Recuperação só para telefone cadastrado, nunca número livre digitado.
assert.match(api, /normalizePhoneForLookup\(targetUser\.phone\)/);
assert.doesNotMatch(api, /password-reset[\s\S]{0,200}req\.body\?\.phone/);
// UI: esqueci-senha, etapa MFA e ativação no perfil.
assert.match(login, /Esqueci minha senha/);
assert.match(login, /handleVerifyMfa/);
assert.match(profile, /Verificação em duas etapas/);
assert.match(profile, /códigos de recuperação/);

// --- TOTP: vetor RFC 4226/6238 + anti-replay (execução real do módulo) ---
const script = `
  import('./server/totp.ts').then(m => {
    const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
    if (m.totpCodeForStep(secret, 1) !== '287082') throw new Error('vetor TOTP divergente');
    if (m.verifyTotpCode(secret, '287082', 0, 59000) !== 1) throw new Error('TOTP válido recusado');
    if (m.verifyTotpCode(secret, '287082', 1, 59000) !== null) throw new Error('replay aceito');
    if (m.verifyTotpCode(secret, '000000', 0, 59000) !== null) throw new Error('código errado aceito');
    const generated = m.generateTotpSecret();
    if (!/^[A-Z2-7]{32}$/.test(generated)) throw new Error('segredo gerado inválido');
    console.log('totp-ok');
  }).catch(err => { console.error(err); process.exit(1); });
`;
const out = execFileSync(process.execPath, ['--experimental-strip-types', '-e', script], { cwd: root, encoding: 'utf8' });
assert.match(out, /totp-ok/);

console.log('ok v1894-seguranca-ao01-ao03');
