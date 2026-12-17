const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

const manager = read('src/components/budgets/BudgetManager.tsx');
const sharedCalc = read('src/services/budgetCalculation.ts');
const serverBudget = read('server/budgetService.ts');
const api = read('server/api.ts');
const modal = read('src/components/tracking/LiveRouteTrackingModal.tsx');
const mapbox = read('src/components/tracking/InteractiveMapboxView.tsx');
const freightForm = read('src/components/freight/FreightFormModal.tsx');
const guest = read('src/components/common/GuestInstitutionalPage.tsx');
const clientApi = read('src/services/api.ts');
const pkg = JSON.parse(read('package.json'));

// 1. Preview do orçamento usa o mesmo cálculo do servidor.
assert.match(manager, /calculateBudget\(draft\)/, 'preview deve usar o cálculo compartilhado');
assert.doesNotMatch(manager, /subtotal \* 0\.15/, 'preview não pode usar imposto fixo de 15%');
assert.match(sharedCalc, /profitType === 'FIXO'/, 'cálculo compartilhado deve respeitar lucro fixo');
assert.match(sharedCalc, /VALOR_FRETE/, 'cálculo compartilhado deve respeitar imposto sobre valor do frete');
assert.match(serverBudget, /export \{ calculateBudget \} from '\.\.\/src\/services\/budgetCalculation'/, 'servidor deve reutilizar o cálculo compartilhado');

// 2/5. Mapa sem coordenadas fictícias e geocode cancelável.
for (const source of [modal, mapbox]) {
  assert.doesNotMatch(source, /-23\.5505|-46\.6333|-22\.9068|-43\.1729/, 'mapa não pode inventar coordenadas SP/RJ');
}
assert.match(modal, /Sem coordenadas para exibir o mapa/, 'estado vazio explícito sem coordenadas');
assert.match(modal, /new AbortController\(\)/, 'geocode deve ser cancelável');
assert.match(modal, /controller\.abort\(\)/, 'geocode deve abortar ao desmontar/trocar endereço');

// 3. Conversão orçamento→frete valida completude com 409 + campos.
assert.match(api, /missingFields\.push\('origin\.city/, 'conversão deve listar cidade de origem faltante');
assert.match(api, /missingFields\.push\('financials\.totalFreight/, 'conversão deve listar valor faltante');
assert.match(api, /Orçamento aprovado incompleto para virar frete/, 'conversão incompleta deve retornar 409 explicando');
assert.match(api, /convertedFreightId\) return res\.json\(\{ budget, freightId: budget\.convertedFreightId, idempotent: true \}\)/, 'idempotência da conversão deve ser mantida');

// 4. Sugestões/cache de endereço limpos ao aplicar orçamento e trocar tenant.
assert.match(freightForm, /clearAddressSearchState\(\);\s*\n\s*setSelectedBudgetId/, 'aplicar orçamento deve limpar busca de endereço');
assert.match(freightForm, /addressCache\.current\.clear\(\)/, 'cache de endereço deve ser limpo');
assert.match(manager, /setSelected\(null\); setDraft\(\{ \.\.\.empty, tenantId \}\)/, 'trocar tenant no orçamento deve resetar estado dependente');

// 6. Contato público sem envio falso.
assert.doesNotMatch(guest, /setTimeout\(\(\) => \{\s*setContactLoading\(false\);\s*setContactSuccess\(true\)/, 'contato não pode fingir envio');
assert.match(guest, /mailto:\$\{supportEmail\}/, 'contato deve entregar pelo e-mail de suporte configurado');

// 7. Faturas reais somente leitura para Super Admin.
assert.match(api, /get\('\/admin\/invoices'/, 'rota real de faturas deve existir');
assert.match(api, /Somente o Super Admin pode consultar as faturas/, 'faturas devem ser restritas ao Super Admin');
assert.match(clientApi, /listInvoices: \(\) => request<Invoice\[\]>\('\/admin\/invoices'\)/, 'front deve consultar faturas reais');

// 8. Descoberta automática de invariantes.
assert.match(pkg.scripts.test, /tests\/run-invariants\.cjs/, 'npm test deve descobrir invariantes automaticamente');
assert.ok(fs.existsSync(path.join(root, 'tests/run-invariants.cjs')), 'runner de invariantes deve existir');
assert.doesNotMatch(read('tests/seo-smoke.sh'), /\/home\/ubuntu\//, 'seo-smoke não pode ter path de outra máquina');

// 9. Dígito verificador CPF/CNPJ nas entradas principais.
assert.match(api, /isValidCnpj\(normalizedCnpj\)/, 'cadastro de empresa deve validar dígito do CNPJ');
assert.match(api, /isValidCpf\(cpf\)/, 'cadastro de motorista deve validar dígito do CPF');
assert.match(api, /next\.cnpj !== client\.cnpj && !isValidCnpj\(next\.cnpj\)/, 'edição de cliente só revalida CNPJ alterado');

console.log('V1883_LOTE2_AUDITORIA_INVARIANTS_OK');
