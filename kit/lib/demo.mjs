// CLI demonstration using the shipped starter and the public session/explain
// APIs. Inputs are illustrative, fixed values; no model or tool is scored.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dependents, explain } from './explain.mjs';
import { same } from './scenarios.mjs';

export const DEMO_SCHEMA = 'caveat-demo/0.1';

function requireInvariant(condition, message) {
  if (!condition) throw new Error(`Agent demo invariant failed: ${message}`);
}

// A successful demonstration must establish its advertised result. Accepted
// dispatch alone does not prove that the earlier decision or archive survived.
function verifyDemo(steps) {
  const [observed, decided, corrected, replacement, revised] = steps.map(step => step.snapshot);
  const firstGrounds = { evidence: ['observations@1'], caveats: [] };
  const lastGrounds = { evidence: ['observations@2'], caveats: [] };
  requireInvariant(observed.decision_series.assessment.current === null, 'observing must not commit a decision');
  requireInvariant(decided.decision_series.assessment.current === 'assessment@1', 'the first assessment must be assessment@1');
  requireInvariant(same(decided.commitment_grounds['assessment@1'], firstGrounds), 'first decision grounds must be exactly observations@1');
  requireInvariant(same(decided.commitment_bases['assessment@1'], { value: 85, provenance: firstGrounds }), 'first decision basis must retain supplied value 85 and its provenance');
  const originalReading = observed.reading_streams.observations.occurrences[0];
  requireInvariant(originalReading?.id === 'observations@1' && originalReading.value === 85, 'first reading must archive supplied value 85');
  const withdrawal = [{ evidence: 'observations@1', because: 'recheck', sequence: 3, event: 'retract' }];
  for (const snapshot of [corrected, replacement, revised]) {
    requireInvariant(same(snapshot.withdrawals, withdrawal), 'the original reading must remain withdrawn with its correction reason');
    requireInvariant(same(snapshot.reading_streams.observations.occurrences[0], originalReading), 'the withdrawn reading archive must remain unchanged');
    requireInvariant(same(snapshot.commitment_grounds['assessment@1'], firstGrounds), 'original decision grounds must remain unchanged');
    requireInvariant(same(snapshot.commitment_bases['assessment@1'], decided.commitment_bases['assessment@1']), 'original decision basis must remain unchanged');
  }
  for (const step of [steps[2], steps[3]]) {
    const series = step.explanation.decisions.find(item => item.name === 'assessment');
    requireInvariant(series.current === 'assessment@1' && series.revisions[0].status === 'reopened', 'correction must reopen assessment@1 until the next assessment');
    requireInvariant(step.snapshot.decision_journal.some(entry => entry.change === 'reopened' && entry.commitment === 'assessment@1' && entry.event === 'retract' && same(entry.because, ['recheck'])), 'reopening must record the correction reason');
  }
  requireInvariant(revised.decision_series.assessment.current === 'assessment@2', 'the new assessment must commit assessment@2');
  requireInvariant(same(revised.commitment_grounds['assessment@2'], lastGrounds), 'revised decision grounds must be exactly observations@2');
  // Its lineage holds the predecessor's basis, observations@1, so it carries
  // `withdrawn` (D026); its grounds stay exactly observations@2.
  requireInvariant(same(revised.commitment_bases['assessment@2'], {
    value: 92, provenance: { evidence: ['observations@1', 'observations@2', 'recheck'], caveats: ['withdrawn'] },
  }), 'revised basis must retain supplied value 92 and its full lineage');
  requireInvariant(same(revised.reading_streams.observations.occurrences.map(item => [item.id, item.value]), [['observations@1', 85], ['observations@2', 92]]), 'both supplied readings must remain in the archive');
  const revisions = steps.at(-1).explanation.decisions.find(item => item.name === 'assessment').revisions;
  requireInvariant(same(revisions.map(item => [item.id, item.status]), [['assessment@1', 'superseded'], ['assessment@2', 'in force']]), 'the first revision must be superseded by the new in-force decision');
}

/** Runs a fresh, disposable session; never writes source or session files. */
export async function runAgentDemo(runtime) {
  const file = 'examples/agent-evidence/assessment.cav';
  const source = await readFile(new URL(`../${file}`, import.meta.url), 'utf8');
  const session = runtime.open(source);
  const events = [];
  const steps = [];
  try {
    for (const [event, payload] of [
      ['observe', { confidence: 85 }], ['assess', {}], ['retract', {}],
      ['observe', { confidence: 92 }], ['assess', {}],
    ]) {
      const result = session.dispatch(event, payload);
      if (result.outcome !== 'accepted') {
        throw new Error(`Agent demo ${event} was refused (${result.origin}/${result.code}): ${result.message}`);
      }
      const { snapshot, ...outcome } = result;
      events.push({ event, payload, outcome });
      steps.push({ event, payload, snapshot, explanation: explain(snapshot, [...events]) });
    }
    verifyDemo(steps);
    const initial = steps[1].explanation.decisions.find(item => item.name === 'assessment');
    const commitment = initial.current;
    const originalGrounds = steps[1].snapshot.commitment_grounds[commitment];
    const finalGrounds = steps.at(-1).snapshot.commitment_grounds[commitment];
    return {
      schema: DEMO_SCHEMA,
      demo: 'agent',
      inputs: 'illustrative',
      runtime: { ...runtime.identity },
      source: { file, sha256: createHash('sha256').update(source).digest('hex') },
      steps,
      preservation: { commitment, originalGrounds, finalGrounds, unchanged: same(originalGrounds, finalGrounds) },
    };
  } finally {
    session.close();
  }
}

const names = items => items.length ? items.join(', ') : 'none';

/** Text is derived from the same snapshots/explanations returned as JSON. */
export function formatAgentDemo(report) {
  const lines = [
    'CAVEAT Language: agent demo',
    'Illustrative inputs supplied by this demo; the scores are not measured confidence.',
    `Program: ${report.source.file}`,
  ];
  for (const [index, step] of report.steps.entries()) {
    const payload = Object.keys(step.payload).length ? ` ${JSON.stringify(step.payload)}` : '';
    lines.push('', `${index + 1}. ${step.event}${payload}`);
    if (step.event === 'observe') {
      const reading = step.explanation.evidence.filter(item => item.value !== null).at(-1);
      lines.push(`   ${reading.id} = ${reading.value}; ${reading.relation} ${reading.claim}`);
    }
    if (step.event === 'retract') {
      const withdrawn = step.snapshot.withdrawals.at(-1);
      lines.push(`   ${withdrawn.evidence} withdrawn because ${withdrawn.because}; its archive remains.`);
    }
    const decision = step.explanation.decisions.find(item => item.name === 'assessment');
    const current = decision.revisions.find(item => item.id === decision.current);
    if (current) {
      lines.push(`   ${current.id} = ${current.value}; ${current.status}`);
      lines.push(`   Grounds: ${names(current.grounds.evidence)}; caveats: ${names(current.grounds.caveats)}`);
    } else lines.push('   No decision yet: observing is separate from assessing.');
  }
  const { preservation } = report;
  const original = report.steps.at(-1).explanation.decisions
    .find(item => item.name === 'assessment').revisions.find(item => item.id === preservation.commitment);
  lines.push('', `${original.id} is ${original.status}; original grounds ${preservation.unchanged ? 'preserved' : 'CHANGED'}: ${names(preservation.finalGrounds.evidence)}.`);
  lines.push('Caveat records supplied evidence and authored policy; it does not establish that either is true.');
  return lines.join('\n');
}

// The ripple demo: a coding agent's six decisions build on three facts, one
// fact turns out wrong, and Caveat reopens every decision whose grounds hold
// it. Which decisions reopen comes from the runtime (rests_on_withdrawn and
// the dependents report), never from a list in this file.
const RIPPLE_FILE = 'examples/ripple/plan.cav';
const RIPPLE_EVENTS = [['plan', {}], ['docs_wrong', {}]];
const RIPPLE_FACT = 'docs_say';

// What the program builds each decision on, read from its own commit rules:
// `on plan commit D because enough using … latest(X) …`. Shown so a reader
// can count the steps; the runtime decides what reopens.
function builtOn(source) {
  const plan = {};
  for (const [, decision, expression] of source.matchAll(/^on plan commit (\w+) because enough using ([^;]+);/gm)) {
    plan[decision] = [...expression.matchAll(/latest\((\w+)\)/g)].map(match => match[1]);
  }
  return plan;
}

function stepsFrom(fact, plan) {
  const steps = {};
  let changed = true;
  while (changed) {
    changed = false;
    for (const [decision, inputs] of Object.entries(plan)) {
      const near = inputs.map(input => (input === fact ? 0 : steps[input])).filter(step => step !== undefined);
      const step = near.length ? Math.min(...near) + 1 : undefined;
      if (step !== undefined && steps[decision] !== step) { steps[decision] = step; changed = true; }
    }
  }
  return steps;
}

/** Runs the ripple demo in a fresh, disposable session; writes no files. */
export async function runRippleDemo(runtime) {
  const source = await readFile(new URL(`../${RIPPLE_FILE}`, import.meta.url), 'utf8');
  const session = runtime.open(source);
  const events = [];
  let snapshot = null;
  try {
    for (const [event, payload] of RIPPLE_EVENTS) {
      const result = session.dispatch(event, payload);
      if (result.outcome !== 'accepted') {
        throw new Error(`Ripple demo ${event} was refused (${result.origin}/${result.code}): ${result.message}`);
      }
      const { snapshot: after, ...outcome } = result;
      events.push({ event, payload, outcome });
      snapshot = after;
    }
  } finally {
    session.close();
  }
  const explanation = explain(snapshot, [...events]);
  const report = dependents(snapshot, RIPPLE_FACT);
  const text = name => snapshot.symbols.find(symbol => symbol.name === name)?.source ?? null;
  const [withdrawal] = snapshot.withdrawals;
  requireInvariant(snapshot.withdrawals.length === 1 && withdrawal.evidence === `${RIPPLE_FACT}@1`, 'exactly the wrong fact must be withdrawn');
  const plan = builtOn(source);
  const steps = stepsFrom(RIPPLE_FACT, plan);
  const reached = new Set(report.decisions.map(item => item.id));
  const redo = [];
  const stands = [];
  for (const series of explanation.decisions) {
    const revision = series.revisions.find(item => item.id === series.current);
    requireInvariant(revision, `${series.name} must have a decision`);
    const reopened = revision.history.find(entry => entry.change === 'reopened');
    const item = { decision: series.name, revision: revision.id, status: revision.status, grounds: revision.grounds.evidence, built_on: plan[series.name] ?? [] };
    if (revision.status === 'reopened') {
      requireInvariant(reached.has(revision.id), `${revision.id} reopened but the dependents report does not reach it`);
      redo.push({ ...item, steps: steps[series.name] ?? null, because: reopened?.because ?? [] });
    } else {
      requireInvariant(revision.status === 'in force' && !reached.has(revision.id), `${revision.id} must stand and rest on nothing withdrawn`);
      stands.push(item);
    }
  }
  requireInvariant(redo.length === reached.size, 'every decision resting on the wrong fact must reopen');
  return {
    schema: DEMO_SCHEMA,
    demo: 'ripple',
    inputs: 'illustrative',
    runtime: { ...runtime.identity },
    source: { file: RIPPLE_FILE, events: 'examples/ripple/plan.events.jsonl', directory: fileURLToPath(new URL('../examples/ripple', import.meta.url)), sha256: createHash('sha256').update(source).digest('hex') },
    events,
    wrong: { evidence: withdrawal.evidence, says: text(withdrawal.evidence), because: withdrawal.because, correction: text(withdrawal.because) },
    order: Object.keys(plan),
    redo: redo.sort((a, b) => (a.steps ?? Infinity) - (b.steps ?? Infinity)),
    stands,
    dependents: report,
  };
}

/** Text is derived from the report that --json returns. */
export function formatRippleDemo(report) {
  const quote = file => (/^[\w./:\\-]+$/.test(file) ? file : `"${file}"`);
  const directory = report.source.directory;
  const width = Math.max(...[...report.redo, ...report.stands].map(item => item.decision.length));
  const pad = name => name.padEnd(width);
  const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
  const fact = report.wrong.evidence.replace(/@\d+$/, '');
  const lines = [
    'CAVEAT Language: ripple demo',
    'A coding agent upgrading a library made six decisions, each recorded with',
    'what it rests on. Then one fact turns out wrong. Illustrative inputs.',
    `Program: ${report.source.file}`,
    '',
    'The plan (what the program builds each decision on):',
    ...report.order.map(name => [...report.redo, ...report.stands].find(item => item.decision === name))
      .filter(Boolean).map(item => `  ${pad(item.decision)}  <- ${item.built_on.join(', ')}`),
    '',
    `Wrong fact: ${report.wrong.evidence} "${report.wrong.says}"`,
    `  withdrawn because ${report.wrong.because}:`,
    `  "${report.wrong.correction}"`,
    '',
    `Redo (${report.redo.length}): Caveat reopened these; their grounds hold ${report.wrong.evidence}`,
    ...report.redo.map(item => `  ${pad(item.decision)}  ${item.steps === null ? '' : `${plural(item.steps, 'step')} away; `}grounds ${names(item.grounds)}`),
    `Still stands (${report.stands.length}): nothing they rest on is withdrawn`,
    ...report.stands.map(item => `  ${pad(item.decision)}  grounds ${names(item.grounds)}`),
  ];
  const far = [...report.redo].sort((a, b) => (b.steps ?? 0) - (a.steps ?? 0))[0];
  if (far?.steps > 1) lines.push('', `${far.decision} never read ${fact}; it is ${plural(far.steps, 'step')} away, and its grounds still carry it.`);
  lines.push('',
    'The same, from the shipped files:',
    `  caveat-lang dependents ${quote(path.join(directory, 'plan.cav'))} ${fact} ${quote(path.join(directory, 'plan.events.jsonl'))}`,
    `  caveat-lang explain ${quote(path.join(directory, 'plan.cav'))} ${quote(path.join(directory, 'plan.events.jsonl'))}`,
    'For your own work: record each fact as evidence, build each decision on what',
    'it read, and write a rule that reopens what rests_on_withdrawn finds.',
    'caveat-lang guide card shows how; caveat-lang init writes a starting program.',
    'Caveat records supplied evidence and authored policy; it does not establish that either is true.');
  return lines.join('\n');
}
