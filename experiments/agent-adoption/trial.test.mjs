import assert from 'node:assert/strict';
import test from 'node:test';
import { compare, prompt, score } from './trial.mjs';

// Independent closure over the graph as shown to participants.
function fixture(first, stage) {
  const text = prompt('control', first, stage);
  const dependencies = text.split('\n').find(line => /^\w+ requires /.test(line));
  const graph = [...dependencies.matchAll(/(\w+) requires ([\w ]+)\./g)].map(([, key, refs]) => [key, refs.split(' and ')]);
  const changes = text.split('Confirmed corrections in order: ')[1].split('\n')[0].split('. ').map(s => s[0]);
  const lost = new Set();
  const open = () => graph.map(([id]) => id).filter(id => lost.has(id));
  const standing = () => graph.map(([id]) => id).filter(id => !lost.has(id));
  const correct = fact => {
    const before = open();
    lost.add(fact);
    for (let n = 0; n < graph.length; n++) {
      for (const [decision, refs] of graph) if (refs.some(id => lost.has(id))) lost.add(decision);
    }
    return open().filter(id => !before.includes(id));
  };
  const rounds = changes.map(correct);
  const answer = JSON.stringify({ rounds, open: open().reverse(), standing: standing(), handoff: { graph, changes } });
  const extra = prompt('control', first, 'fresh', answer).match(/further correction: (\w+)/)[1];
  const fresh = JSON.stringify({
    open: open(), standing: standing(), newly: correct(extra), afterOpen: open(), afterStanding: standing(),
  });
  return { answer, fresh };
}

function session(first = 'build') {
  const one = fixture(first, '1');
  const two = fixture(first, '2');
  return {
    id: first, arm: 'cli', first,
    steps: [{ answer: one.answer, tools: ['help', 'caveat'] }, { answer: two.answer, tools: ['caveat'] }],
    fresh: { answer: two.fresh },
  };
}

test('both task orders match the printed dependency graph, including a fresh correction', () => {
  const { groups, results } = compare([session(), session('tour')]);
  assert.equal(groups.length, 2);
  for (const group of groups) {
    assert.equal(group.bothExact, 1);
    assert.deepEqual(group.freshExact, { yes: 1, observed: 1 });
  }
  for (const row of results) {
    assert.equal(row.fresh.task, row.steps[1].task);
    assert.deepEqual(row.fresh.falsePositives, []);
    assert.deepEqual(row.fresh.falseNegatives, []);
  }
});

test('the second prompt omits the hint, and fresh receives only the handoff', () => {
  assert.match(prompt('cli', 'tour', '1'), /ripple handoff --help/);
  assert.equal(prompt('cli', 'tour', '2'), prompt('catalog', 'tour', '2'));
  assert.doesNotMatch(prompt('catalog', 'tour', '1'), /caveat/i);
  const answer = JSON.stringify({ open: ['hidden'], handoff: { key: 'visible' } });
  const fresh = prompt('control', 'tour', 'fresh', answer);
  assert.match(fresh, /visible/);
  assert.doesNotMatch(fresh, /hidden|game asset packer|exhibition/);
  assert.throws(() => prompt('cli', 'tour', 'fresh', 'nonsense'), /no handoff/);
});

test('score duplicates, missing decisions, false positives, empty rounds and a wrong replay', () => {
  const row = session();
  const first = JSON.parse(row.steps[0].answer);
  first.rounds[2] = ['music'];
  first.standing.push('music');
  first.open = first.open.filter(id => id !== 'publish').concat('music');
  row.steps[0].answer = JSON.stringify(first);
  row.fresh.answer = '{"afterOpen":["crate"]}';
  const result = score(row);
  assert.deepEqual(result.steps[0].misses.sort(), ['open', 'round3', 'standing']);
  assert.deepEqual(result.steps[0].falseNegatives, ['publish']);
  assert.deepEqual(result.steps[0].falsePositives, ['music']);
  assert.equal(result.fresh.exact, false);
  assert.deepEqual(result.fresh.falsePositives, ['crate']);
});

test('count repeat only after a real first attempt, with known second selection', () => {
  const rows = [['caveat'], ['caveat'], ['help'], [], undefined, ['caveat']].map((tools, i) => {
    const row = session();
    row.steps[0].tools = tools;
    if (i === 1) row.steps[1].tools = [];
    if (i === 5) delete row.steps[1].tools;
    return { ...row, id: String(i) };
  });
  const { groups: [group], results } = compare(rows);
  assert.deepEqual(group.selected, { yes: 3, observed: 5 });
  assert.deepEqual(group.repeated, { yes: 1, observed: 2 });
  assert.equal(results[2].steps[0].requestedHelp, true);
  assert.equal(results[2].repeat, null);
  assert.equal(results[4].steps[0].calls, null);
});

test('distinguish missing answers, zero calls, unknown measures and invalid records', () => {
  const row = { id: 'a', arm: 'control', first: 'build', steps: [
    { answer: '', tools: [], elapsedMs: 1.25, inputTokens: 0 }, { answer: 'invalid' },
  ] };
  const { results: [{ steps }], groups: [group] } = compare([row]);
  assert.equal(group.selected, null);
  assert.equal(group.blockedReplay, 1);
  assert.equal(steps[0].calls, 0);
  assert.equal(steps[0].elapsedMs, 1.25);
  assert.equal(steps[0].inputTokens, 0);
  assert.equal(steps[0].outputTokens, null);
  assert.equal(steps[1].exact, false);
  assert.equal(steps[1].falsePositives, null);
  assert.throws(() => compare([row, row]), /duplicate/);
  assert.throws(() => score({ ...row, fresh: { answer: '' } }), /without a second handoff/);
  row.steps[0].tools = ['help'];
  assert.throws(() => score(row), /contaminated/);
  row.steps[0].tools = ['shell'];
  row.steps[0].failedCalls = 2;
  assert.throws(() => score(row), /invalid measurement/);
});
