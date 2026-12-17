const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const api = read('server/api.ts');

// 7) Bundle do servidor fora da pasta pública, sem sourcemap público.
const pkg = JSON.parse(read('package.json'));
assert.match(pkg.scripts.build, /--outfile=dist-server\/server\.cjs/, 'build do servidor deve sair de dist/');
assert.ok(!pkg.scripts.build.includes('--sourcemap'), 'build não pode gerar sourcemap');
assert.equal(pkg.scripts.start, 'node dist-server/server.cjs');
assert.match(read('Dockerfile'), /COPY --from=builder \/app\/dist-server \.\/dist-server/, 'Dockerfile deve copiar dist-server');
assert.match(read('server.ts'), /cjs\|map/, 'static deve bloquear *.cjs/*.map');

// 4) Nenhuma autorização de despesa por nome do motorista.
assert.ok(!/driverName === req\.user/.test(api), 'despesa não pode autorizar por driverName');
// 3) Nenhum acesso completo com vínculo pendente (includePending) restante.
assert.ok(!/hasDriverCompanyAccess\([^)]*,\s*true\)/.test(api), 'includePending não pode restar nas rotas');
// 6) Teto nomeado do notify e canal dedicado sem fallback global.
assert.match(api, /WHATSAPP_NOTIFY_DAILY_LIMIT_PER_TENANT = 200/);
assert.match(api, /function dedicatedWhatsAppConfig/);
// 9) Limite dedicado Mapbox nomeado.
assert.match(api, /PUBLIC_MAPBOX_RATE_LIMIT_PER_MINUTE = 30/);
// 10) Expiração padrão entrega + 7 dias nomeada.
assert.match(api, /PUBLIC_TRACKING_EXPIRY_AFTER_DELIVERY_MS = 7 \* 24/);

// Parte dinâmica com dados fictícios (reproduz cada furo fechado).
// Isolado do PostgreSQL do CI: o teste dinâmico é 100% em memória.
const { DATABASE_URL, DB_HOST, DB_PORT, DB_NAME, DB_USER, DB_PASSWORD, RLS_TEST_DATABASE_URL, ...cleanEnv } = process.env;
const result = spawnSync(process.execPath, ['--import', 'tsx', 'tests/helpers/security-isolation-20261217.ts'], {
  cwd: root,
  env: { ...cleanEnv, NODE_ENV: 'test', JWT_SECRET: 'segredo-ficticio-de-teste-20261217' },
  encoding: 'utf8',
  timeout: 110_000
});
if (result.stdout) process.stdout.write(result.stdout);
if (result.status !== 0) {
  if (result.stderr) process.stderr.write(result.stderr);
  throw new Error(`Teste dinâmico de isolamento falhou (exit ${result.status}).`);
}
console.log('security-isolation-20261217 ok');
