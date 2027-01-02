// Compact, caller-owned JSON for the CLI. External labels are data. Only
// generated ordinal IDs ever reach Ripple, which computes all impact sets.
import { runRipple, validateRipple } from '../lib/ripple.mjs';

export const schema = 'caveat-ripple-handoff/0.1';
export const help = `caveat-lang ripple handoff [request.json|-] [--json]
Read JSON from a file or stdin. No .cav file needed. Keep your IDs.
{"facts":{"W":"Windows passed","L":"Linux passed"},
 "because":{"Win.zip":["W"],"Linux.zip":["L"],"Ship":["Win.zip","Linux.zip"]},
 "withdrawals":[{"fact":"W","reason":"Tested yesterday's build"}]}
facts maps IDs to text. because maps decision IDs to direct dependencies.
withdrawals is optional and ordered. Optional "preview":"L" shows what
would change next without adding to the handoff. changes[i].affected lists
newly reopened decisions. reopened and standing give the current totals.
Save handoff for the next call. Append corrections to its withdrawals.
ripple replay accepts the handoff or full report and ignores derived results.
96 total entries including corrections and preview. No files are written.`;

function check(condition, message) {
  if (!condition) throw new Error(message);
}

function fields(value, where, allowed) {
  check(value && typeof value === 'object' && !Array.isArray(value), where + ' must be an object');
  if (allowed) check(Object.keys(value).every(k => allowed.includes(k)),
    where + ' accepts only ' + allowed.join(', '));
}

// JSON.parse keeps only the last spelling of a repeated key, even if one
// spelling used a Unicode escape. Count member separators in the valid
// input and compare with the parsed tree before trusting any part of it.
export function checkHandoffKeys(json, data) {
  let members = 0;
  let quoted = false;
  for (let i = 0; i < json.length; i++) {
    if (quoted && json[i] === '\\') i++;
    else if (json[i] === '"') quoted = !quoted;
    else if (!quoted && json[i] === ':') members++;
  }
  const pending = [data];
  while (pending.length) {
    const item = pending.pop();
    if (!item || typeof item !== 'object') continue;
    const values = Object.values(item);
    if (!Array.isArray(item)) members -= values.length;
    for (const child of values) if (child && typeof child === 'object') pending.push(child);
  }
  check(members === 0, 'duplicate JSON key in handoff');
}

export function runHandoff(runtime, input) {
  fields(input, 'handoff', ['facts', 'because', 'withdrawals', 'preview']);
  const { facts, because, withdrawals = [], preview } = input;
  fields(facts, 'facts');
  fields(because, 'because');
  check(Array.isArray(withdrawals), 'withdrawals must be an array');
  const count = Object.keys(facts).length + Object.keys(because).length + withdrawals.length;
  check(count + Number(preview !== undefined) <= 96, 'handoff including preview must fit in 96 entries');

  const ids = new Map();
  const labels = new Map();
  const ledger = [];
  function add(label) {
    check(label.trim() && label.length <= 128 && !/[\u0000-\u001f\u007f]/u.test(label),
      'IDs must be nonblank, without control characters, at most 128 UTF-16 code units');
    check(!ids.has(label), 'duplicate fact and decision ID ' + JSON.stringify(label));
    const id = 'i' + ids.size;
    ids.set(label, id);
    labels.set(id, label);
    return id;
  }
  for (const [label, text] of Object.entries(facts)) {
    ledger.push({ kind: 'fact', id: add(label), text });
  }
  const pending = new Map(Object.entries(because));
  for (const label of pending.keys()) add(label);
  for (const [label, refs] of pending) {
    check(Array.isArray(refs) && refs.length >= 1 && refs.length <= 16 && new Set(refs).size === refs.length,
      'because for ' + JSON.stringify(label) + ' must list 1 to 16 unique IDs');
    check(refs.every(ref => ids.has(ref)), 'unknown dependency for ' + JSON.stringify(label));
  }
  // Import declarations in dependency order, preserving the original map
  // for handoff. All decisions precede the first withdrawal in this format.
  while (pending.size) {
    const before = pending.size;
    for (const [label, refs] of pending) {
      if (refs.some(ref => pending.has(ref))) continue;
      ledger.push({ kind: 'decision', id: ids.get(label), text: label, because: refs.map(ref => ids.get(ref)) });
      pending.delete(label);
    }
    check(pending.size < before, 'cycle in decision dependencies');
  }

  function factId(label, where) {
    check(typeof label === 'string' && Object.hasOwn(facts, label), where + ' must name a fact');
    return ids.get(label);
  }
  const corrections = withdrawals.map((row, index) => {
    const where = 'withdrawals[' + index + ']';
    fields(row, where, ['fact', 'reason']);
    return { kind: 'withdraw', fact: factId(row.fact, where + '.fact'), reason: row.reason };
  });
  const history = [...ledger, ...corrections];
  validateRipple('caveat_record', { ledger: history });
  if (preview !== undefined) {
    validateRipple('caveat_what_if', { ledger: history, fact: factId(preview, 'preview') });
  }

  const decode = list => list.map(id => labels.get(id));
  const changes = [];
  let state;
  for (const { fact, reason } of corrections) {
    state = runRipple(runtime, 'caveat_reconsider', { ledger, fact, reason, brief: true });
    changes.push({ fact: labels.get(fact), affected: decode(state.affected) });
    ledger.push({ kind: 'withdraw', fact, reason });
  }
  state ??= runRipple(runtime, 'caveat_record', { ledger, brief: true });
  const report = {
    schema, handoff: { facts, because, withdrawals }, changes,
    reopened: decode(state.reopened), standing: decode(state.standing),
  };
  if (preview !== undefined) {
    const whatIf = runRipple(runtime, 'caveat_what_if', { ledger, fact: ids.get(preview), brief: true });
    report.preview = { fact: preview, affected: decode(whatIf.affected) };
  }
  return report;
}
