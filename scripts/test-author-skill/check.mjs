// Checks that the caveat-author skill's message table and its
// "break the program on purpose" example still match what the CLI prints.
// Messages may change in any 1.x minor (docs/COMPATIBILITY.md); when one
// does, this fails so that skills/caveat-author is updated with it.
//
// Usage: node scripts/test-author-skill/check.mjs
// CAVEAT_CLI=path/to/caveat.mjs runs another build (default: the kit's).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const cli = process.env.CAVEAT_CLI ?? path.join(root, 'kit/bin/caveat.mjs');
const messages = readFileSync(path.join(root, 'skills/caveat-author/references/messages.md'), 'utf8');
const skill = readFileSync(path.join(root, 'skills/caveat-author/SKILL.md'), 'utf8');
const card = readFileSync(path.join(root, 'kit/docs/AUTHORING_CARD.md'), 'utf8');
const dir = mkdtempSync(path.join(tmpdir(), 'caveat-author-skill-'));

function run(...args) {
  const r = spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding: 'utf8' });
  return `${r.stdout}${r.stderr}`;
}
function write(name, text) { writeFileSync(path.join(dir, name), text); return name; }

// The card's program and scenarios, as the skill tells an agent to start from.
const files = Object.fromEntries([...card.matchAll(/<!-- file: (\S+) -->\n```\w+\n([\s\S]*?)```/g)].map(m => [m[1], m[2]]));
const water = files['water.cav'];
assert.ok(water && files['water.scenarios.json'], 'AUTHORING_CARD.md lost its water example');
write('water.cav', water);
write('water.scenarios.json', files['water.scenarios.json']);

const small = 'claim ok;\nevidence memo from "a memo";\ndecisions d limit 4;\nevent note;\nevent decide;\non note reveal memo;\n';
const loadCases = [
  ['cannot parse statement: caveat', 'claim ok;\ncaveat stale;\n'],
  ['does not start a comment (comments start with # or //)', '-- note\nclaim ok;\n'],
  ['must name a declared caveat', 'claim ok;\nevidence memo from "m";\ncaveat stale consequence material;\nevent note;\non note reveal memo;\non note qualify memo with stal;\n'],
  ['; did you mean', 'claim ok;\nevidence memo from "m";\ncaveat stale consequence material;\nevent note;\non note reveal memo;\non note qualify memo with stal;\n'],
  ['is declared in this part, so the block cannot tell whether it names a', water.replace('on decide commit', 'on decid commit')],
  ['unknown commit reason citing', `${small}on decide commit d because citing memo;\n`],
  ['invalid reactive effect:', `${small}on decide commit d using 1;\n`],
  ['unknown source function', `${small}readings r from memo limit 4;\nstate n = 0;\non decide set n = count(r);\n`],
  ['initializer must be numeric; state holds numbers only', 'claim ok;\nstate label = "ok";\nevent go;\n'],
  ['is declared evidence, which is not an expression', `${small}on decide commit d because enough citing memo;\n`],
  ['; its form is', 'claim ok;\ncaveat stale;\n'],
  ['did you mean', water.replace('latest($s_$a), $d) reject "Already flagged."', 'latest($s_$a), $dd) reject "Already flagged."')],
  ['must name a declared reading stream', small.replace('limit 4;', 'limit 4 reopened by memo;')],
  ['event parameter must be NAME min NUMBER max NUMBER, NAME kind KIND, NAME in NAME..., or NAME id', 'claim ok;\nstate n = 0 min 0 max 10;\nevent go x;\non go set n = x;\n'],
];
for (const [text, source] of loadCases) {
  assert.ok(messages.includes(text), `messages.md no longer shows: ${text}`);
  const out = run('check', write('case.cav', source));
  assert.ok(out.includes(text), `check no longer prints "${text}"; it printed:\n${out}`);
}

const warnCases = [
  ['C012 near-miss-commitment', water.replace('commit $s_open because', 'commit $s_opn because')],
  ['C002 no-reopening-path', 'claim ok;\nevidence lab from "lab";\nreadings r from lab limit 4;\ndecisions d limit 4;\nevent result v min 0 max 1;\nevent decide;\non result sample r = v supports ok;\non decide commit d because enough using latest(r);\n'],
];
for (const [text, source] of warnCases) {
  assert.ok(messages.includes(text), `messages.md no longer shows: ${text}`);
  const out = run('check', '--names', write('case.cav', source));
  assert.ok(out.includes(text), `check no longer warns "${text}"; it printed:\n${out}`);
}

const scenario = (source, steps) => JSON.stringify({ schema: 'caveat-scenarios/0.1', source, scenarios: [{ id: 'X', title: 'x', steps }] });
const site = (assay, outcome) => ({ send: 'result', payload: { site: 'lake', assay, outcome } });
const testCases = [
  ['must be explicitly reopened before revision', 'evaluation/decision_in_force', [site('bacteria', 'clean'), { send: 'decide', payload: { site: 'lake' } }, { send: 'decide', payload: { site: 'lake' } }]],
  ['got policy/reject', 'got policy/reject', [{ send: 'withdraw', payload: { site: 'lake', assay: 'bacteria' } }]],
  ['expected one of', 'input/payload_invalid', [site('bacteria', 'dirty')]],
  ['reached its history limit', 'limit/history_limit', Array.from({ length: 9 }, () => site('bacteria', 'clean'))],
  ['actual (absent)', 'actual (absent)', [{ expect: { '/bindings/lake/opn': 'closed' } }]],
];
for (const [text, code, steps] of testCases) {
  assert.ok(messages.includes(text) && messages.includes(code), `messages.md no longer shows: ${text} / ${code}`);
  const out = run('test', write('case.scenarios.json', scenario('water.cav', steps)));
  assert.ok(out.includes(text) && out.includes(code), `test no longer prints "${text}" with ${code}; it printed:\n${out}`);
}
{
  assert.ok(messages.includes('with unobserved evidence'));
  write('cite.cav', `${small}on decide commit d because enough citing qualified(1, memo);\n`);
  const out = run('test', write('cite.scenarios.json', scenario('cite.cav', [{ send: 'decide' }])));
  assert.ok(out.includes('evaluation/unobserved_evidence') && out.includes('with unobserved evidence memo'), out);
}

// The skill's planted-bug example: without the card's `on flag … reopen`
// rule, W01 fails with decision_in_force and check still prints no warnings.
assert.ok(skill.includes('makes its W01 fail with `evaluation/decision_in_force`'));
const at = water.indexOf('        on flag when committed');
assert.ok(at > 0, 'the card no longer has the on flag … reopen rule');
const end = water.indexOf('\n', water.indexOf('reopen $s_open because latest($s_$a);', at));
write('broken.cav', water.slice(0, at) + water.slice(end + 1));
assert.match(run('check', 'broken.cav'), /no warnings/);
const broken = run('test', write('broken.scenarios.json', files['water.scenarios.json'].replace('"source": "water.cav"', '"source": "broken.cav"')));
assert.match(broken, /FAIL W01 .*evaluation\/decision_in_force/);
assert.match(run('test', 'water.scenarios.json'), /3 passed, 0 failed/);

// The skill's guard and lineage examples.
write('guard.cav', `${small}on decide when committed(d) and not reopened(d) reject "Already decided.";\non decide commit d because enough citing qualified(1, memo);\n`);
assert.match(run('check', 'guard.cav'), /no warnings/);
write('guard.jsonl', '{"event":"note","payload":{}}\n{"event":"decide","payload":{}}\n{"event":"decide","payload":{}}\n');
assert.match(run('explain', 'guard.cav', 'guard.jsonl'), /refused \(policy\): Already decided\./);
write('lineage.cav', 'claim ok;\nevidence lab from "lab";\nevidence recall from "a recall";\nreadings r from lab limit 4;\ndecisions d limit 4 reopened by r;\nevent result v min 0 max 1;\nevent pull;\nevent decide;\non result sample r = v supports ok;\non pull reveal recall;\non pull withdraw latest(r) because recall;\non decide when withdrawn(reading(r, 1)) commit d because enough using latest(r);\n');
write('lineage.jsonl', '{"event":"result","payload":{"v":1}}\n{"event":"pull","payload":{}}\n{"event":"result","payload":{"v":1}}\n{"event":"decide","payload":{}}\n');
const lineage = run('explain', 'lineage.cav', 'lineage.jsonl');
assert.match(lineage, /based on r@2\n/);
assert.match(lineage, /could also have been influenced by recall/);
assert.ok(skill.includes('`could also have been influenced by`') && skill.includes('`based on`'));

// The skill's single-load verify and offline lookup commands work on the card example.
assert.match(run('verify', 'water.cav'), /water\.cav: no warnings\.[\s\S]*3 passed, 0 failed/);
assert.match(run('lookup', 'count'), /history_count/);

// The packaged Claude Code plugin copy stays byte-identical to skills/caveat-author/,
// and its manifest matches the marketplace entry and author object schema.
for (const rel of ['SKILL.md', 'references/messages.md']) {
  const canonical = readFileSync(path.join(root, 'skills/caveat-author', rel));
  const pluginCopy = readFileSync(path.join(root, 'plugins/caveat-author/skills/caveat-author', rel));
  assert.ok(canonical.equals(pluginCopy), `plugins/caveat-author/skills/caveat-author/${rel} drifted from skills/caveat-author/${rel}`);
}
const pluginManifest = JSON.parse(readFileSync(path.join(root, 'plugins/caveat-author/.claude-plugin/plugin.json'), 'utf8'));
assert.equal(pluginManifest.name, 'caveat-author');
assert.equal(typeof pluginManifest.author?.name, 'string');
const market = JSON.parse(readFileSync(path.join(root, '.claude-plugin/marketplace.json'), 'utf8'));
assert.equal(market.plugins.find(p => p.name === 'caveat-author')?.source, './plugins/caveat-author');

console.log('caveat-author skill: messages and examples match the CLI');
