// Packs the developer kit with the reactive runtime inside it, installs the
// tarball into a fresh consumer directory, and uses it only through the
// installed package: the caveat command, the library by package name, the
// session library in a browser, the packaged getting-started guide and worked
// example followed step by step from an empty directory, and the packaged
// agent-evidence example's Python tests, which need Python 3.9 or later. Run
// after `npm run build`. The rc.15 reference can be supplied as a local
// tarball; the separately pinned CLI collision check needs npm registry
// access (or a primed cache). Third-party lifecycle scripts are disabled.
//
//   node scripts/test-kit-package.mjs            PLAYWRIGHT_CHANNEL=chrome uses an installed Chrome
//   node scripts/test-kit-package.mjs --no-browser --rc15-tarball /path/to/caveat-lang-0.1.0-rc.15.tgz
//
// In CI the runtime comes from the Linux build, and the job keeps the tested
// tarball with this report, build-info.json and SHA256SUMS. Publishing it is
// a separate, authorized step (docs/CONSOLIDATION_PLAN.md).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CLOCK_SOURCE, assertBrowserResults, checkKitInBrowser } from './test-kit-browser.mjs';
import { followGuide } from '../kit/test/guide.mjs';
import { isRelative, markdownLinks, packageLinkPath, packageLinks, rewriteLinks } from '../kit/test/links.mjs';
import { runCallerTests } from '../kit/test/python.mjs';
import { checkCliCollision, installedCommand } from './test-cli-collision.mjs';
import { checkMcpClient, checkMcpStatelessProbe } from './test-mcp-client.mjs';
import { checkPackageDocuments, installationCommands, packageIdentity } from './kit-docs.mjs';
import { scanCapabilities, tarballFiles, documentedCapabilities, DECLARED_CAPABILITIES, CAPABILITIES } from './kit-capabilities.mjs';

import { checkKitCompatibility, kitPackageOptions } from './kit-compatibility.mjs';

const options = kitPackageOptions(process.argv.slice(2));

const root = fileURLToPath(new URL('../', import.meta.url));
const kit = path.join(root, 'kit');
const bundled = path.join(kit, 'runtime');
const dist = path.join(root, 'dist');
const run = path.join(root, 'test-results', 'kit-package', new Date().toISOString().replace(/[:.]/g, '-'));
const consumer = path.join(run, 'consumer');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
// wasm-bindgen's declarations for the runtime module ship beside it, for a
// TypeScript host that imports caveat-lang/runtime/caveat_runtime.js itself.
const RUNTIME_FILES = ['caveat_runtime.js', 'caveat_runtime_bg.wasm', 'caveat_runtime.d.ts'];
const manifest = JSON.parse(await readFile(path.join(kit, 'package.json'), 'utf8'));
// Generate before building/packing, never repair source silently during a gate.
await checkPackageDocuments(kit);
// Caveat's license and the notices of the crates compiled into the runtime.
const LEGAL_FILES = ['LICENSE', 'THIRD_PARTY_NOTICES.md'];
// Documentation copied from the repository: [source, path in the package].
const packDocs = JSON.parse(await readFile(path.join(kit, 'pack-docs.json'), 'utf8'));
const STAGED_DOCS = packDocs.reference.map(file => [file, `docs/reference/${file}`]);
const STAGED_ROOTS = ['docs/reference'];
// The build being packed. A copied document's links that leave the package
// are rewritten to point to GitHub at its revision.
const buildInfo = JSON.parse(await readFile(path.join(dist, 'build-info.json'), 'utf8'));
const shipped = file => packDocs.reference.includes(file);
const staged = (source, text) => source.endsWith('.md') ? rewriteLinks(text, { from: source, revision: buildInfo.revision, shipped }) : { text, rewritten: [] };
// The kit's own documents, committed in kit/.
const KIT_DOCS = ['README.md', 'docs/README.md', 'docs/GETTING_STARTED.md', 'docs/REFERENCE.md', 'docs/WORKED_EXAMPLE.md', 'docs/NAMES.md', 'docs/AGENT_START.md', 'docs/MCP.md', 'docs/COMPLETION.md', 'docs/HISTORY.md', 'docs/STARTER.md', 'docs/AUTHORING_CARD.md', 'docs/GAMES.md'];
// The library's modules, each with its TypeScript declarations.
const LIBRARY = ['archive', 'authoring', 'authoring-worker', 'box', 'box-node', 'box-worker', 'mcp', 'demo', 'doctor', 'check', 'explain', 'node', 'review', 'ledgers', 'ripple', 'run', 'scenarios', 'serve', 'serve-http', 'session', 'starter', 'starter-node', 'try-redact', 'types', 'handoff', 'saves'];
// The agent-evidence example, committed in kit/examples/. Nothing else, such
// as Python's bytecode or test output, may be packed with it.
const EXAMPLE = 'examples/agent-evidence';
const EXAMPLE_FILES = ['README.md', 'QUALIFICATION.md', 'BRANCHING.md', 'test_branching.py', 'assessment.cav', 'caller.py', 'test_caller.py',
  'test_lifecycle.py', 'qualification.cav', 'test_qualification.py',
  'grounded_assessment.cav', 'grounds.py', 'test_grounds.py', 'save-text.mjs'].map(file => `${EXAMPLE}/${file}`);
// Two small examples from the rc.14 dogfooding, each a program, its events and
// its scenarios.
const SMALL_EXAMPLES = [['reviewer-decision', 'rely'], ['boss-stance', 'boss']]
  .flatMap(([folder, program]) => ['cav', 'events.jsonl', 'scenarios.json'].map(extension => `examples/${folder}/${program}.${extension}`));
// The plan `demo ripple` runs (2.1.0): its program, events, scenarios and README.
const RIPPLE = ['plan.cav', 'plan.events.jsonl', 'plan.scenarios.json', 'README.md'].map(file => `examples/ripple/${file}`);
// The engineering-readiness pilot (rc.17): a program, its scenarios and a
// starter host that runs it.
const READINESS = ['README.md', 'readiness.cav', 'readiness.scenarios.json', 'run.mjs'].map(file => `examples/readiness/${file}`);
// The procedure argument-kind example (1.2.x): evidence versus reading streams.
const PROCEDURE_HANDLES = ['README.md', 'handles.cav', 'handles.scenarios.json'].map(file => `examples/procedure-handles/${file}`);
// The sub-agent handoff example (1.4): a program, its scenarios and a host on caveat-lang/handoff.
const HANDOFF = ['README.md', 'handoff.cav', 'handoff.scenarios.json', 'host.mjs'].map(file => `examples/handoff/${file}`);
// The game example (1.4): intel that carries its informant, and a host that saves and resumes.
const INTEL = ['README.md', 'intel.cav', 'intel.scenarios.json', 'host.mjs'].map(file => `examples/intel-betrayal/${file}`);
// The retracted-studies example (1.4): a program, its timeline and its scenarios.
const RETRACTIONS = ['README.md', 'retraction.cav', 'retraction.events.jsonl', 'retraction.scenarios.json'].map(file => `examples/retractions/${file}`);
// A dependency-free live JavaScript task, exercised through the installed CLI.
const TASK_RUNNER = ['README.md', 'labels.cav', 'labels.scenarios.json', 'tasks.mjs', 'run.mjs'].map(file => `examples/task-runner/${file}`);
// The kit's own documents link to repository files where the repository keeps
// them, so the links work on GitHub. Packing writes each one in its packed
// form, its links to copied files pointing into docs/reference/, and puts the
// committed source back afterwards.
const PACKED_KIT_DOCS = [...KIT_DOCS, ...EXAMPLE_FILES, ...READINESS, ...PROCEDURE_HANDLES, ...HANDOFF, ...INTEL, ...RETRACTIONS, ...TASK_RUNNER].filter(file => file.endsWith('.md'));
const packedKitDoc = (file, text) => packageLinks(text, { from: `kit/${file}`, shipped });
const kitDocSources = new Map();

function npm(args, cwd) {
  // npm is a .cmd on Windows, which Node only starts through a shell, so the
  // command is one quoted string there. Arguments here never contain quotes.
  const result = process.platform === 'win32'
    ? spawnSync(`npm ${args.map(arg => `"${arg}"`).join(' ')}`, { cwd, encoding: 'utf8', shell: true })
    : spawnSync('npm', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`npm ${args.join(' ')} failed:\n${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

function node(args, cwd) {
  return spawnSync(process.execPath, args, { cwd, encoding: 'utf8' });
}

// A command exactly as the guide prints it. The commands are fixed text from
// the guide and contain no quotes.
function shell(command, cwd) {
  return process.platform === 'win32'
    ? spawnSync(command, { cwd, encoding: 'utf8', shell: true })
    : spawnSync('sh', ['-c', command], { cwd, encoding: 'utf8' });
}

// The bundled runtime and the legal files exist in kit/ only while packing, so
// development never runs a stale runtime and the repository keeps one copy of
// each. They are regular files, removed one by one.
async function stageRuntime() {
  for (const target of [bundled, ...LEGAL_FILES.map(file => path.join(kit, file)), ...STAGED_ROOTS.map(dir => path.join(kit, dir))]) {
    if (existsSync(target)) throw new Error(`${target} already exists; remove it before packing`);
  }
  await mkdir(bundled);
  for (const file of RUNTIME_FILES) await copyFile(path.join(dist, 'pkg-reactive', file), path.join(bundled, file));
  await copyFile(path.join(dist, 'build-info.json'), path.join(bundled, 'build-info.json'));
  for (const file of LEGAL_FILES) await copyFile(path.join(root, file), path.join(kit, file));
  for (const [source, target] of STAGED_DOCS) {
    await mkdir(path.dirname(path.join(kit, target)), { recursive: true });
    if (source.endsWith('.md')) await writeFile(path.join(kit, target), staged(source, await readFile(path.join(root, source), 'utf8')).text);
    else await copyFile(path.join(root, source), path.join(kit, target));
  }
  // Every packed form is worked out before any source is replaced, so a link
  // the package cannot hold stops packing with the sources untouched.
  const packed = [];
  for (const file of PACKED_KIT_DOCS) {
    const source = await readFile(path.join(kit, file), 'utf8');
    const { text } = packedKitDoc(file, source);
    if (text !== source) packed.push([file, source, text]);
  }
  for (const [file, source, text] of packed) {
    kitDocSources.set(file, source);
    await writeFile(path.join(kit, file), text);
  }
}
async function removeRuntime() {
  for (const [file, source] of kitDocSources) await writeFile(path.join(kit, file), source);
  kitDocSources.clear();
  for (const file of LEGAL_FILES) if (existsSync(path.join(kit, file))) await unlink(path.join(kit, file));
  // Staged documentation: the copied files, then their now-empty directories,
  // deepest first. Nothing here is removed recursively.
  const directories = new Set();
  for (const [, target] of STAGED_DOCS) {
    if (existsSync(path.join(kit, target))) await unlink(path.join(kit, target));
    for (let dir = path.posix.dirname(target); dir !== 'docs'; dir = path.posix.dirname(dir)) directories.add(dir);
  }
  for (const dir of [...directories].sort((a, b) => b.split('/').length - a.split('/').length)) {
    if (existsSync(path.join(kit, dir))) await rmdir(path.join(kit, dir));
  }
  if (!existsSync(bundled)) return;
  for (const file of await readdir(bundled)) await unlink(path.join(bundled, file));
  await rmdir(bundled);
}

const report = { schema: 1, checks: {} };
await mkdir(consumer, { recursive: true });
await stageRuntime();
let tarball;
try {
  const dry = JSON.parse(npm(['pack', '--dry-run', '--json'], kit))[0];
  const files = dry.files.map(file => file.path).sort();
  assert.deepEqual(files, [
    'LICENSE', 'THIRD_PARTY_NOTICES.md', 'bin/caveat.mjs', 'bin/completion.mjs', 'bin/ripple-handoff.mjs', 'package.json',
    ...LIBRARY.flatMap(name => [`lib/${name}.mjs`, `lib/${name}.d.mts`]),
    'templates/events.jsonl', 'templates/umbrella.cav', 'templates/umbrella.scenarios.json',
    'runtime/build-info.json', ...RUNTIME_FILES.map(file => `runtime/${file}`),
    ...KIT_DOCS, ...EXAMPLE_FILES, ...SMALL_EXAMPLES, ...RIPPLE, ...READINESS, ...PROCEDURE_HANDLES, ...HANDOFF, ...INTEL, ...RETRACTIONS, ...TASK_RUNNER, ...STAGED_DOCS.map(([, target]) => target),
  ].sort(), 'the tarball holds exactly the library and its types, command, runtime, documentation, examples, license and notices');
  const packed = JSON.parse(npm(['pack', '--json', '--pack-destination', run], kit))[0];
  assert.equal(packed.filename, `${manifest.name}-${manifest.version}.tgz`);
  tarball = path.join(run, packed.filename);
  const bytes = await readFile(tarball);
  Object.assign(report, {
    name: manifest.name, version: manifest.version, distTag: manifest.publishConfig?.tag ?? null,
    private: manifest.private === true,
    tarball: packed.filename, size: bytes.length, sha256: sha256(bytes), files,
  });
  // Check actual packed executable files now, not only the files already
  // listed in the declarations. A local package test must catch new usage
  // before the separate security audit runs.
  const capabilities = scanCapabilities(tarballFiles(tarball));
  assert.deepEqual(capabilities.failures, [], 'packed file capabilities must match the declared table');
  const documented = documentedCapabilities(await readFile(path.join(root, 'docs/PACKAGE_SECURITY.md'), 'utf8'));
  for (const name of CAPABILITIES) assert.deepEqual(documented[name], [...DECLARED_CAPABILITIES[name]].sort(), name);
  report.checks.declaredCapabilities = { passed: true, found: capabilities.found };
  // The build that produced the packed runtime, kept beside the tarball.
  await copyFile(path.join(dist, 'build-info.json'), path.join(run, 'build-info.json'));
} finally {
  await removeRuntime();
}

// A fresh consumer with nothing from the repository but the tarball. The kit
// has no dependencies, so the install is offline. The example it runs is the
// one the package ships.
await writeFile(path.join(consumer, 'package.json'), `${JSON.stringify({ name: 'kit-consumer', private: true, type: 'module' }, null, 2)}\n`);
npm(['install', tarball, '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], consumer);
const installed = path.join(consumer, 'node_modules', manifest.name);
// The old package is a pinned, verified reference, never a dependency of
// the candidate. Catch eligibility mistakes during the local package gate.
Object.assign(report.checks, await checkKitCompatibility({
  root, consumer, installed, localBaseline: options.localBaseline, npm,
}));
for (const file of ['thermostat_history.cav', 'thermostat_history.scenarios.json']) {
  await copyFile(path.join(installed, 'docs', 'reference', 'examples', file), path.join(consumer, file));
}
const installedManifest = JSON.parse(await readFile(path.join(installed, 'package.json'), 'utf8'));
for (const key of ['name', 'version', 'private', 'publishConfig', 'bin', 'exports']) {
  assert.deepEqual(installedManifest[key], manifest[key], `installed package preserves ${key}`);
}
for (const file of RUNTIME_FILES) {
  assert.equal(sha256(await readFile(path.join(installed, 'runtime', file))), sha256(await readFile(path.join(dist, 'pkg-reactive', file))), `installed ${file} matches the build`);
}
assert.equal(await readFile(path.join(installed, 'runtime', 'build-info.json'), 'utf8'),
  await readFile(path.join(run, 'build-info.json'), 'utf8'), 'retained build metadata matches the installed runtime');
assert.deepEqual(manifest.bin, { caveat: 'bin/caveat.mjs', 'caveat-lang': 'bin/caveat.mjs' });
const aliasOutputs = {};
for (const name of ['caveat', 'caveat-lang']) {
  const help = installedCommand(consumer, name, ['help']);
  const version = installedCommand(consumer, name, ['--version']);
  for (const result of [help, version]) assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(help.stdout, /^CAVEAT Language — Programs that remember why\./);
  assert.equal(version.stdout, `CAVEAT Language ${manifest.version}\n`);
  aliasOutputs[name] = { help: help.stdout, version: version.stdout };
}
assert.deepEqual(aliasOutputs['caveat-lang'], aliasOutputs.caveat, 'both npm executable names invoke the same CLI and package version');
report.checks.cliAliases = { names: Object.keys(aliasOutputs), version: aliasOutputs.caveat.version.trim(), helpMatches: true };
const commandReports = {};
for (const name of ['caveat', 'caveat-lang']) {
  const health = installedCommand(consumer, name, ['doctor', '--json']);
  const demo = installedCommand(consumer, name, ['demo', 'agent', '--json']);
  for (const result of [health, demo]) assert.equal(result.status, 0, result.stdout + result.stderr);
  const diagnosed = JSON.parse(health.stdout);
  const demonstrated = JSON.parse(demo.stdout);
  assert.equal(diagnosed.ok, true);
  assert.equal(diagnosed.package.version, manifest.version);
  assert.equal(demonstrated.preservation.unchanged, true);
  assert.equal(demonstrated.steps.length, 5);
  commandReports[name] = { health: diagnosed, demo: demonstrated };
}
assert.deepEqual(commandReports.caveat, commandReports['caveat-lang']);
report.checks.adoptionCommands = { aliases: Object.keys(commandReports), doctor: true, demo: true };
// The ripple demo runs from the installed package, and the dependents command
// it prints gives the same reopened decisions from the shipped files.
const ripple = installedCommand(consumer, 'caveat-lang', ['demo', 'ripple', '--json']);
assert.equal(ripple.status, 0, ripple.stdout + ripple.stderr);
const rippled = JSON.parse(ripple.stdout);
assert.deepEqual(rippled.redo.map(item => item.decision), ['upgrade_to_v3', 'keep_connect_calls', 'write_changelog', 'merge_pr']);
assert.deepEqual(rippled.stands.map(item => item.decision), ['drop_node18', 'use_builtin_fetch']);
const rippleText = installedCommand(consumer, 'caveat-lang', ['demo', 'ripple']);
assert.equal(rippleText.status, 0, rippleText.stdout + rippleText.stderr);
const printedDependents = /^  caveat-lang (dependents .*)$/m.exec(rippleText.stdout)?.[1].split(' ');
assert.ok(printedDependents, 'the ripple demo prints its dependents command');
const rippleDependents = installedCommand(consumer, 'caveat-lang', [...printedDependents, '--json']);
assert.equal(rippleDependents.status, 0, rippleDependents.stdout + rippleDependents.stderr);
assert.deepEqual(JSON.parse(rippleDependents.stdout).decisions.map(item => item.id).sort(), rippled.redo.map(item => item.revision).sort());
report.checks.rippleDemo = { redo: rippled.redo.length, stands: rippled.stands.length, printedCommandMatches: true };
const correction = installedCommand(consumer, 'caveat-lang', ['demo', 'correction', '--json']);
assert.equal(correction.status, 0, correction.stdout + correction.stderr);
const { result: corrected } = JSON.parse(correction.stdout);
assert.deepEqual(corrected.affected, ['verified', 'announce']);
assert.deepEqual(corrected.standing, ['keep_guide']);
await writeFile(path.join(consumer, 'handoff.json'), JSON.stringify({ ledger: corrected.ledger }));
const replayedHandoff = installedCommand(consumer, 'caveat-lang', ['ripple', 'record', 'handoff.json', '--json']);
assert.equal(replayedHandoff.status, 0, replayedHandoff.stdout + replayedHandoff.stderr);
assert.deepEqual(JSON.parse(replayedHandoff.stdout).decisions, corrected.decisions);
report.checks.rippleHandoff = { replayed: corrected.decisions.length };
await writeFile(path.join(consumer, 'compact.json'), JSON.stringify({
  facts: { W: 'Windows passed', w: 'Web passed' }, because: { 'Win.zip': ['W'], Web: ['w'] },
  withdrawals: [{ fact: 'W', reason: 'Stale binary' }],
}));
const compact = installedCommand(consumer, 'caveat-lang', ['ripple', 'handoff', 'compact.json', '--json']);
assert.equal(compact.status, 0, compact.stdout + compact.stderr);
assert.deepEqual(JSON.parse(compact.stdout).reopened, ['Win.zip']);
assert.deepEqual(JSON.parse(compact.stdout).standing, ['Web']);
await writeFile(path.join(consumer, 'compact-report.json'), compact.stdout);
const again = installedCommand(consumer, 'caveat-lang', ['ripple', 'replay', 'compact-report.json', '--json']);
assert.equal(again.status, 0, again.stdout + again.stderr);
assert.deepEqual(JSON.parse(again.stdout), JSON.parse(compact.stdout));
const completion = installedCommand(consumer, 'caveat-lang', ['completion', 'demo', '--json']);
assert.equal(completion.status, 0, completion.stdout + completion.stderr);
const delivery = JSON.parse(completion.stdout);
assert.equal(delivery.before.status, 'ready');
assert.equal(delivery.after.strict, true);
assert.equal(delivery.after.status, 'reopened');
assert.ok(delivery.after.problems.some(message => message.includes('U01 tested old.cav')));
report.checks.completion = { verified: delivery.before.status, wrongCopy: delivery.after.status };
// guide reads only the installed package's own documents: the kit's under
// docs/, and the copies of repository files under docs/reference/.
const guidePage = installedCommand(consumer, 'caveat-lang', ['guide']);
assert.equal(guidePage.status, 0, guidePage.stdout + guidePage.stderr);
assert.match(guidePage.stdout, new RegExp(`^CAVEAT Language ${manifest.version.replaceAll('.', '\\.')}: the guide\\.`));
const guideTopics = [...guidePage.stdout.matchAll(/^  ([a-z]+)  /gm)].map(match => match[1]);
assert.ok(guideTopics.includes('card') && guideTopics.includes('authoring'), 'guide lists its topics');
for (const topic of guideTopics) {
  const shown = installedCommand(consumer, 'caveat-lang', ['guide', topic]);
  assert.equal(shown.status, 0, `${topic}: ${shown.stdout}${shown.stderr}`);
  const file = /^File: (.+) \(its links are relative to it\)\n\n/.exec(shown.stdout)?.[1];
  assert.ok(file && path.resolve(file).startsWith(path.join(path.resolve(installed), 'docs') + path.sep), `${topic} reads ${file}, inside the installed docs`);
  assert.equal(shown.stdout.slice(shown.stdout.indexOf('\n\n') + 2), await readFile(file, 'utf8'), `${topic} prints its document unchanged`);
}
report.checks.guide = { topics: guideTopics };
// lookup reads the installed package's reference and check spec offline
// without loading the runtime, including grouped warning headings (C014).
const lookupIndex = installedCommand(consumer, 'caveat-lang', ['lookup', '--json']);
assert.equal(lookupIndex.status, 0, lookupIndex.stdout + lookupIndex.stderr);
const lookupIndexData = JSON.parse(lookupIndex.stdout);
assert.equal(lookupIndexData.schema, 'caveat-lookup/0.1');
assert.equal(lookupIndexData.categories.find(c => c.name === 'warnings')?.count, 15);
const lookupCommit = installedCommand(consumer, 'caveat-lang', ['lookup', 'commit', '--json']);
assert.equal(lookupCommit.status, 0, lookupCommit.stdout + lookupCommit.stderr);
assert.ok(JSON.parse(lookupCommit.stdout).matches.some(m => m.section === 'effects' && m.form.startsWith('commit SERIES')));
const lookupC013 = installedCommand(consumer, 'caveat-lang', ['lookup', 'C013', '--json']);
assert.equal(lookupC013.status, 0, lookupC013.stdout + lookupC013.stderr);
assert.equal(JSON.parse(lookupC013.stdout).matches[0]?.form, 'C013 unset-read-unguarded');
const lookupC014 = installedCommand(consumer, 'caveat-lang', ['lookup', 'C014', '--json']);
assert.equal(lookupC014.status, 0, lookupC014.stdout + lookupC014.stderr);
assert.equal(JSON.parse(lookupC014.stdout).matches[0]?.form, 'C014 caveat-2-routed-work');
report.checks.lookup = { categories: lookupIndexData.categories.length, warnings: 15 };

report.checks.cliCollision = await checkCliCollision({
  tarball, directory: path.join(run, 'cli-collision'), manifest, ...aliasOutputs.caveat,
});
// Every entry point but the runtime's names its declarations, which arrived.
for (const [entry, target] of Object.entries(installedManifest.exports)) {
  if (entry === './runtime/*') continue;
  assert.deepEqual(Object.keys(target), ['types', 'default'], `${entry} lists its types first`);
  assert.equal(target.types, target.default.replace(/\.mjs$/, '.d.mts'), `${entry} declares its own module`);
  assert.ok(existsSync(path.join(installed, target.types)), `${entry}: ${target.types} is installed`);
}
report.checks.mcp = await checkMcpClient({ installed, directory: path.join(run, 'mcp-client') });
report.checks.mcpStateless = await checkMcpStatelessProbe({ installed, directory: path.join(run, 'mcp-stateless') });
report.checks.install = true;

// The license ships unchanged, and the metadata says what it is.
for (const file of LEGAL_FILES) {
  assert.equal(await readFile(path.join(installed, file), 'utf8'), await readFile(path.join(root, file), 'utf8'), `installed ${file} matches the repository`);
}
assert.match(await readFile(path.join(installed, 'LICENSE'), 'utf8'), /^MIT License\n/);
assert.equal(installedManifest.license, 'MIT');
report.checks.license = 'MIT';

// The documentation ships as copied, except that a copied document's links
// that leave the package point to GitHub at the build's revision.
let rewrittenLinks = 0;
for (const [source, target] of STAGED_DOCS) {
  const expected = staged(source, await readFile(path.join(root, source), 'utf8'));
  assert.equal(await readFile(path.join(installed, target), 'utf8'), expected.text, `installed ${target} matches ${source}, its links rewritten`);
  rewrittenLinks += expected.rewritten.length;
}
// The kit's own documents ship in their packed form.
for (const file of PACKED_KIT_DOCS) {
  const expected = packedKitDoc(file, await readFile(path.join(kit, file), 'utf8'));
  assert.equal(await readFile(path.join(installed, file), 'utf8'), expected.text, `installed ${file} matches kit/${file}, its links to copied files packed`);
}
// Every relative link in every installed document resolves inside the package.
const installedDocs = [];
const walk = async directory => {
  for (const entry of await readdir(path.join(installed, directory), { withFileTypes: true })) {
    const file = path.posix.join(directory, entry.name);
    if (entry.isDirectory()) await walk(file);
    else if (file.endsWith('.md')) installedDocs.push(file);
  }
};
await walk('.');
const inside = [];
for (const file of installedDocs) {
  for (const { target: link } of markdownLinks(await readFile(path.join(installed, file), 'utf8'))) {
    if (!isRelative(link)) continue;
    const target = packageLinkPath(file, link);
    assert.ok(existsSync(path.join(installed, target)), `${file} links to ${link}, which is not in the package`);
    inside.push(`${file} -> ${link}`);
  }
}
// Routed blocks ship with their profile, and the references that link to it
// reach it inside the package.
const routedSpec = 'docs/reference/spec/caveat-routed-repetition-0.1.md';
assert.ok(existsSync(path.join(installed, routedSpec)), `${routedSpec} is in the package`);
for (const from of ['caveat-repetition-0.1.md', 'caveat-check-0.1.md']) {
  const link = `docs/reference/spec/${from} -> caveat-routed-repetition-0.1.md`;
  assert.ok(inside.includes(link), `${link} resolves inside the package`);
}
const packageDocuments = await checkPackageDocuments(installed);
report.docs = { copied: STAGED_DOCS.length, documents: installedDocs.length, linksInside: inside.length, linksRewritten: rewrittenLinks,
  packageIdentity: packageIdentity(installedManifest),
  generatedBlocks: packageDocuments.flatMap(document => document.blocks.map(block => `${document.file}:${block}`)),
};
report.checks.docs = true;

// Follow the README from a fresh consumer. Its exact-version npm install is
// deliberately substituted with the retained tarball: this checks unpublished
// candidates without downloading a different artifact or repacking after tests.
const readmeReader = path.join(run, 'readme-reader');
await mkdir(readmeReader);
npm(['init', '-y'], readmeReader);
npm(['install', tarball, '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], readmeReader);
const readmeInstalled = path.join(readmeReader, 'node_modules', manifest.name);
const readmeManifest = JSON.parse(await readFile(path.join(readmeInstalled, 'package.json'), 'utf8'));
assert.equal(packageIdentity(readmeManifest), packageIdentity(manifest));
const readme = await readFile(path.join(readmeInstalled, 'README.md'), 'utf8');
const printed = /<!-- caveat-package:starter -->\n```sh\n([\s\S]*?)\n```\n<!-- \/caveat-package:starter -->/.exec(readme)?.[1].split('\n');
assert.deepEqual(printed, installationCommands(readmeManifest, 'starter'), 'the installed README pins and runs this package');
const readmeCommands = [];
for (const command of printed.slice(2)) {
  const result = shell(command, readmeReader);
  assert.equal(result.status, 0, `${command}\n${result.stdout}${result.stderr}`);
  if (command.endsWith('--version')) assert.equal(result.stdout, `CAVEAT Language ${manifest.version}\n`);
  if (command.endsWith(' doctor')) assert.match(result.stdout, /^CAVEAT Language doctor: checks passed/);
  if (command.endsWith('demo agent')) assert.match(result.stdout, /^CAVEAT Language: agent demo/);
  if (command.includes(' test ')) assert.match(result.stdout, /2 passed, 0 failed/);
  if (command.includes(' explain ')) {
    assert.match(result.stdout, /umbrella@1/);
    assert.match(result.stdout, /rain_chance@1/);
    assert.match(result.stdout, /forecast_is_old/);
  }
  readmeCommands.push(command);
}
report.checks.readme = { packageIdentity: packageIdentity(readmeManifest), tarballSha256: report.sha256,
  documentedInstall: printed[1], installedFrom: report.tarball, commands: readmeCommands };

// The command, by its installed path.
const cli = path.join(installed, 'bin', 'caveat.mjs');
const passing = node([cli, 'test', 'thermostat_history.scenarios.json'], consumer);
assert.equal(passing.status, 0, passing.stdout + passing.stderr);
const doc = JSON.parse(await readFile(path.join(consumer, 'thermostat_history.scenarios.json'), 'utf8'));
doc.scenarios[0].steps[4].expect['/bindings/heating/text'] = '50%';
await writeFile(path.join(consumer, 'altered.scenarios.json'), JSON.stringify(doc));
const failing = node([cli, 'test', 'altered.scenarios.json'], consumer);
assert.equal(failing.status, 1);
assert.match(failing.stdout, /FAIL T01 step 5 expect \[primary\]: \/bindings\/heating\/text expected "50%", actual "0%"/);
await writeFile(path.join(consumer, 'invalid.scenarios.json'), JSON.stringify({ ...doc, extra: true }));
assert.equal(node([cli, 'test', 'invalid.scenarios.json'], consumer).status, 2);
const json = JSON.parse(node([cli, 'test', '--json', 'thermostat_history.scenarios.json'], consumer).stdout);
assert.equal(json.runtime.revision, buildInfo.revision, 'the report names the bundled runtime');
report.runtime = json.runtime;
await writeFile(path.join(consumer, 'readings.jsonl'), '{"event":"read","payload":{"value":17}}\n{"event":"read","payload":{"value":99}}\n');
const explained = node([cli, 'explain', 'thermostat_history.cav', 'readings.jsonl'], consumer);
assert.equal(explained.status, 0, explained.stdout + explained.stderr);
assert.match(explained.stdout, /heating@1 = 1 {2}in force\n {6}based on temperature@1 \(caveats: calibration_offset\)\n {6}temperature@1: observed at #1 read \{"value":\d+\}\n/);
assert.doesNotMatch(explained.stdout, /retaining: calibration_offset/);
assert.match(explained.stdout, /read \{"value":99\} {2}refused \(input\/bound_exceeded\)/);
const rests = node([cli, 'dependents', 'thermostat_history.cav', 'temperature@1', 'readings.jsonl'], consumer);
assert.equal(rests.status, 0, rests.stdout + rests.stderr);
assert.match(rests.stdout, /heating@1 = 1 {2}in force {2}based on temperature@1/);
assert.match(node([cli, 'validate', 'thermostat_history.cav'], consumer).stdout, /^thermostat_history\.cav loads\./);
const replayed = node([cli, 'replay', 'thermostat_history.cav', 'readings.jsonl'], consumer);
const lines = text => text.trim().split('\n').map(line => JSON.parse(line));
assert.deepEqual(lines(replayed.stdout).map(record => record.outcome ?? record.record), ['initial', 'accepted', 'rejected']);
const served = spawnSync(process.execPath, [cli, 'serve', 'thermostat_history.cav'], {
  cwd: consumer, encoding: 'utf8', input: '{"id":1,"op":"dispatch","event":"read","payload":{"value":17}}\n{"id":2,"op":"close"}\n',
});
assert.equal(served.status, 0, served.stderr);
assert.deepEqual(lines(served.stdout).map(line => line.ready ?? line.outcome ?? line.ok), [true, 'accepted', true]);
assert.equal(node([cli, 'init', 'started'], consumer).status, 0);
assert.equal(node([cli, 'test', 'umbrella.scenarios.json'], path.join(consumer, 'started')).status, 0);
const verified = node([cli, 'verify', '--json', 'umbrella.cav'], path.join(consumer, 'started'));
assert.equal(verified.status, 0, verified.stdout + verified.stderr);
const verifiedData = JSON.parse(verified.stdout);
assert.equal(verifiedData.schema, 'caveat-verify/0.1');
assert.equal(verifiedData.ok, true);
assert.equal(verifiedData.scenarios.passed, 2);
report.checks.command = true;

// The library, imported by package name from the consumer.
await writeFile(path.join(consumer, 'clock.cav'), CLOCK_SOURCE);
await writeFile(path.join(consumer, 'use.mjs'), `
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { loadRuntimeFromDirectory } from '${manifest.name}/node';
import { CaveatError } from '${manifest.name}/session';
import { parseScenarioFile } from '${manifest.name}/scenarios';
import { dependents, explain } from '${manifest.name}/explain';
import { createServer } from '${manifest.name}/serve';
import { openRunner, RUN_SCHEMA } from '${manifest.name}/run';
import { COMPONENT_WORLD, createJcoBox, inspectComponent, isBlockedIp } from '${manifest.name}/box';
import { declarations, typed } from '${manifest.name}/types';
const runtime = await loadRuntimeFromDirectory();
const source = await readFile('thermostat_history.cav', 'utf8');
const session = runtime.open(source);
assert.equal(session.dispatch('read', { value: 17 }).snapshot.bindings.heating.text, '100%');
assert.equal(session.view().bindings.heating.text, '100%');
const before = session.save();
assert.deepEqual([session.dispatch('read', { value: 'x' }).code, session.save() === before], ['payload_invalid', true]);
assert.deepEqual([session.dispatch('read', { value: 41 }).code, session.save() === before], ['bound_exceeded', true]);
assert.equal(session.dispatch('warm').code, 'unknown_event');
assert.throws(() => session.dispatch('read', { value: NaN }), error => error instanceof CaveatError && error.kind === 'payload');
const resumed = runtime.restore(source, session.save());
assert.deepEqual(resumed.snapshot(), session.snapshot());
assert.deepEqual(resumed.dispatch('read', { value: 25 }), session.dispatch('read', { value: 25 }));
const clockSource = await readFile('clock.cav', 'utf8');
const clock = runtime.open(clockSource);
clock.dispatch('advance', { dt: 2.5 });
assert.equal(runtime.restore(clockSource, clock.save()).view().bindings.hud.elapsed, 2.5);
parseScenarioFile(await readFile('thermostat_history.scenarios.json', 'utf8'));
assert.deepEqual(explain(session.snapshot()).decisions[0].revisions.map(revision => revision.id), ['heating@1', 'heating@2']);
assert.deepEqual(dependents(session.snapshot(), 'temperature@2').decisions.map(item => [item.id, item.basis]), [['heating@2', 'grounds']]);
const server = createServer({ runtime, source });
assert.equal(server.handle(JSON.stringify({ op: 'dispatch', event: 'read', payload: { value: 17 } })).response.outcome, 'accepted');
server.close();
assert.equal(RUN_SCHEMA, 'caveat-run/0.1');
assert.equal(typeof openRunner, 'function');
assert.equal(COMPONENT_WORLD, 'caveat:task@0.1.0');
assert.equal(typeof createJcoBox, 'function');
assert.equal(typeof inspectComponent, 'function');
assert.equal(isBlockedIp('169.254.169.254'), true);
assert.match(declarations(runtime.interface(source)), /^    read: \{ value: number \};$/m);
assert.equal(typed(session), session);
console.log(JSON.stringify(runtime.identity));
`);
const used = node(['use.mjs'], consumer);
assert.equal(used.status, 0, used.stdout + used.stderr);
assert.equal(JSON.parse(used.stdout).revision, buildInfo.revision);
report.checks.library = true;

// The starter host from the installed package: one process checkpoints every
// event into a directory and exits without closing; a second resumes from it
// and holds the same view and every departed record a direct session drained.
await writeFile(path.join(consumer, 'starter.mjs'), `
import assert from 'node:assert/strict';
import { loadRuntimeFromDirectory } from '${manifest.name}/node';
import { openHost, sourceDigest } from '${manifest.name}/starter';
import { fileStore } from '${manifest.name}/starter/node';
import { explain } from '${manifest.name}/explain';
const source = 'claim seen; evidence glimpse from "glimpse"; readings s from glimpse window 1;'
  + ' state last = 0; event look v min 1 max 5; on look sample s = v supports seen;'
  + ' on look set last = v; bind hud.last = last;';
const runtime = await loadRuntimeFromDirectory();
const host = await openHost({ runtime, source, store: await fileStore('starter-store') });
const events = [1, 2, 3, 4, 5];
if (process.argv[2] === 'first') {
  for (const v of events.slice(0, 3)) {
    const sent = await host.send('look', { v });
    assert.deepEqual([sent.handled, sent.accepted, sent.durable, sent.archived], [true, true, true, true]);
  }
  const refused = await host.send('look', { v: 9 });
  assert.deepEqual([refused.handled, refused.accepted, refused.rejection.code], [true, false, 'bound_exceeded']);
  process.exit(0);
}
assert.equal(host.sequence, 3);
for (const v of events.slice(3)) await host.send('look', { v });
const direct = runtime.open(source);
const archive = [];
for (const v of events) { direct.dispatch('look', { v }); archive.push(...direct.drainArchive()); }
assert.deepEqual(host.view(), direct.view());
assert.ok(archive.length > 0);
assert.deepEqual(await host.archive(), archive);
assert.equal(host.sourceSha256, sourceDigest(source));
assert.ok(explain(host.snapshot(), [], { archive: await host.archive() }).displayed.length > 0);
await host.close();
console.log(JSON.stringify({ sequence: direct.view().sequence, archived: archive.length }));
`);
const starterFirst = node(['starter.mjs', 'first'], consumer);
assert.equal(starterFirst.status, 0, starterFirst.stdout + starterFirst.stderr);
const starterSecond = node(['starter.mjs', 'second'], consumer);
assert.equal(starterSecond.status, 0, starterSecond.stdout + starterSecond.stderr);
report.checks.starter = JSON.parse(starterSecond.stdout);

// The readiness pilot as its README runs it: the folder copied out of the
// installed package, its scenarios, then run.mjs into an empty directory.
const readiness = path.join(consumer, 'readiness');
await mkdir(readiness);
for (const file of READINESS) await copyFile(path.join(installed, file), path.join(readiness, path.basename(file)));
const readinessScenarios = node([path.join(installed, 'bin', 'caveat.mjs'), 'test', 'readiness.scenarios.json'], readiness);
assert.equal(readinessScenarios.status, 0, readinessScenarios.stdout + readinessScenarios.stderr);
const readinessRun = node(['run.mjs', 'pilot-store', '--json'], readiness);
assert.equal(readinessRun.status, 0, readinessRun.stdout + readinessRun.stderr);
const readinessReport = JSON.parse(readinessRun.stdout);
assert.deepEqual(readinessReport.steps.map(step => step.step),
  ['approve', 'unrelated', 'restart', 'reopen', 'unchanged', 'refusal', 'storage_failure', 'new_approval', 'history']);
report.checks.readiness = { scenarios: 4, departed: readinessReport.steps.at(-1).departed };

// A fresh installed consumer runs the packaged task example. This is not a
// replay of hand-authored answer events: the real JavaScript task calculates
// both answers, and the example verifies the stored record and restart.
const taskRunner = path.join(installed, 'examples', 'task-runner');
const taskScenarios = node([path.join(installed, 'bin', 'caveat.mjs'), 'test', path.join(taskRunner, 'labels.scenarios.json')], consumer);
assert.equal(taskScenarios.status, 0, taskScenarios.stdout + taskScenarios.stderr);
assert.match(taskScenarios.stdout, /2 passed, 0 failed/);
const taskRuns = [];
for (const [labels, sheets] of [[11, 3], [16, 4]]) {
  const result = node([path.join(taskRunner, 'run.mjs'), `task-runner-${labels}`, String(labels)], consumer);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const observed = JSON.parse(result.stdout);
  assert.deepEqual(observed, {
    labels, sheets, events: 3, attempts: 1,
    decisionGround: 'label_counts@1', outcomeGround: 'sheet_counts@1',
    restartUnchanged: true, replayMatches: true,
    runtime: commandReports.caveat.health.runtime.identity,
  });
  taskRuns.push(observed);
}
report.checks.taskRunner = { scenarios: 2, runs: taskRuns };


// The handoff example as its README runs it: the folder copied out of the
// installed package, its scenarios, then host.mjs on caveat-lang/handoff.
const handoff = path.join(consumer, 'handoff');
await mkdir(handoff);
for (const file of HANDOFF) await copyFile(path.join(installed, file), path.join(handoff, path.basename(file)));
const handoffScenarios = node([path.join(installed, 'bin', 'caveat.mjs'), 'test', 'handoff.scenarios.json'], handoff);
assert.equal(handoffScenarios.status, 0, handoffScenarios.stdout + handoffScenarios.stderr);
const handoffRun = node(['host.mjs', '--json'], handoff);
assert.equal(handoffRun.status, 0, handoffRun.stdout + handoffRun.stderr);
const handoffReport = JSON.parse(handoffRun.stdout);
assert.deepEqual(handoffReport.conflicts.map(item => [item.event, item.outcome]), [['sub_edit', 'evaluation/decision_in_force']]);
report.checks.handoff = { scenarios: 11, refused_outside_scope: handoffReport.steps.filter(step => step.outcome === 'input/unknown_event').length };

// The intel example as its README runs it: the folder copied out of the
// installed package, its scenarios, then host.mjs on caveat-lang/session.
const intel = path.join(consumer, 'intel-betrayal');
await mkdir(intel);
for (const file of INTEL) await copyFile(path.join(installed, file), path.join(intel, path.basename(file)));
const intelScenarios = node([path.join(installed, 'bin', 'caveat.mjs'), 'test', 'intel.scenarios.json'], intel);
assert.equal(intelScenarios.status, 0, intelScenarios.stdout + intelScenarios.stderr);
const intelRun = node(['host.mjs', '--json'], intel);
assert.equal(intelRun.status, 0, intelRun.stdout + intelRun.stderr);
const intelReport = JSON.parse(intelRun.stdout);
assert.equal(intelReport.plan, 'you were played');
report.checks.intel = { scenarios: 4, saveBytes: intelReport.saveBytes };

// The stabilization trial (Path to 1.0, E2): the installed package drives a
// deploy gate through the starter, with a refusal from each origin, a doubt
// taken back, restarts, the archive and a refused edited-source resume,
// inside the trial's own host budgets.
const trialRun = node([path.join(root, 'experiments', 'stabilization-trial', 'run.mjs'), `--package=${installed}`,
  `--directory=${path.join(consumer, 'trial-store')}`, '--json'], consumer);
assert.equal(trialRun.status, 0, trialRun.stdout + trialRun.stderr);
const trialReport = JSON.parse(trialRun.stdout);
assert.deepEqual(trialReport.steps.map(step => step.step),
  ['policy', 'input_unknown_event', 'input_payload_invalid', 'input_bound_exceeded', 'decision', 'evaluation_decision_in_force',
    'evaluation_bound_exceeded', 'limit_identifier_limit', 'restart', 'doubt', 'policy_in_doubt', 'take_back', 'history', 'edited_source']);
report.checks.stabilizationTrial = { sends: trialReport.sends, maxSendMs: trialReport.maxSendMs,
  checkpointBytes: trialReport.checkpointBytes, archiveBytes: trialReport.archiveBytes };

// Findings 123, 188-191 through the installed runtime: a genuine examination
// restores and plays on; an examination the budget never paid for is refused.
await writeFile(path.join(consumer, 'attention.mjs'), `
import assert from 'node:assert/strict';
import { loadRuntimeFromDirectory } from '${manifest.name}/node';
const runtime = await loadRuntimeFromDirectory();
const source = 'budget 2;\\nclaim ready;\\nevidence sensor from "sensor";\\ncaveat stale consequence low;\\n'
  + 'event observe;\\nevent quiet;\\non observe reveal sensor supports ready;\\non quiet examine stale cost 1;\\n';
const session = runtime.open(source);
assert.equal(session.dispatch('observe').outcome, 'accepted');
const forged = JSON.parse(session.save());
forged.graph.attention = { stale: 'examined' };
assert.throws(() => runtime.restore(source, JSON.stringify(forged)),
  error => error.kind === 'restore' && /examined caveats cost at least 1 attention to examine, more than the 0 the budget spent/.test(error.message));
assert.equal(session.dispatch('quiet').outcome, 'accepted');
const resumed = runtime.restore(source, session.save());
assert.deepEqual(resumed.snapshot(), session.snapshot());
assert.deepEqual(resumed.dispatch('observe'), session.dispatch('observe'));
assert.deepEqual(runtime.restore(source, resumed.save()).snapshot(), session.snapshot());
console.log(JSON.stringify(JSON.parse(session.save()).graph.attention));
`);
const attention = node(['attention.mjs'], consumer);
assert.equal(attention.status, 0, attention.stdout + attention.stderr);
report.checks.attentionRestore = JSON.parse(attention.stdout);

// The new refusal codes must keep working through the package's own runtime,
// session wrapper, server adapter and CLI, including after save/restore.
await writeFile(path.join(consumer, 'recovery.mjs'), `
import { loadRuntimeFromDirectory } from 'caveat-lang/node';
import { createServer } from 'caveat-lang/serve';
import { checkRecoveryClient } from ${JSON.stringify(pathToFileURL(path.join(root, 'scripts/check-recovery-client.mjs')).href)};
const runtime = await loadRuntimeFromDirectory(${JSON.stringify(path.join(installed, 'runtime'))});
const checks = await checkRecoveryClient({ runtime, createServer,
  command: [process.execPath, ${JSON.stringify(path.join(installed, 'bin/caveat.mjs'))}],
  directory: ${JSON.stringify(path.join(consumer, 'recovery-cases'))} });
console.log(JSON.stringify({ identity: runtime.identity, checks }));
`);
const recovery = node(['recovery.mjs'], consumer);
assert.equal(recovery.status, 0, recovery.stdout + recovery.stderr);
report.checks.recovery = JSON.parse(recovery.stdout);
assert.equal(report.checks.recovery.identity.reactiveWasmSha256,
  sha256(await readFile(path.join(installed, 'runtime/caveat_runtime_bg.wasm'))));

// The packaged getting-started guide, followed from an empty directory: install
// the tarball, check the command, then write each file, make each edit and run
// each command exactly as the guide prints them.
const reader = path.join(run, 'reader');
await mkdir(reader);
npm(['init', '-y'], reader);
npm(['install', tarball, '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], reader);
assert.ok(existsSync(path.join(reader, 'node_modules', manifest.name)), 'the guide installs into its own directory');
const help = shell('npx --no-install caveat help', reader);
assert.equal(help.status, 0, help.stdout + help.stderr);
const guide = await readFile(path.join(reader, 'node_modules', manifest.name, 'docs', 'GETTING_STARTED.md'), 'utf8');
const followed = await followGuide(guide, { directory: reader, run: shell });
assert.equal(followed.length, 5);
for (const result of followed) {
  assert.equal(result.status, result.expected.includes('FAIL') ? 1 : 0, `${result.command}\n${result.stdout}${result.stderr}`);
  assert.equal(result.actual, result.expected, `the guide's output for ${result.command}`);
}
report.checks.guide = followed.map(result => result.command);

// The packaged worked example, followed the same way in a directory of its own
// below the one the package is installed in.
const exampleReader = path.join(reader, 'worked-example');
await mkdir(exampleReader);
const example = await readFile(path.join(reader, 'node_modules', manifest.name, 'docs', 'WORKED_EXAMPLE.md'), 'utf8');
const worked = await followGuide(example, { directory: exampleReader, run: shell });
assert.equal(worked.length, 4);
for (const result of worked) {
  assert.equal(result.status, 0, `${result.command}\n${result.stdout}${result.stderr}`);
  assert.equal(result.actual, result.expected, `the worked example's output for ${result.command}`);
}
report.checks.workedExample = worked.map(result => result.command);

// The agent-evidence example, copied out of the installed package as its
// README says, and run with its default launcher, `npx --no-install caveat`,
// which finds the installed command.
const agentEvidence = path.join(reader, 'agent-evidence');
await mkdir(agentEvidence);
for (const file of EXAMPLE_FILES) {
  await copyFile(path.join(reader, 'node_modules', manifest.name, file), path.join(agentEvidence, path.posix.basename(file)));
}
// The JavaScript host is executed from the copied example and resolves the
// installed package. Its checkpoint must preserve save text, including -0.
const checkpoint = path.join(agentEvidence, 'save-text-checkpoint.json');
const savedTextExample = node(['save-text.mjs', checkpoint], agentEvidence);
assert.equal(savedTextExample.status, 0, savedTextExample.stdout + savedTextExample.stderr);
assert.deepEqual(JSON.parse(savedTextExample.stdout), { negativeZero: true, angle: -Math.PI, decision: -1 });
assert.match(await readFile(checkpoint, 'utf8'), /"value":-0\.0/);
await unlink(checkpoint);
report.checks.saveTextExample = JSON.parse(savedTextExample.stdout);
for (const command of ['validate', 'check']) {
  const checked = shell(`npx --no-install caveat ${command} assessment.cav`, agentEvidence);
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
}
const called = await runCallerTests(agentEvidence);
assert.equal(called.status, 0, `${called.python}\n${called.stdout}${called.stderr}`);
// One caller test is for POSIX only; Windows reports it skipped.
assert.match(called.report, process.platform === 'win32' ? /\nOK \(skipped=1\)\n?$/ : /\nOK\n?$/, 'the caller tests report OK');
assert.doesNotMatch(called.report, /ResourceWarning/, 'the caller leaves a pipe or file open');
assert.deepEqual(called.after, called.before, 'the caller tests left files behind');
report.checks.agentEvidence = { python: called.python, tests: Number(/^Ran (\d+) tests?/m.exec(called.report)?.[1]) };
const rc7Called = await runCallerTests(agentEvidence, null, ['test_lifecycle', 'test_qualification', 'test_grounds', 'test_branching']);
assert.equal(rc7Called.status, 0, `${rc7Called.python}\n${rc7Called.stdout}${rc7Called.stderr}`);
assert.match(rc7Called.report, /\nOK\n?$/);
assert.doesNotMatch(rc7Called.report, /ResourceWarning/);
assert.deepEqual(rc7Called.after, rc7Called.before, 'the rc.7 example tests left files behind');
report.checks.agentEvidenceRc7 = { python: rc7Called.python, tests: Number(/^Ran (\d+) tests?/m.exec(rc7Called.report)?.[1]) };


// The session library and runner in a browser, loaded from the installed package.
if (!options.noBrowser) {
  const outcome = await checkKitInBrowser({ root: consumer, kit: `/node_modules/${manifest.name}/lib/`, runtime: `/node_modules/${manifest.name}/runtime/`, examples: '/' });
  assertBrowserResults(outcome);
  report.checks.browser = outcome.browser;
}

await writeFile(path.join(run, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
// These are the exact files CI retains. Write the checksum manifest only once
// every package check has passed; do not pack a second tarball for uploading.
const checksums = [];
for (const file of [report.tarball, 'report.json', 'build-info.json']) {
  const digest = sha256(await readFile(path.join(run, file)));
  if (file === report.tarball) assert.equal(digest, report.sha256, 'the tested tarball is unchanged');
  checksums.push(`${digest}  ${file}`);
}
await writeFile(path.join(run, 'SHA256SUMS'), `${checksums.join('\n')}\n`);
console.log(`Packed kit checks pass: ${report.tarball}, ${report.size} bytes, sha256 ${report.sha256}`);
console.log(`Installed from the tarball: command, library${report.checks.browser ? ` and browser (${report.checks.browser})` : ''}. Report: ${path.relative(root, path.join(run, 'report.json'))}`);
