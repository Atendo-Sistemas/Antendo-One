// Home honesta + tabela de preços 2026-12-17.
const fs = require('node:fs');
const assert = require('node:assert');
const read = f => fs.readFileSync(f, 'utf8');

const plans = read('src/plans.ts');
assert.match(plans, /id: 'BASICO'.*price: 149.*maxUsers: 3, maxDrivers: 5, maxFreightsMonthly: 50/s);
assert.match(plans, /id: 'PROFISSIONAL'.*price: 599.*ownWhatsAppIncluded: true/s);
assert.match(plans, /id: 'EMPRESARIAL'.*price: 1199/s);
assert.match(plans, /TRIAL_DAYS = 14/);
assert.match(plans, /ANNUAL_DISCOUNT_PERCENT = 20/);
assert.match(plans, /YEARLY: 12/);
assert.match(plans, /includedMessagesMonthly: 1000/);
assert.match(plans, /extraMessagePrice: 0\.10/);
// Anual = 12 meses -20%; semestral = 6 meses -10% (nunca 1 mês).
const cycle = (m, months, d) => Math.round(m * months * (1 - d / 100) * 100) / 100;
assert.strictEqual(cycle(149, 12, 20), 1430.40);
assert.strictEqual(cycle(599, 6, 10), 3234.60);

const api = read('server/api.ts');
assert.match(api, /cyclePrice\(Number\(plan\.price\), cycle\)/);
assert.doesNotMatch(api, /value: Number\(plan\.price\), cycle/);
assert.match(api, /planId: selectedPlan/);
assert.match(api, /plan: canonicalPlan\(pending\.planId\)\.id/);
assert.match(api, /planLimits: planLimitsFor\(pending\.planId\)/);
assert.match(api, /tenant\.trialEndsAt = new Date\(Date\.now\(\) \+ TRIAL_DAYS/);
assert.match(api, /tenantOwnWhatsAppIncluded/);
assert.doesNotMatch(api, /maxUsers: 5,\s*\n\s*maxDrivers: 20/);

const db = read('server/db.ts');
assert.match(db, /plans: planCatalog\(\)/);
assert.match(db, /pricingVersion !== PRICING_VERSION/);
assert.match(db, /pricingVersion: persisted\.pricingVersion/);
assert.match(db, /contato@atendo\.log\.br/);
assert.doesNotMatch(db, /price: 299|price: 1499/);

const home = read('src/components/common/GuestInstitutionalPage.tsx');
for (const bad of ['Cobrança recorrente pelo Asaas', '>Fretes disponíveis<', 'WhatsApp SaaS — Gratuito', '>Grátis<',
  'código de segurança de 6 dígitos para o e-mail', 'inspeções em tempo real', 'Mínimo 6 caracteres']) {
  assert.ok(!home.includes(bad), `home ainda contém: ${bad}`);
}
for (const good of ['não emite CT-e/MDF-e', 'Incluído na mensalidade', 'Vitrine de fretes',
  '48.992.438/0001-20', 'contato@atendo.log.br', 'openRegister(plan.id)', 'reg-plan',
  'franquia de', 'somente leitura', 'Termos de Uso', 'Política de Privacidade']) {
  assert.ok(home.includes(good), `home sem: ${good}`);
}

const banner = read('src/components/common/InstallAppBanner.tsx');
assert.ok(!banner.includes('recebendo avisos de frete'));
console.log('v1892-home-precos ok');
