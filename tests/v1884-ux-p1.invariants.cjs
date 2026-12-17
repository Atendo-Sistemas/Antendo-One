const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const full = path.join(dir, entry.name);
  return entry.isDirectory() ? walk(full) : [full];
});

// Sem alert/confirm/prompt nativos: feedback é toast/modal do próprio app.
for (const file of walk(path.join(root, 'src')).filter((f) => f.endsWith('.tsx'))) {
  if (file.endsWith('feedback.tsx')) continue;
  const source = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(source, /(?<![\w.])(alert|confirm|prompt)\(/, `diálogo nativo em ${path.relative(root, file)}`);
  assert.doesNotMatch(source, /window\.(alert|confirm|prompt)\(/, `diálogo nativo em ${path.relative(root, file)}`);
}

const feedback = read('src/components/common/feedback.tsx');
assert.match(feedback, /export const confirmDialog/);
assert.match(feedback, /role="dialog" aria-modal="true"/);
assert.match(read('src/App.tsx'), /<FeedbackHost \/>/);

// Rótulos PT centralizados, sem mudar valores internos.
const labels = read('src/utils/labels.ts');
for (const name of ['operationTypeLabel', 'billingStatusLabel', 'budgetStatusLabel', 'roleLabel']) {
  assert.match(labels, new RegExp(`export const ${name}`));
}

// Super admin honesto: sem sucesso fake e sem aba em branco.
const superAdmin = read('src/components/superadmin/SuperAdminDashboard.tsx');
assert.doesNotMatch(superAdmin, /Notificações ativadas com sucesso/);
assert.doesNotMatch(superAdmin, /Logs de Provisionamento/);
assert.match(superAdmin, /ainda não está disponível/);

// Confirmações nas ações sensíveis.
assert.match(read('src/components/clients/ClientManager.tsx'), /confirmDialog\(`Arquivar o cliente/);
assert.match(read('src/components/budgets/BudgetManager.tsx'), /confirmDialog\('Converter este orçamento/);
assert.match(read('src/components/freight/FreightDetailModal.tsx'), /CANCELADO.*FINALIZADO.*confirmDialog/s);

// Acessibilidade: hook de modal e labels associados no frete.
assert.match(read('src/components/common/useModalA11y.ts'), /Escape/);
assert.ok((read('src/components/freight/FreightFormModal.tsx').match(/htmlFor=/g) || []).length >= 30);

console.log('ok v1884-ux-p1.invariants.cjs');
