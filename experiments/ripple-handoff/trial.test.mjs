import test from 'node:test';
import assert from 'node:assert/strict';
import { prompt, score, compare } from './trial.mjs';

const answer = {
  preview: ['deploy', 'accept', 'notice'], afterPreview: [],
  rounds: [['deploy', 'accept', 'notice'], ['backup'], []],
  open: ['backup', 'deploy', 'notice', 'accept'], standing: ['print'],
  withdrawn: ['build', 'db', 'color'],
  because: { accept: ['build'], deploy: ['db', 'accept'], notice: ['copy', 'deploy'], print: ['copy'], backup: ['db'] },
};
const run = { arm: 'control', task: 'release', answer: JSON.stringify(answer) };

test('each prompt differs only in whether it offers the CLI', () => {
  for (const task of ['release', 'venue']) {
    const control = prompt(task);
    const cli = prompt(task, 'cli');
    assert.doesNotMatch(control, /caveat/i);
    assert.match(cli, /caveat\.mjs/);
    assert.equal(control.slice(control.indexOf('\n')), cli.slice(cli.indexOf('\n')));
  }
});

test('sets accept permutations, and a duplicate or repeat opening loses credit', () => {
  assert.equal(score(run).points, 9);
  const altered = { ...answer, afterPreview: ['notice'], rounds: [answer.preview, ['backup', 'notice'], ['print']],
    standing: ['print', 'print'], withdrawn: ['db', 'build', 'color'], because: { ...answer.because, notice: ['db'] } };
  assert.deepEqual(score({ ...run, answer: JSON.stringify(altered) }).misses,
    ['unchanged', 'round2', 'round3', 'standing', 'withdrawn', 'because']);
});

test('bad replies stay in the denominator and missing costs stay unknown', () => {
  const { results, groups } = compare([
    { ...run, tools: [], elapsedMs: 10, inputTokens: 200, outputTokens: 90 },
    { ...run, answer: 'bad', elapsedMs: 30 },
    { ...run, arm: 'cli', tools: ['caveat', 'shell'], failedCalls: 1 },
    { ...run, arm: 'cli', tools: [], failedCalls: 0 },
  ]);
  assert.equal(results[1].points, 0);
  assert.equal(groups[0].perfectRate, 0.5);
  assert.equal(groups[0].meanInputTokens, null);
  assert.equal(groups[0].meanElapsedMs, 20);
  assert.equal(groups[1].selectedRate, 0.5);
  assert.equal(groups[1].meanFailedCalls, 0.5);
  assert.equal(groups[1].meanCalls, 1);
});

test('rejects invalid or contaminated observations', () => {
  for (const edit of [{ elapsedMs: -1 }, { tools: ['caveat'] }, { tools: [], failedCalls: 1 },
    { task: 'other' }, { arm: 'other' }, { inputTokens: 1.5 }]) assert.throws(() => score({ ...run, ...edit }));
  assert.throws(() => compare([]));
});
