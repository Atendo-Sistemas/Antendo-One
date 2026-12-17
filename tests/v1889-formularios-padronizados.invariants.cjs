const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

// Camada global: mesmo formato para todos os formulários.
const css = read('src/index.css');
assert.match(css, /Padrão único de formulários \(formato Elo\)/);
assert.match(css, /min-height: 44px/);
assert.match(css, /font-size: 16px/); // sem zoom forçado no celular
assert.match(css, /aria-invalid="true"/);
assert.match(css, /\.field-error/);
assert.match(css, /\.elo-dense/); // checklist documento denso preservado
assert.match(read('src/components/forms/EloLogChecklistModal.tsx'), /elo-dense fixed inset-0/);

// Componente compartilhado de campo.
const field = read('src/components/common/FormField.tsx');
assert.match(field, /export const FormField/);
assert.match(field, /field-error/);
assert.match(field, /formInputClass/);

// Paradas: nenhum campo só com placeholder, todos com rótulo.
const stops = read('src/components/company/CompanyStopsPanel.tsx');
for (const label of ['Nome *', 'Cidade *', 'UF *', 'Telefone/WhatsApp', 'Tipo de local', 'Desconto da parceria', 'Regras da parceria']) {
  assert.ok(stops.includes(label), `paradas sem rótulo: ${label}`);
}

// Teclado/autocomplete corretos nos formulários principais.
const guest = read('src/components/common/GuestInstitutionalPage.tsx');
assert.match(guest, /inputMode="email"/);
const freight = read('src/components/freight/FreightFormModal.tsx');
assert.match(freight, /inputMode=/);
const driver = read('src/components/drivers/DriverManager.tsx');
assert.match(driver, /autoComplete="tel"|inputMode="tel"/);
const budget = read('src/components/budgets/BudgetManager.tsx');
assert.match(budget, /inputMode="numeric"/); // CNPJ

console.log('v1889-formularios-padronizados ok');

// Edição de paradas/hospedagens no mesmo formulário do cadastro.
const stopsPanel = read('src/components/company/CompanyStopsPanel.tsx');
for (const token of ['startEdit', 'Salvar alterações', 'Cancelar', 'Sair sem salvar', 'updateCompanyStop', 'updateLodgingPartner']) {
  assert.ok(stopsPanel.includes(token), `edição de paradas sem ${token}`);
}
const apiTs = read('server/api.ts');
assert.match(apiTs, /put\('\/company-stops\/:id'/);
assert.match(apiTs, /put\('\/lodging-partners\/:id'/);
// Cliente e orçamento já editam no mesmo formulário do cadastro.
assert.match(read('src/components/clients/ClientManager.tsx'), /clientApi\.update\(selected\.id, draft\)/);
assert.match(read('src/components/budgets/BudgetManager.tsx'), /budgetApi\.update\(selected\.id, payload\)/);
// Sistema inteiro: botões, tabelas e cartões padronizados.
for (const token of ['.btn-primary', '.btn-secondary', '.btn-danger', '.card', '.page-title', '.empty-state', 'thead th']) {
  assert.ok(css.includes(token), `padrão visual sem ${token}`);
}
