// Descobre e roda todos os testes de invariantes (tests/*.invariants.cjs),
// para nenhum teste novo ficar órfão fora do `npm test`/CI.
// Testes de comportamento (auth-cookie), integração (RLS), smoke e PDF
// continuam sendo chamados explicitamente pelos scripts do package.json/CI.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const dir = __dirname;
const files = fs.readdirSync(dir)
  .filter(name => name.endsWith('.invariants.cjs'))
  .sort();

const failures = [];
for (const file of files) {
  const result = spawnSync(process.execPath, [path.join(dir, file)], {
    cwd: path.resolve(dir, '..'),
    encoding: 'utf8',
    timeout: 120_000
  });
  if (result.status === 0) {
    console.log(`ok ${file}`);
  } else {
    failures.push(file);
    console.error(`FAIL ${file} (exit ${result.status})`);
    if (result.stdout) console.error(result.stdout.trim());
    if (result.stderr) console.error(result.stderr.trim());
  }
}

console.log(`\n${files.length - failures.length}/${files.length} testes de invariantes passaram.`);
if (failures.length) {
  console.error(`Falharam: ${failures.join(', ')}`);
  process.exit(1);
}
