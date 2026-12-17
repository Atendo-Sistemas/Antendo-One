// PR 2 de segurança (médios/baixos, 2026-12-17): invariantes estáticas +
// parte dinâmica com dados fictícios (helpers/security-hardening-20261217.ts).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const api = read('server/api.ts');
const server = read('server.ts');
const dashboard = read('src/components/superadmin/SuperAdminDashboard.tsx');

// 1) Mensagens genéricas sem revelar existência
for (const vazamento of [
  'Nenhum usuário cadastrado com este telefone',
  'Usuário não encontrado para este telefone',
  'Este usuário deve acessar pelo código OTP',
  'Nenhum cadastro pendente encontrado para este e-mail',
  'Este CPF ou CNH já possui cadastro'
]) {
  assert.ok(!api.includes(vazamento), `mensagem que revela existência restou: ${vazamento}`);
}
assert.match(api, /GENERIC_LOGIN_ERROR/);
assert.match(api, /GENERIC_OTP_RESPONSE/);

// 2) Teto diário OTP nomeado
assert.match(api, /OTP_DAILY_LIMIT_PER_PHONE = 15/);
assert.match(api, /otpDailyLimitReached/);

// 3) Rate limit por conta, sem bloqueio auto-perpetuante
assert.match(server, /accountRateKey/);
assert.match(server, /AUTH_FAILURES_BEFORE_BLOCK = 5/);
assert.match(server, /res\.statusCode === 401/);
assert.ok(!server.includes('[401, 403, 429].includes(res.statusCode)'), '403/429 não podem alimentar bloqueio');

// 4) Impersonate POST + CSRF, sem GET clicável
assert.match(api, /apiRouter\.post\('\/admin\/impersonate\/:tenantId'/);
assert.ok(!api.includes("apiRouter.get('/admin/impersonate"), 'impersonate GET não pode restar');
assert.ok(!dashboard.includes('/api/admin/impersonate/'), 'front não pode abrir impersonate via GET');
assert.match(dashboard, /impersonateTenant/);

// 5) Body pequeno nas rotas públicas/login/OTP, uploads nas rotas próprias
assert.match(server, /PUBLIC_BODY_LIMIT = '64kb'/);
assert.match(server, /isSmallBodyRoute/);
assert.ok(server.includes("express.json({ limit: '10mb' })"), 'limite geral p/ uploads legítimos deve restar');

// 6) Revogar sessões/refresh ao trocar senha e bloquear
assert.match(api, /function revokeUserSessions/);
assert.match(read('server/db.ts'), /revokeRefreshTokensForUser/);
assert.ok((api.match(/revokeUserSessions\(/g) || []).length >= 4, 'revogação deve cobrir troca de senha e bloqueio');

// 7) Upload allowlist + entrega segura
assert.match(api, /UPLOAD_ALLOWLIST/);
assert.match(api, /validateUploadedFile/);
assert.match(api, /containsUnsafeDataUrl/);
assert.match(api, /company-profile\/files\/:fileId\/download/);
assert.match(api, /Content-Disposition.*attachment/);

// 9) IDs UUID, sem timestamp previsível em registro novo
assert.ok(!/`[a-z-]+-\$\{Date\.now\(\)\}`/.test(api), 'ID só com timestamp restou na API');
assert.ok(!/`[a-z-]+-\$\{Date\.now\(\)\}`/.test(read('server/db.ts')), 'ID só com timestamp restou no db');

// 10) Webhook Asaas: reconsulta + idempotência durável
assert.match(api, /ASAAS_WEBHOOK_EVENT_RETENTION_MS/);
assert.match(api, /asaasWebhookEvents/);
assert.match(api, /ASAAS_WEBHOOK_RECONSULT_FAILED/);

// 11) Cookie Secure + CSP connect-src fechada (Mapbox/WhatsApp preservados)
assert.match(api, /const secure = requestIsHttps \|\| process\.env\.NODE_ENV === 'production'/);
assert.match(server, /connect-src 'self' https:\/\/api\.mapbox\.com https:\/\/events\.mapbox\.com https:\/\/off\.atendo\.log\.br;/);
assert.ok(!server.includes("connect-src 'self' https: wss:;"), 'connect-src aberta não pode restar');

// 12) Senha mínima 8 nomeada em todos os caminhos
assert.match(api, /MIN_PASSWORD_LENGTH = 8/);
assert.ok(!/length < 6/.test(api), 'senha mínima 6 não pode restar');

// 13) Prestação pública com expiração padrão de 30 dias
assert.match(api, /PUBLIC_EXPENSE_EXPIRY_MS = 30 \* 24/);
assert.match(api, /publicExpenseLinkValid/);

// 14) SSRF SMTP/push contra faixas privadas/metadata
assert.match(api, /hostResolvesToPrivateAddress/);
assert.ok((api.match(/hostResolvesToPrivateAddress\(/g) || []).length >= 5, 'SSRF deve cobrir SMTP empresa/global/teste e push');

// Parte dinâmica isolada do PostgreSQL do CI (100% memória, dados fictícios).
const { DATABASE_URL, DB_HOST, DB_PORT, DB_NAME, DB_USER, DB_PASSWORD, RLS_TEST_DATABASE_URL, ...cleanEnv } = process.env;
const result = spawnSync(process.execPath, ['--import', 'tsx', 'tests/helpers/security-hardening-20261217.ts'], {
  cwd: root,
  env: { ...cleanEnv, NODE_ENV: 'test', JWT_SECRET: 'segredo-ficticio-de-teste-20261217' },
  encoding: 'utf8',
  timeout: 110_000
});
if (result.stdout) process.stdout.write(result.stdout);
if (result.status !== 0) {
  if (result.stderr) process.stderr.write(result.stderr);
  throw new Error(`Teste dinâmico de hardening falhou (exit ${result.status}).`);
}
console.log('security-hardening-20261217 ok');
