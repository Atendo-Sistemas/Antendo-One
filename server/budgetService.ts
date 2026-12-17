import { BudgetExpense } from '../src/types';

export { calculateBudget } from '../src/services/budgetCalculation';

const money = (value: unknown) => Math.round((Number(value) || 0) * 100) / 100;
export function normalizeExpense(input: Partial<BudgetExpense>, index: number): BudgetExpense {
  const quantity = Number(input.quantity ?? 1); const unitPrice = money(input.unitPrice ?? input.total ?? 0);
  return { id: String(input.id || `expense-${index + 1}`), description: String(input.description || '').trim().slice(0, 160), category: String(input.category || 'OUTROS').slice(0, 60), quantity: Number.isFinite(quantity) && quantity >= 0 ? quantity : 0, unit: String(input.unit || 'un').slice(0, 30), unitPrice, total: money(quantity * unitPrice), notes: String(input.notes || '').slice(0, 500) };
}
