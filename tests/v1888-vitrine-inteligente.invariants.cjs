const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const api = read('server/api.ts');
const types = read('src/types/index.ts');
const showcase = read('src/components/common/FreightShowcasePage.tsx');
const panel = read('src/components/common/NotificationConsentPanel.tsx');
const client = read('src/services/api.ts');

const section = (source, start, end) => {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `seção não encontrada: ${start}`);
  return source.slice(from, to);
};

// Resumo público: janela de coleta entra; endereço, coordenada e valor não.
const summary = section(api, 'const publicFreightSummary', 'const driverCanSeeFreightPrice');
assert.match(summary, /pickupTimeWindow: freight\.origin\.timeWindow/);
for (const forbidden of ['payment', 'price', 'origin.address', 'lat', 'lng', 'contactName', 'contactPhone']) {
  assert.ok(!summary.includes(forbidden), `resumo público não pode conter ${forbidden}`);
}
assert.match(types, /pickupTimeWindow\?: string;/);
assert.match(types, /viewerDistanceKm\?: number;/);

// Personalização no servidor, sem coordenadas no cliente e sem exigir vínculo.
const viewer = section(api, 'const publicFreightSummaryForViewer', '// Ponto único de alerta');
assert.match(api, /export const SHOWCASE_NEAR_YOU_KM = 50;/);
assert.match(viewer, /summary\.viewerDistanceKm = Math\.round\(distanceKm\);/);
assert.match(viewer, /summary\.nearYou = distanceKm <= SHOWCASE_NEAR_YOU_KM;/);
assert.match(viewer, /summary\.inYourCity = true;/);
assert.match(viewer, /summary\.inYourState = true;/);
assert.ok(!viewer.includes('summary.lat') && !viewer.includes('summary.lng'), 'coordenada não pode ir ao cliente');
assert.match(api, /const driverVehicleCompatibleForShowcase/);
const compatible = section(api, 'const driverVehicleCompatibleForShowcase', 'const optionalShowcaseUser');
assert.ok(!compatible.includes('hasDriverCompanyAccess') && !compatible.includes('APROVADO'), 'selo da vitrine não pode exigir vínculo');
assert.match(compatible, /vehicle\.status !== 'ATIVO'/);

// Distância só com o interruptor de localização ligado (consentimento).
assert.match(viewer, /driver\.proximityAlertsEnabled \? driver\.currentLocation : undefined/);
assert.match(panel, /ordenar e destacar fretes perto de você na vitrine pública/);
assert.match(panel, /nenhum frete é escondido por causa da localização/);

// Rota aberta: autenticação opcional, lista completa, sem filtro por distância.
const route = section(api, "apiRouter.get('/public/freights'", 'const publicTrackingPayload');
assert.match(route, /const viewer = optionalShowcaseUser\(req\);/);
assert.match(route, /db\.freights\.filter\(isPublicFreight\)\.map\(freight => publicFreightSummaryForViewer\(freight, viewer\)\)/);
assert.ok(!route.includes('viewerDistanceKm') && !route.includes('nearYou'), 'rota não pode filtrar por distância');
assert.match(api, /const optionalShowcaseUser/);
assert.match(client, /credentials: 'same-origin'/);

// Ordenações e padrão: visitante coleta mais próxima; logado com localização, relevância.
assert.match(showcase, /sortChoice \|\| \(hasViewerLocation \? 'RELEVANCIA' : 'COLETA'\)/);
for (const label of ['Coleta mais próxima', 'Perto de mim', 'Mais recentes', 'Perto de mim + coleta próxima']) {
  assert.ok(showcase.includes(label), `seletor sem opção: ${label}`);
}
assert.match(showcase, /sortMode === 'PERTO'/);
assert.match(showcase, /sortMode === 'RECENTES'/);

// Filtros opcionais desligados por padrão, raio 50/100/200.
assert.match(showcase, /useState\(0\); \/\/ 0 = filtro desligado \(padrão\)/);
assert.match(showcase, /useState\(false\); \/\/ desligado por padrão/);
for (const radius of ['value={50}', 'value={100}', 'value={200}']) {
  assert.ok(showcase.includes(radius), `filtro de proximidade sem raio ${radius}`);
}
assert.match(showcase, /Compatível com meu veículo/);
assert.match(showcase, /nenhum frete é escondido/);

// Cartão: data relativa em destaque, janela, distância/selos, toque 44px.
for (const label of ['Coleta hoje', 'Coleta amanhã', 'Coleta em ${days} dias', 'Janela de coleta:', 'Perto de você', 'km da coleta', 'Na sua cidade', 'No seu estado']) {
  assert.ok(showcase.includes(label), `cartão sem: ${label}`);
}
assert.ok((showcase.match(/min-h-\[44px\]/g) || []).length >= 6, 'controles da vitrine precisam de toque de 44px');

console.log('v1888 vitrine inteligente invariants ok');
