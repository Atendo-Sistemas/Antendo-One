const fs = require('fs');
const home = fs.readFileSync('src/components/common/GuestInstitutionalPage.tsx', 'utf8');
const nav = fs.readFileSync('src/components/layout/Navbar.tsx', 'utf8');
if (/Controle de Tenants|Multi-Tenant|Elo Log/.test(home)) throw new Error('PUBLIC_LEGACY_COPY_PRESENT');
if (!home.includes('Atendo One')) throw new Error('PUBLIC_BRAND_MISSING');
if (!nav.includes("['clients', 'Clientes']")) throw new Error('CLIENTS_NAV_MISSING');
if (!nav.includes("setActiveTab('driver-profile')")) throw new Error('DRIVER_PROFILE_NAV_MISSING');
if (!nav.includes('md:hidden')) throw new Error('MOBILE_NAV_GUARD_MISSING');
// Header mobile: marca não pode ser espremida pelos botões — logo/nome sem
// encolher nem quebrar, subtítulo oculto no mobile estreito e Fretes/Demo
// numa segunda linha própria; rodapé com respiro para o chat flutuante.
if (!home.includes('flex shrink-0 items-center gap-2.5')) throw new Error('MOBILE_HEADER_BRAND_SHRINK_GUARD_MISSING');
if (!home.includes('whitespace-nowrap text-base font-bold')) throw new Error('MOBILE_HEADER_BRAND_WRAP_GUARD_MISSING');
if (!home.includes('hidden truncate text-[10px]')) throw new Error('MOBILE_HEADER_SUBTITLE_GUARD_MISSING');
if (!home.includes('flex gap-2 pb-3 sm:hidden')) throw new Error('MOBILE_HEADER_SECOND_ROW_MISSING');
if (!home.includes('pb-24 pt-6')) throw new Error('FOOTER_CHAT_SAFE_PADDING_MISSING');
console.log('PUBLIC_A11Y_COPY_INVARIANTS_OK');
