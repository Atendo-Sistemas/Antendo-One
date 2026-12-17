const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const api = read('server/api.ts');
const db = read('server/db.ts');
const panel = read('src/components/common/NotificationConsentPanel.tsx');

// Raio padrão da Fase 1: 50 km para novas configs.
assert.match(api, /const DEFAULT_FREIGHT_ALERT_CONFIG[\s\S]{0,200}radiusKm: 50,/);

// Ponto único de disparo e os três caminhos que passam por ele.
assert.match(api, /export const notifyFreightAvailable = \(freight: Freight, targetedDriver\?: Driver\)/);
assert.match(api, /if \(publishImmediately\) notifyFreightAvailable\(newFreight, targetedDriver \|\| undefined\);/);
assert.match(api, /\['DISPONIVEL', 'PUBLICADO'\]\.includes\(newStatus\) && !\['DISPONIVEL', 'PUBLICADO'\]\.includes\(currentStatus\)[\s\S]{0,120}notifyFreightAvailable\(freight\);/);
assert.match(api, /db\.freights\.unshift\(freight\); notifyFreightAvailable\(freight\); budget\.convertedFreightId = freight\.id;/);
assert.match(api, /statusBeforeUpdate[\s\S]{0,4000}notifyFreightAvailable\(freight, nextTargetedDriver\);/);

// Anti-duplicidade persistida por frete×motorista.
assert.match(api, /!db\.freightAlertDispatches\.some\(entry => entry\.freightId === freight\.id && entry\.driverId === driver\.id\)/);
assert.match(db, /freightAlertDispatches: import\('\.\.\/src\/types'\)\.FreightAlertDispatch\[\] = \[\];/);
assert.match(db, /freightAlertDispatches: this\.freightAlertDispatches\.filter/);
assert.match(db, /'freightAlertDispatches',/);

// Tenant da config/template é sempre o da empresa do frete.
assert.match(api, /const tenantId = sourceTenantId \|\| user\.tenantId \|\| null;/);
assert.match(api, /const template = notificationTemplateForTenant\(eventKey, tenantId\);/);
assert.doesNotMatch(api, /notificationTemplateForTenant\(eventKey, user\.tenantId/);

// Anti-spam: teto diário, janela 6h–22h SP com IGNORADO motivado e fila espaçada.
assert.match(api, /export const FREIGHT_ALERT_DAILY_CAP = 5;/);
assert.match(api, /export const FREIGHT_ALERT_WINDOW_START_HOUR = 6;/);
assert.match(api, /export const FREIGHT_ALERT_WINDOW_END_HOUR = 22;/);
assert.match(api, /timeZone: 'America\/Sao_Paulo'/);
assert.match(api, /Fora da janela de alertas de frete/);
assert.match(api, /Teto diário de \$\{FREIGHT_ALERT_DAILY_CAP\} alertas de frete por motorista atingido\./);
assert.match(api, /enqueueFreightAlertWhatsApp/);
assert.match(api, /export const FREIGHT_ALERT_MAX_MESSAGES_PER_WINDOW = 2;/);
assert.match(api, /export const FREIGHT_ALERT_RATE_WINDOW_MS = 70_000;/);

// Textos claros para empresa e motorista.
assert.match(panel, /no máximo 5 alertas de frete por dia, só entre 6h e 22h/);
assert.match(panel, /Quero receber alertas de fretes perto de mim/);
assert.match(panel, /padrão de 50 km/);

// Redações variadas: pelo menos 6, mesmos campos obrigatórios, sem dado inventado.
const variationsBlock = api.match(/FRETE_PUBLICADO_WHATSAPP_VARIATIONS = \[([\s\S]*?)\];/)[1];
const variations = [...variationsBlock.matchAll(/'([^']+)'/g)].map(match => match[1]);
assert.ok(variations.length >= 6, 'pelo menos 6 redações de alerta');
for (const variation of variations) {
  for (const field of ['{codigoFrete}', '{origem}', '{destino}', '{valor}', '{veiculo}', '{carga}', '{link}']) {
    assert.ok(variation.includes(field), `redação sem ${field}: ${variation}`);
  }
  assert.doesNotMatch(variation, /R\$\s*\d/, 'valor não pode ser fixo na redação');
}
assert.match(api, /lastFreightAlertVariationByUser/);
assert.match(api, /tenantOverride/);
assert.match(api, /FRETE_PUBLICADO_DEFAULT_WHATSAPP_BODY/);

console.log('v1885 alerta de frete WhatsApp invariants ok');
