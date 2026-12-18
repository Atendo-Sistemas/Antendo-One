const assert=require('node:assert/strict');const fs=require('node:fs');
const db=fs.readFileSync('server/db.ts','utf8');const guest=fs.readFileSync('src/components/common/GuestInstitutionalPage.tsx','utf8');
assert(db.includes("supportPhone: '(17) 3198-1705'"),'default institucional oficial');
assert(db.includes("supportPhoneDigits.endsWith('3961')"),'migracao do numero antigo');
assert(guest.includes('tel:+551731981705'),'tel clicavel');
assert(guest.includes('https://wa.me/551731981705'),'wa.me oficial');
assert(!guest.includes('3961'),'sem numero antigo na pagina publica');
console.log('v1893 telefone institucional ok');
