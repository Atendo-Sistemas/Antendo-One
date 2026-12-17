const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const api = read('server/api.ts');
const db = read('server/db.ts');
const pushClient = read('src/services/pushClient.ts');
const app = read('src/App.tsx');

function section(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(start >= 0, `Marcador inicial ausente: ${startMarker}`);
  assert.ok(end >= 0, `Marcador final ausente: ${endMarker}`);
  return source.slice(start, end);
}

// 1. Usuário BLOQUEADO não autentica nem mantém sessão.
const middleware = section(api, 'export function authMiddleware', '// Helper to safely strip');
assert.match(middleware, /foundUser\.status === 'BLOQUEADO'/, 'Middleware deve barrar usuário bloqueado com sessão ativa.');
const login = section(api, "apiRouter.post('/auth/login'", "apiRouter.post('/auth/refresh'");
assert.match(login, /targetUser\.status === 'BLOQUEADO'/, 'Login por senha deve barrar usuário bloqueado.');
const requestOtp = section(api, "apiRouter.post('/auth/request-otp'", '// Verify WhatsApp OTP');
assert.match(requestOtp, /targetUser\.status !== 'ATIVO'/, 'Pedido de OTP deve barrar bloqueado/pendente com resposta genérica (PR2).');
const verifyOtp = section(api, "apiRouter.post('/auth/verify-otp'", 'interface AtendoProvisionResult');
assert.match(verifyOtp, /targetUser\.status === 'BLOQUEADO'/, 'Verificação de OTP deve barrar usuário bloqueado.');

// 2. Lookup global de motorista: só administradores reais e dados mascarados
// sem vínculo aprovado com a empresa consultante.
const lookup = section(api, "apiRouter.get('/drivers/lookup'", "apiRouter.get('/drivers/directory'");
assert.match(lookup, /canManageTenantDirectory\(req\.user\)/, 'Lookup deve exigir papel administrativo.');
assert.match(lookup, /isTestOrDemoUser\(req\.user\)/, 'Lookup deve barrar perfis de teste/demo.');
assert.match(lookup, /sanitizeDriverLookupMasked/, 'Lookup sem vínculo aprovado deve mascarar documentos/contato.');
assert.match(api, /function sanitizeDriverLookupMasked/, 'Serializador mascarado do lookup deve existir.');

// 3. Lookup de cliente por CNPJ não usa cadastro de outra empresa.
const clientLookup = section(api, "apiRouter.get('/clients/cnpj/:cnpj/lookup'", "apiRouter.get('/clients',");
assert.match(clientLookup, /client\.tenantId === targetTenantId/, 'Cliente armazenado só pode vir da própria empresa.');

// 4. Disparo WhatsApp arbitrário só para administradores reais, sem resposta crua.
const notify = section(api, "apiRouter.post('/integrations/whatsapp/notify'", '// Get Form Responses');
assert.match(notify, /DIRECTORY_ADMIN_ROLES\.includes\(req\.user\.role\)/, 'Notify deve exigir papel administrativo.');
assert.ok(!notify.includes('gatewayResponse'), 'Notify não deve devolver a resposta crua do gateway.');

// 5. Scripts de instalação só para SUPER_ADMIN.
for (const route of ['/installation/ssh-script', '/installation/portainer-stack']) {
  const start = api.indexOf(`apiRouter.get('${route}'`);
  assert.ok(start >= 0, `Rota ausente: ${route}`);
  assert.match(api.slice(start, start + 400), /req\.user\?\.role !== 'SUPER_ADMIN'/, `${route} deve exigir SUPER_ADMIN.`);
}

// 6. Web Push usa cookie HttpOnly + CSRF, sem Bearer de token inexistente.
assert.ok(!pushClient.includes('getAuthToken'), 'Push não deve depender de token JS inexistente.');
assert.match(pushClient, /credentials: 'include'/, 'Push deve enviar o cookie de sessão.');
assert.match(pushClient, /X-CSRF-Token/, 'Push deve enviar o token CSRF.');

// 7. E-mail sem SMTP não é gravado como ENVIADO.
assert.match(api, /'NOT_CONFIGURED'/, 'Envio de e-mail deve sinalizar SMTP não configurado.');
assert.match(api, /SMTP não configurado ou inativo/, 'Delivery sem SMTP deve registrar o motivo real.');

// 8. Token do webhook Asaas comparado em tempo constante.
const asaasWebhook = section(api, '// Asaas webhook:', '// Public SEO/content endpoints.');
assert.match(asaasWebhook, /timingSafeEqual\(configuredTokenBuffer, receivedTokenBuffer\)/, 'Webhook Asaas deve comparar token em tempo constante.');
assert.ok(!asaasWebhook.includes('receivedToken !== configuredToken'), 'Webhook Asaas não deve comparar token com !==.');

// 9. Histórico GPS persiste no snapshot com retenção limitada.
const serialize = section(db, 'private serializeState()', 'private async hydrateFromPostgres()');
assert.match(serialize, /freightLocations: persistedFreightLocations/, 'Snapshot deve incluir o histórico GPS.');
assert.match(serialize, /GPS_RETENTION_DAYS/, 'Snapshot GPS deve respeitar a retenção configurada.');

// 10. Aba Paradas alcançável pelos papéis de empresa e Super Admin.
assert.match(app, /'company-stops'/, 'Aba company-stops deve estar liberada em canAccessTab.');

console.log('v1882 security audit invariants: ok');
