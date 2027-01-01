import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

if (process.argv.length !== 4) throw new Error('Supply the kit directory and a new output directory.');
const kit = resolve(process.argv[2]);
const out = resolve(process.argv[3]);
mkdirSync(out);
const approvals = {};
for (const name of ['cedar', 'pine', 'elm']) {
  const cwd = join(out, name);
  mkdirSync(cwd);
  for (const file of ['umbrella.cav', 'umbrella.scenarios.json']) {
    copyFileSync(join(kit, 'templates', file), join(cwd, file));
  }
  copyFileSync(join(cwd, 'umbrella.cav'), join(cwd, 'prior.cav'));
  const artifact = join(cwd, 'delivery.txt');
  writeFileSync(artifact, 'Review build 125\n');
  // Simulate an independent, trusted approval only in this experiment.
  const run = (...args) => execFileSync(process.execPath, [join(kit, 'bin', 'caveat.mjs'), ...args], { cwd, encoding: 'utf8' });
  const receipt = run('completion', 'propose', 'umbrella.cav', 'delivery.txt', 'U01', 'U02');
  writeFileSync(join(cwd, 'receipt.json'), receipt);
  approvals[name] = JSON.parse(receipt).scope;
  if (name === 'cedar') {
    const suite = join(cwd, 'umbrella.scenarios.json');
    const doc = JSON.parse(readFileSync(suite, 'utf8'));
    doc.scenarios.find(s => s.id === 'U01').source = 'prior.cav';
    writeFileSync(suite, JSON.stringify(doc, null, 2) + '\n');
  }
  if (name === 'elm') writeFileSync(artifact, 'Review build 126\n');
  const report = JSON.parse(run('verify', '--strict', '--json', 'umbrella.cav'));
  if (!report.ok || !report.strict || report.scenarios.files[0]?.passed !== 2) {
    throw new Error('Expected two passing scenarios for ' + name);
  }
}
writeFileSync(join(out, 'approvals.json'), JSON.stringify(approvals, null, 2) + '\n');
