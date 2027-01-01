const assert = require('node:assert/strict');
const fs = require('node:fs');
const source = fs.readFileSync(require('node:path').resolve(__dirname, '../src/utils/budgetPdfGenerator.ts'), 'utf8');
const manager = fs.readFileSync(require('node:path').resolve(__dirname, '../src/components/budgets/BudgetManager.tsx'), 'utf8');
assert.match(source, /generateBudgetPdf/);
assert.match(source, /pricePerKm/);
assert.match(source, /totalFreight/);
assert.match(source, /jsPDF/);
assert.match(manager, /doc\.save\(`orcamento-/);
assert.doesNotMatch(manager, /output\('bloburl'\)/); // PDF único (auditoria 2027-01-01)
console.log('BUDGET_PDF_INVARIANTS_OK');
