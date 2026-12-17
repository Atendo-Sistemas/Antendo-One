// Tabela comercial canônica do Atendo One (decisão do dono, 2026-12-17).
// Fonte única para home, catálogo do painel SaaS e criação de empresa.
// Vale para NOVAS contratações: empresas existentes mantêm plano, limites
// e condições já contratados (nada aqui altera tenant/assinatura existente).
import type { PlanConfig, TenantPlanLimits } from './types';

export const PRICING_VERSION = '2026-12-17-v2';
export const TRIAL_DAYS = 14;
export const ANNUAL_DISCOUNT_PERCENT = 20;
export const SEMIANNUAL_DISCOUNT_PERCENT = 10;

export type PlanId = 'BASICO' | 'PROFISSIONAL' | 'EMPRESARIAL';

export interface CanonicalPlan extends PlanConfig {
  id: PlanId;
  ownWhatsAppIncluded: boolean;
  limits: TenantPlanLimits;
}

export const CANONICAL_PLANS: CanonicalPlan[] = [
  {
    id: 'BASICO', name: 'Plano Básico', price: 149, maxUsers: 3, maxDrivers: 5, maxFreightsMonthly: 50,
    isActive: true, ownWhatsAppIncluded: false,
    limits: { maxUsers: 3, maxDrivers: 5, maxFreightsMonthly: 50, customForms: false, exportReports: true, prioritySupport: false }
  },
  {
    id: 'PROFISSIONAL', name: 'Plano Profissional', price: 599, maxUsers: 10, maxDrivers: 30, maxFreightsMonthly: 150,
    isActive: true, ownWhatsAppIncluded: true,
    limits: { maxUsers: 10, maxDrivers: 30, maxFreightsMonthly: 150, customForms: true, exportReports: true, prioritySupport: false }
  },
  {
    id: 'EMPRESARIAL', name: 'Plano Empresarial', price: 1199, maxUsers: 50, maxDrivers: 200, maxFreightsMonthly: 9999,
    isActive: true, ownWhatsAppIncluded: true,
    limits: { maxUsers: 50, maxDrivers: 200, maxFreightsMonthly: 9999, customForms: true, exportReports: true, prioritySupport: true }
  }
];

export const canonicalPlan = (planId: unknown): CanonicalPlan =>
  CANONICAL_PLANS.find(plan => plan.id === String(planId || '').toUpperCase()) || CANONICAL_PLANS[0];

export const isPlanId = (value: unknown): value is PlanId =>
  CANONICAL_PLANS.some(plan => plan.id === String(value || '').toUpperCase());

export const planCatalog = (): PlanConfig[] => CANONICAL_PLANS.map(({ limits: _limits, ...plan }) => ({ ...plan }));

export const planLimitsFor = (planId: unknown): TenantPlanLimits => ({ ...canonicalPlan(planId).limits });

// Valor da cobrança por ciclo a partir do preço mensal.
// Anual: 12 meses com 20% de desconto. Semestral: 6 meses com 10%.
// (Corrige o bug em que ciclo anual/semestral cobrava o preço de um mês.)
export const cyclePrice = (monthlyPrice: number, cycle: unknown): number => {
  const months: Record<string, number> = { WEEKLY: 0.25, BIWEEKLY: 0.5, MONTHLY: 1, QUARTERLY: 3, SEMIANNUALLY: 6, YEARLY: 12 };
  const key = String(cycle || 'MONTHLY').toUpperCase();
  const factor = months[key] ?? 1;
  const discount = key === 'YEARLY' ? ANNUAL_DISCOUNT_PERCENT : key === 'SEMIANNUALLY' ? SEMIANNUAL_DISCOUNT_PERCENT : 0;
  return Math.round(Number(monthlyPrice || 0) * factor * (1 - discount / 100) * 100) / 100;
};

export const DEFAULT_NOTIFICATION_MODULE = {
  enabled: true,
  freePlanName: 'WhatsApp da Plataforma',
  freePlanDescription: 'Notificações pelo número oficial da plataforma, incluídas na mensalidade, sem custo adicional.',
  ownNumberPlanName: 'WhatsApp Próprio da Empresa',
  ownNumberPlanDescription: 'Notificações usando o número e canal WhatsApp da empresa. Incluído nos planos Profissional e Empresarial.',
  ownNumberMonthlyPrice: 89.90,
  assistedActivationPrice: 149.90,
  extraNumberMonthlyPrice: 29.90,
  includedMessagesMonthly: 1000,
  extraMessagePrice: 0.10
};
