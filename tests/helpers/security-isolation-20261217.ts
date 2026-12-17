// Teste dinâmico (dados 100% fictícios) dos fechamentos de segurança do PR 1
// (críticos+altos, 2026-12-17). Sobe só o apiRouter em memória, sem banco e
// sem rede: WhatsApp/Mapbox são stubados via globalThis.fetch.
import assert from 'node:assert/strict';
import express from 'express';
import jwt from 'jsonwebtoken';
import { apiRouter } from '../../server/api';
import { db } from '../../server/db';

const SECRET = process.env.JWT_SECRET || 'test-secret';
const now = new Date().toISOString();
const futureDate = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString().slice(0, 10);

// ---------- stub de rede externa ----------
const realFetch = globalThis.fetch;
let waFail = false;
const waBodies: any[] = [];
let mapboxCalls = 0;
globalThis.fetch = (async (input: any, init: any = {}) => {
  const url = String(input?.url || input);
  if (url.startsWith('https://wa-global.example')) {
    if (url.includes('/statuschannel')) {
      return new Response(JSON.stringify({ qrCode: 'QR-GLOBAL-FICTICIO', connected: false }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    try { waBodies.push(JSON.parse(String(init.body || '{}'))); } catch { /* ignore */ }
    if (waFail) return new Response(JSON.stringify({ error: 'stub fail' }), { status: 500, headers: { 'Content-Type': 'application/json' } });
    return new Response(JSON.stringify({ success: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (url.includes('api.mapbox.com')) {
    mapboxCalls += 1;
    return new Response(JSON.stringify({ features: [{ id: 'place.ficticio', place_name: 'Rua Fictícia, São José do Rio Preto - SP', text: 'Rua Fictícia', center: [-49.37, -21.81], context: [{ id: 'place.1', text: 'São José do Rio Preto' }, { id: 'region.1', text: 'São Paulo' }] }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  return realFetch(input, init);
}) as any;

// ---------- seed fictício ----------
const tenant = (id: string, extra: any = {}) => ({ id, name: `Empresa ${id}`, legalName: `Empresa ${id} LTDA`, cnpj: '00000000000100', email: `${id}@ficticio.example`, phone: '17999990000', status: 'ATIVA', plan: 'PROFISSIONAL', createdAt: now, ...extra });
db.tenants.push(tenant('t1') as any, tenant('t2', { publicTracking: { enabled: false, precision: 'APPROXIMATE', allowedFields: ['status'] } }) as any);

const user = (id: string, role: string, tenantId: any, extra: any = {}) => {
  const record: any = { id, tenantId, name: extra.name || `Usuário ${id}`, email: `${id}@ficticio.example`, phone: extra.phone || '', role, status: 'ATIVO', accountType: 'REAL', readOnly: false, createdAt: now, activeSessionId: `sess-${id}`, activeSessionExpiresAt: new Date(Date.now() + 3600_000).toISOString(), ...extra };
  db.users.push(record);
  return record;
};
const superAdmin = user('u-super', 'SUPER_ADMIN', null);
const dono = user('u-dono', 'EMPRESA_SUPER_ADMIN', 't1');
const admin = user('u-admin', 'ADMIN', 't1');
const admin2 = user('u-admin2', 'ADMIN', 't1');
const operador = user('u-operador', 'USUARIO', 't1');
const driverUser = user('u-driver', 'MOTORISTA', null, { name: 'Motorista Fictício', phone: '17999990010', driverId: 'drv-global' });
const pendingUser = user('u-pending', 'MOTORISTA', null, { name: 'Pendente Fictício', phone: '17999990011', driverId: 'drv-pending' });
const otherDriverUser = user('u-other', 'MOTORISTA', null, { name: 'Motorista Fictício', phone: '17999990012', driverId: 'drv-other' });
const existingInterestUser = user('u-existing', 'MOTORISTA', null, { name: 'Nome Original', phone: '17999990002', driverId: 'drv-existing' });

const driver = (id: string, userId: string, cpf: string, extra: any = {}) => {
  const record: any = { id, userId, tenantId: null, name: extra.name || `Motorista ${id}`, cpf, rg: 'RG-FICTICIO', birthDate: '1990-01-01', phone: extra.phone || '17999990010', email: `${id}@ficticio.example`, zipCode: '15000-000', address: 'Rua Secreta Fictícia, 123', city: 'São José do Rio Preto', state: 'SP', cnh: 'CNHFICTICIA123', cnhCategory: 'E', cnhExpiresAt: '2030-01-01', status: 'DISPONIVEL', rating: 5, completedTrips: 0, vehiclesCount: 1, createdAt: now, ...extra };
  db.drivers.push(record);
  return record;
};
driver('drv-global', 'u-driver', '11111111111', { name: 'Motorista Fictício' });
driver('drv-pending', 'u-pending', '22222222222', { name: 'Pendente Fictício', phone: '17999990011' });
driver('drv-other', 'u-other', '33333333333', { name: 'Motorista Fictício', phone: '17999990012' });
driver('drv-existing', 'u-existing', '44444444444', { name: 'Nome Original', phone: '17999990002' });
db.driverCompanyLinks.push(
  { id: 'link-global', driverId: 'drv-global', tenantId: 't1', status: 'APROVADO', scope: 'EMPRESA', source: 'TESTE', createdAt: now, updatedAt: now } as any,
  { id: 'link-pending', driverId: 'drv-pending', tenantId: 't1', status: 'PENDENTE', scope: 'EMPRESA', source: 'TESTE', createdAt: now, updatedAt: now } as any
);
db.vehicles.push(
  { id: 'veh-global', driverId: 'drv-global', tenantId: null, type: 'TRUCK', brand: 'Fictícia', model: 'Modelo', year: 2024, plate: 'AAA1A11', renavam: '111', capacityKg: 10000, bodyType: 'BAU', status: 'ATIVO', createdAt: now } as any,
  { id: 'veh-pending', driverId: 'drv-pending', tenantId: null, type: 'TRUCK', brand: 'Fictícia', model: 'Modelo', year: 2024, plate: 'BBB2B22', renavam: '222', capacityKg: 10000, bodyType: 'BAU', status: 'ATIVO', createdAt: now } as any
);

const freight = (id: string, extra: any = {}) => {
  const record: any = {
    id, code: `FRT-${id}`, tenantId: 't1', tenantName: 'Empresa t1', operationType: 'CARGA_GERAL',
    origin: { zipCode: '15000-000', address: 'Rua Coleta', number: '1', city: 'São José do Rio Preto', state: 'SP', date: futureDate, contactName: 'Contato Coleta', contactPhone: '17988880001' },
    destination: { zipCode: '01000-000', address: 'Rua Entrega', number: '2', city: 'São Paulo', state: 'SP', date: futureDate, contactName: 'Contato Entrega', contactPhone: '11988880002' },
    distanceKm: 450, cargo: { description: 'Carga fictícia', type: 'GERAL', weightKg: 1000, volumeCount: 1, notes: 'nota interna da carga' },
    requirements: { vehicleType: 'TRUCK', bodyTypeRequired: 'BAU', minCapacityKg: 1000, cnhMinCategory: 'C' },
    payment: { price: 1000, clientRevenue: 2000, driverCost: 900, paymentMethod: 'PIX', tollIncluded: true, notes: 'nota interna financeira' },
    status: 'DISPONIVEL', statusHistory: [{ status: 'DISPONIVEL', timestamp: now, changedByUserId: 'u-admin', changedByName: 'Admin', notes: 'nota interna do histórico' }],
    createdByUserId: 'u-admin', createdByName: 'Admin', createdAt: now, updatedAt: now,
    customData: { budgetId: 'orc-1', budgetFinancials: { profit: 999 }, budgetTaxes: { total: 111 } },
    publicListingEnabled: true, publicPriceVisibleToRegistered: true, publicInterestEnabled: true, publicPublishedAt: now,
    publicTrackingToken: 'f'.repeat(32), ...extra
  };
  db.freights.push(record);
  return record;
};
freight('f-disp');
freight('f-pub', { status: 'PUBLICADO', publicTrackingToken: 'e'.repeat(32) });
freight('f-assigned', { status: 'RESERVADO', assignedDriverId: 'drv-global', assignedDriverName: 'Motorista Fictício', publicTrackingToken: 'd'.repeat(32) });
freight('f-interest', { publicTrackingToken: 'a'.repeat(31) + '1' });
freight('f-nointerest', { publicInterestEnabled: false, publicTrackingToken: 'a'.repeat(31) + '2' });
freight('f-track-disabled', { tenantId: 't2', status: 'EM_TRANSITO', publicTrackingToken: 'a'.repeat(32) });
freight('f-track-expired', { status: 'ENTREGUE', deliveredAt: new Date(Date.now() - 8 * 24 * 3600_000).toISOString(), publicTrackingToken: 'b'.repeat(32) });
freight('f-track-ok', { status: 'ENTREGUE', deliveredAt: new Date(Date.now() - 24 * 3600_000).toISOString(), publicTrackingToken: 'c'.repeat(32) });

db.tripExpenses.push(
  { id: 'exp-1', tenantId: 't1', driverId: 'drv-global', driverName: 'Motorista Fictício', status: 'ENVIADO', items: [], createdAt: now, updatedAt: now } as any,
  { id: 'exp-2', tenantId: 't1', driverId: 'drv-other', driverName: 'Motorista Fictício', status: 'ENVIADO', items: [], createdAt: now, updatedAt: now } as any
);

db.globalWhatsAppConfig = { baseUrl: 'https://wa-global.example', token: 'token-global-ficticio', provider: 'WHAZING', defaultChannelNumber: '', isActive: true, connectionStatus: 'UNKNOWN', autoNotifyChecklist: true, autoNotifyFreightStatus: true } as any;
(db.saasGlobalConfig as any).mapboxConfig = { enabled: true, apiKey: 'pk.ficticio', defaultStyle: 'streets-v12', defaultZoom: 12 };

// ---------- app ----------
const app = express();
app.set('trust proxy', 1);
app.use(express.json());
app.use('/api', apiRouter);
const server = app.listen(0, '127.0.0.1');
await new Promise<void>(resolve => server.once('listening', resolve));
const base = `http://127.0.0.1:${(server.address() as any).port}/api`;

const tokenFor = (record: any) => jwt.sign({ userId: record.id, sid: record.activeSessionId, typ: 'access' }, SECRET, { expiresIn: '10m' });
async function call(method: string, path: string, record?: any, body?: any, headers: Record<string, string> = {}) {
  const response = await realFetch(`${base}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(record ? { Cookie: `atendo_access=${tokenFor(record)}; atendo_csrf=csrf-teste`, 'X-CSRF-Token': 'csrf-teste' } : {}),
      ...headers
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* SSE/texto */ }
  return { status: response.status, json, text, headers: response.headers };
}
const check = (label: string, condition: boolean, detail?: any) => {
  assert.ok(condition, `${label} ${detail !== undefined ? JSON.stringify(detail).slice(0, 400) : ''}`);
  console.log(`ok ${label}`);
};

try {
  // 1) GET /users: motorista global e usuário comum não listam; admin só a empresa
  check('1 motorista global GET /users 403', (await call('GET', '/users', driverUser)).status === 403);
  check('1 USUARIO GET /users 403', (await call('GET', '/users', operador)).status === 403);
  const adminUsers = await call('GET', '/users', admin);
  check('1 admin lista só tenant t1 sem SUPER_ADMIN', adminUsers.status === 200 && adminUsers.json.every((u: any) => u.tenantId === 't1') && !adminUsers.json.some((u: any) => u.role === 'SUPER_ADMIN'), adminUsers.json?.map((u: any) => u.id));
  const adminClients = await call('GET', '/clients', { ...admin, tenantId: null, id: 'u-admin' });
  check('1 varredura: ADMIN tenant null não lista todos os clientes', adminClients.status === 200 && Array.isArray(adminClients.json) && adminClients.json.length === 0, adminClients.json);
  const adminBudgets = await call('GET', '/budgets', { ...admin, tenantId: null });
  check('1 varredura: ADMIN tenant null não lista todos os orçamentos', adminBudgets.status === 200 && adminBudgets.json.length === 0, adminBudgets.json);

  // 2) Hierarquia PUT/DELETE /users/:id
  check('2 ADMIN não altera senha do dono', (await call('PUT', '/users/u-dono', admin, { password: 'senha-nova-123' })).status === 403);
  check('2 ADMIN não altera papel de outro ADMIN', (await call('PUT', '/users/u-admin2', admin, { role: 'USUARIO' })).status === 403);
  check('2 ADMIN não redefine senha de terceiro', (await call('PUT', '/users/u-operador', admin, { password: 'senha-nova-123' })).status === 403);
  check('2 ADMIN não promove a ADMIN', (await call('PUT', '/users/u-operador', admin, { role: 'ADMIN' })).status === 403);
  check('2 ADMIN altera papel de nível inferior', (await call('PUT', '/users/u-operador', admin, { role: 'SUPERVISOR' })).status === 200);
  check('2 dono redefine senha de ADMIN', (await call('PUT', '/users/u-admin', dono, { password: 'senha-nova-123' })).status === 200);
  // PR2: troca de senha revoga a sessão do ADMIN; simula novo login dele.
  admin.activeSessionId = 'sess-u-admin';
  admin.activeSessionExpiresAt = new Date(Date.now() + 3600_000).toISOString();
  check('2 ADMIN não bloqueia dono', (await call('DELETE', '/users/u-dono', admin)).status === 403);
  check('2 ADMIN não bloqueia outro ADMIN', (await call('DELETE', '/users/u-admin2', admin)).status === 403);
  check('2 dono bloqueia ADMIN', (await call('DELETE', '/users/u-admin2', dono)).status === 200);

  // 3) Vínculo PENDENTE mascarado/sem perfil/sem editar/sem atribuir
  const driversList = await call('GET', '/drivers', admin);
  const pendingListed = driversList.json.find((d: any) => d.id === 'drv-pending');
  const globalListed = driversList.json.find((d: any) => d.id === 'drv-global');
  check('3 lista: PENDENTE mascarado', pendingListed && pendingListed.cpf !== '22222222222' && pendingListed.email === '' && pendingListed.address === '' && !String(pendingListed.phone).includes('999990011'), pendingListed);
  check('3 lista: APROVADO completo', globalListed?.cpf === '11111111111', globalListed);
  const links = await call('GET', '/driver-company-links', admin);
  const pendingLink = links.json.find((l: any) => l.id === 'link-pending');
  check('3 vínculos: PENDENTE mascarado', pendingLink?.driver?.cpf !== '22222222222' && pendingLink?.driver?.email === '', pendingLink?.driver);
  check('3 PENDENTE sem company-profile', (await call('GET', '/drivers/drv-pending/company-profile', admin)).status === 403);
  check('3 PENDENTE sem editar perfil empresarial', (await call('PUT', '/drivers/drv-pending/company-profile', admin, { notes: 'x' })).status === 403);
  check('3 PENDENTE sem editar cadastro global', (await call('PUT', '/drivers/drv-pending', admin, { name: 'Trocado' })).status === 403);
  check('3 PENDENTE sem inativar cadastro global', (await call('DELETE', '/drivers/drv-pending', admin)).status === 403);
  check('3 PENDENTE sem atribuir frete', (await call('POST', '/freights/f-disp/assign-driver', admin, { driverId: 'drv-pending' })).status === 403);
  const vehicles = await call('GET', '/vehicles', admin);
  check('3 veículos: só do vínculo aprovado', vehicles.json.some((v: any) => v.id === 'veh-global') && !vehicles.json.some((v: any) => v.id === 'veh-pending'), vehicles.json.map((v: any) => v.id));

  // 4) Expenses só por driverId/userId, nunca driverName
  const otherExpenses = await call('GET', '/expenses', otherDriverUser);
  check('4 homônimo só vê a própria despesa', otherExpenses.json.length === 1 && otherExpenses.json[0].id === 'exp-2', otherExpenses.json.map((e: any) => e.id));
  check('4 homônimo não abre despesa alheia', (await call('GET', '/expenses/exp-1', otherDriverUser)).status === 403);

  // 5) Frete redigido para motorista; completo para empresa
  const driverFreights = await call('GET', '/freights', driverUser);
  const disp = driverFreights.json.find((f: any) => f.id === 'f-disp');
  const assigned = driverFreights.json.find((f: any) => f.id === 'f-assigned');
  check('5 lista motorista: DISPONIVEL + atribuído, sem PUBLICADO', Boolean(disp && assigned) && !driverFreights.json.some((f: any) => f.id === 'f-pub'), driverFreights.json.map((f: any) => f.id));
  check('5 DISPONIVEL sem receita/margem/notas/contatos/token', disp.payment.clientRevenue === undefined && disp.payment.notes === undefined && disp.origin.contactPhone === undefined && disp.destination.contactName === undefined && disp.customData.budgetFinancials === undefined && disp.publicTrackingToken === undefined && disp.cargo.notes === undefined, disp.payment);
  check('5 atribuído com contatos, sem receita do cliente', assigned.origin.contactPhone === '17988880001' && assigned.payment.clientRevenue === undefined, assigned.origin);
  check('5 detalhe PUBLICADO negado ao motorista', (await call('GET', '/freights/f-pub', driverUser)).status === 403);
  const adminFreight = await call('GET', '/freights/f-disp', admin);
  check('5 empresa vê frete completo', adminFreight.json.payment.clientRevenue === 2000 && adminFreight.json.origin.contactPhone === '17988880001');

  // 6) WhatsApp status/QR sem fallback global + teto notify
  const statusAdmin = await call('GET', '/integrations/whatsapp/status?tenantId=t1', admin);
  check('6 status empresa sem canal próprio não usa global', statusAdmin.json.success === false && !statusAdmin.json.qrCode && !statusAdmin.json.pairingCode && statusAdmin.json.config.baseUrl === '', statusAdmin.json);
  check('6 QR empresa sem canal próprio negado', (await call('POST', '/integrations/whatsapp/qr', admin, { tenantId: 't1' })).status === 400);
  const statusSuper = await call('GET', '/integrations/whatsapp/status', superAdmin);
  check('6 SUPER_ADMIN acessa canal global', statusSuper.json.qrCode === 'QR-GLOBAL-FICTICIO', statusSuper.json);
  let notifyStatus = 0;
  for (let i = 0; i < 201; i += 1) {
    notifyStatus = (await call('POST', '/integrations/whatsapp/notify', admin, { phone: '17999990010', message: 'teste fictício', tenantId: 't1' })).status;
    if (i < 200) assert.equal(notifyStatus, 200, `notify ${i + 1}`);
  }
  check('6 teto notify 200/empresa/dia (201ª = 429)', notifyStatus === 429, notifyStatus);

  // 8) Interesse público: só após OTP, publicInterestEnabled, limites, nome, rollback
  check('8 interestEnabled=false negado', (await call('POST', '/public/freights/f-nointerest/interest', undefined, { name: 'Novo Motorista', phone: '17999990001', termsAccepted: true, privacyAccepted: true })).status === 403);
  const interestsBefore = db.freightInterests.length;
  const interestStart = await call('POST', '/public/freights/f-interest/interest', undefined, { name: 'Novo Motorista', phone: '17999990001', termsAccepted: true, privacyAccepted: true });
  check('8 interesse inicia sem criar conta/vínculo', interestStart.status === 201 && !db.users.some((u: any) => u.phone === '17999990001') && db.freightInterests.length === interestsBefore, interestStart.json);
  const codeBody = waBodies[waBodies.length - 1];
  const code = String(codeBody.body).match(/(\d{6})/)?.[1];
  check('8 código OTP enviado ao telefone', Boolean(code));
  check('8 OTP errado não cria conta', (await call('POST', '/auth/verify-otp', undefined, { phone: '17999990001', code: '000000' })).status === 400 && !db.users.some((u: any) => u.phone === '17999990001'));
  const verified = await call('POST', '/auth/verify-otp', undefined, { phone: '17999990001', code });
  check('8 OTP verificado cria conta+interesse+vínculo PENDENTE', verified.status === 200 && db.users.some((u: any) => u.phone === '17999990001') && db.freightInterests.some((i: any) => i.freightId === 'f-interest' && i.status === 'PENDENTE') && db.driverCompanyLinks.some((l: any) => l.freightId === 'f-interest' && l.status === 'PENDENTE'), verified.json);
  // nome de cadastro existente não é sobrescrito
  await call('POST', '/public/freights/f-interest/interest', undefined, { name: 'Nome Trocado', phone: '17999990002', termsAccepted: true, privacyAccepted: true });
  const code2 = String(waBodies[waBodies.length - 1].body).match(/(\d{6})/)?.[1];
  await call('POST', '/auth/verify-otp', undefined, { phone: '17999990002', code: code2 });
  check('8 nome existente preservado', db.users.find((u: any) => u.id === 'u-existing')?.name === 'Nome Original');
  // limite por telefone (mesmo telefone de novo na janela)
  check('8 limite por telefone', (await call('POST', '/public/freights/f-disp/interest', undefined, { name: 'Novo Motorista', phone: '17999990001', termsAccepted: true, privacyAccepted: true })).status === 429);
  // limite por IP: já foram 4 POSTs deste IP; o 6º estoura (limite 5/10min)
  await call('POST', '/public/freights/f-disp/interest', undefined, { name: 'Extra Um', phone: '17999990021', termsAccepted: true, privacyAccepted: true });
  const ipLimited = await call('POST', '/public/freights/f-disp/interest', undefined, { name: 'Extra Dois', phone: '17999990022', termsAccepted: true, privacyAccepted: true });
  check('8 limite por IP', ipLimited.status === 429, ipLimited.json);
  // rollback em falha de envio (outro IP)
  waFail = true;
  const failed = await call('POST', '/public/freights/f-disp/interest', undefined, { name: 'Rollback Teste', phone: '17999990023', termsAccepted: true, privacyAccepted: true }, { 'X-Forwarded-For': '198.51.100.23' });
  waFail = false;
  check('8 falha WhatsApp = rollback sem conta', failed.status === 502 && !db.users.some((u: any) => u.phone === '17999990023'), failed.json);
  const retry = await call('POST', '/public/freights/f-disp/interest', undefined, { name: 'Rollback Teste', phone: '17999990023', termsAccepted: true, privacyAccepted: true }, { 'X-Forwarded-For': '198.51.100.23' });
  check('8 retry após rollback permitido', retry.status === 201, retry.json);

  // 9) Mapbox público: cache + limite dedicado por IP
  const callsBeforeCache = mapboxCalls;
  for (let i = 0; i < 5; i += 1) {
    const cachedResponse = await call('GET', '/public/mapbox/geocode?q=Rua%20Fict%C3%ADcia', undefined, undefined, { 'X-Forwarded-For': '203.0.113.2' });
    assert.equal(cachedResponse.status, 200);
  }
  check('9 cache Mapbox: 5 repetições = 1 chamada externa', mapboxCalls - callsBeforeCache === 1, mapboxCalls - callsBeforeCache);
  let mapboxStatus = 0;
  for (let i = 0; i < 31; i += 1) {
    mapboxStatus = (await call('GET', `/mapbox/geocode?q=Endereco%20Ficticio%20${i}`, undefined, undefined, { 'X-Forwarded-For': '203.0.113.1' })).status;
    if (i < 30) assert.equal(mapboxStatus, 200, `mapbox ${i + 1}`);
  }
  check('9 limite Mapbox 30/min/IP (31ª = 429)', mapboxStatus === 429, mapboxStatus);

  // 10) Tracking: SSE mesma política do GET + expiração entrega+7d
  check('10 GET tracking desativado 404', (await call('GET', `/public/tracking/${'a'.repeat(32)}`)).status === 404);
  check('10 SSE tracking desativado 404', (await call('GET', `/public/tracking/${'a'.repeat(32)}/events`)).status === 404);
  check('10 GET tracking expirado (entrega+7d) 404', (await call('GET', `/public/tracking/${'b'.repeat(32)}`)).status === 404);
  check('10 SSE tracking expirado 404', (await call('GET', `/public/tracking/${'b'.repeat(32)}/events`)).status === 404);
  check('10 GET tracking dentro do prazo 200', (await call('GET', `/public/tracking/${'c'.repeat(32)}`)).status === 200);
  const sseController = new AbortController();
  const sse = await realFetch(`${base}/public/tracking/${'c'.repeat(32)}/events`, { signal: sseController.signal });
  check('10 SSE tracking dentro do prazo 200 event-stream', sse.status === 200 && String(sse.headers.get('content-type')).includes('text/event-stream'));
  sseController.abort();

  console.log('SECURITY_ISOLATION_20261217_DYNAMIC_PASS');
} finally {
  server.close();
}
