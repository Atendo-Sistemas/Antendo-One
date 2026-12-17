const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const sw = fs.readFileSync(path.resolve(__dirname, '../public/sw.js'), 'utf8');
const main = fs.readFileSync(path.resolve(__dirname, '../src/main.tsx'), 'utf8');
const server = fs.readFileSync(path.resolve(__dirname, '../server.ts'), 'utf8');
const manifest = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../public/manifest.json'), 'utf8'));
const packageVersion = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../package.json'), 'utf8')).version;
const appVersion = fs.readFileSync(path.resolve(__dirname, '../src/version.ts'), 'utf8').match(/APP_VERSION = 'v([^']+)'/)?.[1];
const packageCompatibleVersion = appVersion.split('.').length === 4 ? appVersion.replace(/\.([^.]+)$/, '+$1') : appVersion;
assert.equal(packageCompatibleVersion, packageVersion);
assert.ok(sw.includes(`CACHE_NAME = 'atendo-one-v${appVersion}'`), 'service worker cache must change with app version');
assert.match(sw, /skipWaiting/);
assert.match(sw, /clients\.claim/);
assert.match(sw, /pathname\.startsWith\('\/api\/'\)/);
assert.match(sw, /url\.pathname === '\/login' \? '\/login' : '\/'/);
assert.equal(manifest.start_url, '/login');
assert.match(main, /serviceWorker\.register\('\/sw\.js'\)/);
assert.match(server, /normalizedPath === '\/login'/, 'o fallback de produção deve reconhecer /login');

// PWA redondo Android+iOS (decisão do dono, 2026-12-17).
assert.equal(manifest.short_name, 'Atendo One');
assert.equal(manifest.display, 'standalone');
assert.equal(manifest.scope, '/');
assert.ok(manifest.theme_color && manifest.background_color);
const iconSizes = manifest.icons.map(icon => `${icon.sizes}:${icon.purpose}`);
assert.ok(iconSizes.includes('192x192:any') && iconSizes.includes('512x512:any'), 'any icons 192/512');
assert.ok(iconSizes.includes('192x192:maskable') && iconSizes.includes('512x512:maskable'), 'maskable icons 192/512');
for (const icon of manifest.icons) {
  const file = path.resolve(__dirname, '..', 'public', icon.src.replace(/^\//, ''));
  assert.ok(fs.existsSync(file), `icon exists: ${icon.src}`);
  const png = fs.readFileSync(file);
  assert.equal(png.readUInt32BE(16), Number(icon.sizes.split('x')[0]), `icon width ${icon.src}`);
  assert.equal(png.readUInt32BE(20), Number(icon.sizes.split('x')[1]), `icon height ${icon.src}`);
}
const html = fs.readFileSync(path.resolve(__dirname, '../index.html'), 'utf8');
assert.match(html, /apple-touch-icon" sizes="180x180" href="\/apple-icon\.png"/);
assert.ok(fs.existsSync(path.resolve(__dirname, '../public/apple-icon.png')));
assert.match(html, /name="apple-mobile-web-app-capable" content="yes"/);
assert.match(html, /name="apple-mobile-web-app-status-bar-style"/);
assert.match(html, /name="apple-mobile-web-app-title" content="Atendo One"/);
assert.match(html, /name="mobile-web-app-capable" content="yes"/);
const banner = fs.readFileSync(path.resolve(__dirname, '../src/components/common/InstallAppBanner.tsx'), 'utf8');
assert.match(banner, /beforeinstallprompt/);
assert.match(banner, /Adicionar à Tela de Início/);
assert.match(banner, /display-mode: standalone/);
assert.match(banner, /localStorage/);
assert.match(fs.readFileSync(path.resolve(__dirname, '../src/App.tsx'), 'utf8'), /<InstallAppBanner \/>/);
assert.match(sw, /\/offline\.html/);
const offline = fs.readFileSync(path.resolve(__dirname, '../public/offline.html'), 'utf8');
assert.match(offline, /sem internet/i);
assert.match(offline, /precisa de conexão/);
const push = fs.readFileSync(path.resolve(__dirname, '../src/services/pushClient.ts'), 'utf8');
assert.match(push, /Notification\.requestPermission/);
assert.match(push, /X-CSRF-Token/);
assert.ok(!/requestPermission/.test(fs.readFileSync(path.resolve(__dirname, '../src/App.tsx'), 'utf8')), 'no permission prompt on app load');
assert.ok(!/requestPermission/.test(fs.readFileSync(path.resolve(__dirname, '../src/components/common/GuestInstitutionalPage.tsx'), 'utf8')), 'no permission prompt logged out');

console.log('PWA_INVARIANTS_OK');
