// Offline trial. Only the check command needs a built Caveat runtime.
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const cases = JSON.parse(readFileSync(new URL('./cases.json', import.meta.url), 'utf8'));
const arms = ['control', 'cli'];

function select(task, arm) {
  if (!Object.hasOwn(cases, task) || !arms.includes(arm)) throw new Error('expected release or venue and control or cli');
  return cases[task];
}

export function prompt(task, arm = 'control') {
  const { context, changes } = select(task, arm);
  const cli = fileURLToPath(new URL('../../kit/bin/caveat.mjs', import.meta.url)).replaceAll('\\', '/');
  const tools = arm === 'cli' ? ` You also have the optional local CLI. Run node "${cli}" help for its commands.` : '';
  return `Use only the supplied facts. You may reason directly or use ordinary shell commands in memory. Do not inspect files, use the network, write files or take external actions.${tools}

${context}

Every listed dependency is required. Losing any one means a decision needs review, including downstream decisions. Nothing is automatically undone.
First preview correction 1 without changing the record. Then all three corrections are confirmed in order.
${changes.map(([, reason], i) => (i + 1) + '. ' + reason).join('\n')}

Return only a JSON object using the IDs in parentheses. Use arrays of IDs without duplicates. Order is immaterial except for withdrawn.
- preview lists decisions that would need review if correction 1 were confirmed.
- afterPreview lists decisions actually open for review before any confirmation.
- rounds contains three arrays of newly opened decisions, one per confirmed correction. Count each decision only once.
- open and standing list all decisions needing review and all unaffected decisions at the end.
- withdrawn lists corrected fact IDs in chronological order.
- because maps each decision ID to its original direct dependency IDs.`;
}

function same(list, expected) {
  return Array.isArray(list) && list.length === expected.length && new Set(list).size === list.length &&
    list.every(id => expected.includes(id));
}

const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);

function optional(value, label, isValid) {
  if (value == null) return null;
  if (!isValid(value)) throw new Error('invalid ' + label);
  return value;
}

export function score(run) {
  const { task, arm, answer } = run;
  const { newly, changes, because, standing } = select(task, arm);
  if (typeof answer !== 'string') throw new Error('answer must be raw text, use "" for no response');
  const elapsedMs = optional(run.elapsedMs, 'elapsedMs', n => Number.isFinite(n) && n >= 0);
  const count = n => Number.isSafeInteger(n) && n >= 0;
  const inputTokens = optional(run.inputTokens, 'inputTokens', count);
  const outputTokens = optional(run.outputTokens, 'outputTokens', count);
  const tools = optional(run.tools, 'tools', a => Array.isArray(a) && a.every(t => ['shell', 'caveat'].includes(t)));
  const failedCalls = optional(run.failedCalls, 'failedCalls', n => count(n) && (!tools || n <= tools.length));
  if (arm === 'control' && tools?.includes('caveat')) throw new Error('control used Caveat, mark this trial contaminated');
  let result;
  try { result = JSON.parse(answer); } catch { /* malformed answers earn zero */ }
  const valid = object(result);
  if (!valid) result = {};
  const checks = {
    preview: same(result.preview, newly[0]),
    unchanged: same(result.afterPreview, []),
    ...Object.fromEntries(newly.map((expected, i) => [
      'round' + (i + 1),
      Array.isArray(result.rounds) && result.rounds.length === 3 && same(result.rounds[i], expected),
    ])),
    open: same(result.open, newly.flat()),
    standing: same(result.standing, standing),
    withdrawn: JSON.stringify(result.withdrawn) === JSON.stringify(changes.map(([id]) => id)),
    because: object(result.because) && same(Object.keys(result.because), Object.keys(because)) &&
      Object.entries(because).every(([id, refs]) => same(result.because[id], refs)),
  };
  const misses = Object.keys(checks).filter(name => !checks[name]);
  return {
    task, arm, valid, misses, points: Object.keys(checks).length - misses.length,
    possible: Object.keys(checks).length, perfect: misses.length === 0,
    elapsedMs, inputTokens, outputTokens, answerBytes: Buffer.byteLength(answer),
    calls: tools?.length ?? null, firstTool: tools?.[0] ?? null,
    usedCaveat: tools?.includes('caveat') ?? null, failedCalls,
  };
}

export function compare(runs) {
  if (!runs.length) throw new Error('expected one JSON object per run');
  const results = runs.map(score);
  const groups = [];
  for (const task of Object.keys(cases)) for (const arm of arms) {
    const rows = results.filter(r => r.task === task && r.arm === arm);
    if (!rows.length) continue;
    const mean = field => rows.some(r => r[field] == null) ? null :
      rows.reduce((sum, r) => sum + Number(r[field]), 0) / rows.length;
    groups.push({ task, arm, runs: rows.length, perfectRate: mean('perfect'), meanPoints: mean('points'),
      meanElapsedMs: mean('elapsedMs'), meanInputTokens: mean('inputTokens'), meanOutputTokens: mean('outputTokens'),
      meanAnswerBytes: mean('answerBytes'), meanCalls: mean('calls'), meanFailedCalls: mean('failedCalls'),
      selectedRate: arm === 'cli' ? mean('usedCaveat') : null });
  }
  return { results, groups };
}

// Use the runtime to check the handwritten fixture answers. Do not count this as a model trial.
async function check() {
  const { loadRuntimeFromDirectory } = await import('../../kit/lib/node.mjs');
  const { runRipple } = await import('../../kit/lib/ripple.mjs');
  const runtime = await loadRuntimeFromDirectory();
  for (const [task, { because, changes }] of Object.entries(cases)) {
    const deps = [...new Set(Object.values(because).flat())].filter(id => !Object.hasOwn(because, id));
    const facts = [...new Set([...deps, ...changes.map(([id]) => id)])];
    const entries = [
      ...facts.map(id => ({ kind: 'fact', id, text: id })),
      ...Object.entries(because).map(([id, refs]) => ({ kind: 'decision', id, text: id, because: refs })),
    ];
    let state = runRipple(runtime, 'caveat_record', { entries });
    const preview = runRipple(runtime, 'caveat_what_if', { ledger: state.ledger, fact: changes[0][0] });
    const afterPreview = runRipple(runtime, 'caveat_record', { ledger: preview.ledger }).reopened;
    const rounds = changes.map(([fact, reason]) => {
      state = runRipple(runtime, 'caveat_reconsider', { ledger: state.ledger, fact, reason });
      return state.affected;
    });
    const answer = JSON.stringify({
      preview: preview.affected, afterPreview, rounds, open: state.reopened, standing: state.standing,
      withdrawn: state.ledger.filter(r => r.kind === 'withdraw').map(r => r.fact),
      because: Object.fromEntries(state.decisions.map(d => [d.id, d.because])),
    });
    const row = score({ task, arm: 'cli', answer });
    if (!row.perfect) throw new Error(task + ' fixture disagrees with runtime on ' + row.misses.join(', '));
    console.log(task + ' fixture agrees with the local runtime.');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, ...args] = process.argv.slice(2);
  try {
    if (mode === 'prompt' && args.length <= 2) console.log(prompt(...args));
    else if (mode === 'check' && args.length === 0) await check();
    else if (mode === 'score' && args.length === 0) {
      const lines = readFileSync(0, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(s => s.trim());
      console.log(JSON.stringify(compare(lines.map(line => JSON.parse(line))), null, 2));
    } else throw new Error('use prompt <release|venue> [control|cli], check, or score with JSONL on stdin');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
