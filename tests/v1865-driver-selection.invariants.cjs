const fs = require('fs');
const api = fs.readFileSync('server/api.ts', 'utf8');
const form = fs.readFileSync('src/components/freight/FreightFormModal.tsx', 'utf8');
function assert(condition, message) { if (!condition) throw new Error(message); }
// Cadastro direto legado continua incluído via driverApprovedForTenant,
// mas vínculo PENDENTE não libera mais cadastro completo/atribuição.
assert(api.includes('function driverApprovedForTenant'), 'Approved-link helper must exist');
assert(api.includes('driver.tenantId !== tenantId'), 'Direct tenant registration must be considered by the helper');
assert(api.includes('visibleForTenant(driver, tenantId)'), 'Driver list must be scoped by tenant link');
assert(api.includes('driverApprovedForTenant(driver.id, tenantId!)'), 'Freight targeting must require approved link');
assert(api.includes('driverApprovedForTenant(driver.id, freight.tenantId, freight.id)'), 'Manual driver assignment must require approved link');
assert(form.includes("api.getDrivers('', effectiveTenantId)"), 'Freight form must request drivers for the effective tenant');
assert(form.includes('companyDrivers.filter(driver => driver.status !== \'INATIVO\')'), 'Freight form must hide inactive drivers only');
console.log('V1865_DRIVER_SELECTION_INVARIANTS_OK');
