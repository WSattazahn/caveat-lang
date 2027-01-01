// Replay a small, caller-owned ledger. Only ordinal names and fixed rules
// enter Caveat source. User text, including the withdrawal reasons, stays data.
const operations = {
  caveat_record: ['ledger', 'entries'],
  caveat_what_if: ['ledger', 'fact'],
  caveat_reconsider: ['ledger', 'fact', 'reason'],
};

function requireThat(valid, message) {
  if (!valid) throw new Error(message);
}

function object(value, fields, where) {
  requireThat(value && typeof value === 'object' && !Array.isArray(value), `${where} must be an object`);
  for (const field of Object.keys(value)) {
    requireThat(fields.includes(field), `${where} has an unexpected field; allowed: ${fields.join(', ')}`);
  }
}

function nonblank(value, where) {
  requireThat(typeof value === 'string' && value.trim() && value.length <= 1024,
    `${where} must be nonblank text of at most 1024 UTF-16 code units`);
}

export function validateRipple(operation, args) {
  requireThat(typeof operation === 'string' && Object.hasOwn(operations, operation), 'unknown Ripple operation');
  object(args, [...operations[operation], 'brief'], operation);
  if (Object.hasOwn(args, 'brief')) requireThat(typeof args.brief === 'boolean', 'brief must be a boolean');
  const adding = operation === 'caveat_record';
  const ledger = adding && args.ledger === undefined ? [] : args.ledger;
  requireThat(Array.isArray(ledger), 'ledger must be an array returned by a previous call');
  const entries = args.entries === undefined ? [] : args.entries;
  if (adding) requireThat(Array.isArray(entries) && (ledger.length || entries.length),
    'supply entries to start or a nonempty ledger to replay');
  requireThat(ledger.length + (adding ? entries.length : 1) <= 96,
    'ledger including this change must fit in 96 entries');

  // Reject invalid history before loading the runtime, including new claims
  // made after their grounds were withdrawn. Only the runtime reports impact.
  const known = new Map();
  const stale = new Set();
  function withdraw(id, where) {
    requireThat(known.get(id)?.kind === 'fact', `${where} must name an earlier fact`);
    requireThat(!stale.has(id), `${where} is already withdrawn`);
    stale.add(id);
    for (const prior of known.values()) {
      if (prior.kind === 'decision' && prior.because.some(ref => stale.has(ref))) stale.add(prior.id);
    }
  }
  function check(rows, previous) {
    for (const [index, row] of rows.entries()) {
      const where = `${previous ? 'ledger' : 'entries'}[${index}]`;
      if (previous && row?.kind === 'withdraw') {
        object(row, ['kind', 'fact', 'reason'], where);
        nonblank(row.reason, where + '.reason');
        withdraw(row.fact, where + '.fact');
        continue;
      }
      const decision = row?.kind === 'decision';
      requireThat(row?.kind === 'fact' || decision, `${where}.kind must be fact or decision${previous ? ' or withdraw' : ''}`);
      object(row, decision ? ['kind', 'id', 'text', 'because'] : ['kind', 'id', 'text'], where);
      requireThat(typeof row.id === 'string' && /^[a-z][a-z0-9_]{0,47}$/.test(row.id),
        `${where}.id must match ^[a-z][a-z0-9_]{0,47}$`);
      requireThat(!known.has(row.id), `${where}.id is a duplicate; give the new entry a fresh id`);
      nonblank(row.text, where + '.text');
      if (decision) {
        const refs = row.because;
        requireThat(Array.isArray(refs) && refs.length >= 1 && refs.length <= 16 && new Set(refs).size === refs.length,
          `${where}.because must list 1 to 16 unique ids`);
        for (const ref of refs) {
          requireThat(known.has(ref), `${where}.because must refer to earlier facts or decisions`);
          requireThat(!stale.has(ref), `${where}.because refers to a withdrawn fact or reopened decision`);
        }
      }
      known.set(row.id, row);
    }
  }
  check(ledger, true);
  if (adding) check(entries, false);
  else {
    withdraw(args.fact, 'fact');
    if (operation === 'caveat_reconsider') nonblank(args.reason, 'reason');
  }
}

export function runRipple(runtime, operation, args) {
  validateRipple(operation, args);
  const ledger = structuredClone([...(args.ledger ?? []), ...(args.entries ?? [])]);
  const names = new Map();
  const facts = new Map();
  const decisions = [];
  const lines = ['event record;'];
  const events = ['record'];
  let needsReview = false;
  function correct(event, index, fact) {
    const reason = 'r' + index;
    lines.push(`evidence ${reason} from "${reason}";`, `on ${event} reveal ${reason};`,
      `on ${event} withdraw ${names.get(fact)} because ${reason};`);
    if (decisions.length) {
      needsReview = true;
      lines.push(`on ${event} call review(${reason});`);
    }
  }

  for (const [index, row] of ledger.entries()) {
    if (row.kind === 'withdraw') {
      correct('record', index, row.fact);
    } else if (row.kind === 'fact') {
      const name = 'f' + index;
      names.set(row.id, name);
      facts.set(name, row.id);
      lines.push(`evidence ${name} from "${name}";`, `on record reveal ${name};`);
    } else {
      const name = 'd' + index;
      const cited = row.because.map(id => names.get(id)).map(ref =>
        facts.has(ref) ? `qualified(1, ${ref})` : `committed(${ref})`);
      lines.push(`decisions ${name} limit 1;`, `on record commit ${name} because enough citing ${cited.join(', ')};`);
      names.set(row.id, name);
      decisions.push(row);
    }
  }
  if (operation !== 'caveat_record') {
    lines.push('event correct;');
    events.push('correct');
    correct('correct', ledger.length, args.fact);
    if (operation === 'caveat_reconsider') ledger.push({ kind: 'withdraw', fact: args.fact, reason: args.reason });
  }
  if (needsReview) {
    lines.push('proc review(why evidence) {');
    for (const row of decisions) {
      const name = names.get(row.id);
      lines.push(`when committed(${name}) and not reopened(${name}) and rests_on_withdrawn(${name}) reopen ${name} because why;`);
    }
    lines.push('};');
  }

  const session = runtime.open(lines.join('\n'));
  try {
    let view;
    for (const event of events) {
      const fields = event === events.at(-1) ? ['decision_journal', ...(args.brief ? [] : ['commitment_grounds'])] : [];
      const result = session.dispatchView(event, {}, { fields });
      if (result.outcome !== 'accepted') throw new Error(`Ripple ${event} failed: ${result.message}`);
      view = result.view;
    }
    const changed = new Map(view.decision_journal.filter(item => item.change === 'reopened')
      .map(item => [item.decision, item.event]));
    const report = { schema: 'caveat-ripple/0.1', operation, ledger, affected: [], standing: [], reopened: [] };
    if (operation !== 'caveat_record') report.fact = args.fact;
    if (!args.brief) report.decisions = [];
    for (const { id, text, because } of decisions) {
      const name = names.get(id);
      const status = changed.has(name) ? 'reopened' : 'standing';
      if (changed.get(name) === 'correct') report.affected.push(id);
      report[status].push(id);
      if (!args.brief) {
        const grounds = view.commitment_grounds[name + '@1'].evidence.map(ref => facts.get(ref));
        report.decisions.push({ id, text, because, grounds, status });
      }
    }
    return report;
  } finally {
    session.close();
  }
}
