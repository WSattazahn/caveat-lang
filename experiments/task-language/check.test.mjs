import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { loadRuntimeFromDirectory } from '../../kit/lib/node.mjs';
import { checkTask, encodeTask } from './check.mjs';

const program = await readFile(new URL('../../examples/tasks/refund-agent/refund.cav', import.meta.url), 'utf8');
const task = await readFile(new URL('./refund.cavtask', import.meta.url), 'utf8');
const rt = await loadRuntimeFromDirectory(process.env.CAVEAT_TEST_RUNTIME);
const iface = rt.interface(program);
const check = (source = task, name = 'refund.cav', schema = iface) => checkTask(source, name, schema);

test('checks the real interface and emits bounded operations', () => {
  const parsed = check();
  assert.equal(parsed.agent, 'payments');
  assert.equal(encodeTask(parsed), 'whole\t0\t10000\nwaiting\nreceipt-number\trefunded\treceipt\tsynthetic-\n\nfail\tno lookup');
  assert.match(encodeTask(check(task.replace('synthetic-', 'other-'))), /\tother-/);
  assert.match(encodeTask(check(task.replace(' + text(request.value)', ''))), /receipt-literal/);
});
for (const [name, source, expected] of [
  ['denied agent', task.replace('agent payments;', 'agent support;'), /cannot report/],
  ['unknown event', task.replace('report refunded', 'report refunded_typo'), /cannot report/],
  ['wrong payload field', task.replace('receipt:', 'result:'), /do not match/],
  ['forged revision field', task.replace('receipt:', 'revision:'), /do not match/],
  ['no waiting check', task.replace('require waiting;', ''), /waiting check/],
  ['no whole-number guard', task.replace('require whole request.value between 0 and 10000;', ''), /whole-number guard/],
  ['invalid bounds', task.replace('between 0 and 10000', 'between 10001 and 10000'), /invalid whole-number range/],
  ['unavailable ability', task.replace('abilities none;', 'abilities http;'), /abilities none/],
  ['trailing instructions', task + 'fail "later";', /trailing source/],
  ['statements after report', task.replace('text(request.value) };\n}', 'text(request.value) };\n  fail "later";\n}'), /terminal statement/],
  ['too much source', task + '#'.repeat(8192), /exceeds/],
]) test('rejects ' + name, () => assert.throws(() => check(source), expected));

test('rejects program mismatch, a newer required field, and an altered field type', () => {
  assert.throws(() => check(task, 'other.cav'), /program name/);
  const extra = rt.interface(program.replace('receipt id;', 'receipt id, extra id;'));
  const number = rt.interface(program.replace('receipt id;', 'receipt min 0 max 1;').replace('noting receipt;', ';'));
  assert.throws(() => check(task, 'refund.cav', extra), /do not match/);
  assert.throws(() => check(task, 'refund.cav', number), /do not match/);
});

const claimProgram = await readFile(new URL('../../examples/tasks/claim-checker/claim_checker.cav', import.meta.url), 'utf8');
const claimTask = await readFile(new URL('./claim_checker.cavtask', import.meta.url), 'utf8');
const claimInterface = rt.interface(claimProgram);
const checkClaim = (source, schema = claimInterface) => checkTask(source, 'claim_checker.cav', schema);

test('checks a numeric report against the claim-checking program', () => {
  assert.match(encodeTask(checkClaim(claimTask)), /number-if\tclaim_judged\tconfidence\t1\t90\t10/);
});
for (const [name, source, error] of [
  ['out-of-range selected score', claimTask.replace(', 90, 10', ', 101, 10'), /event field bounds/],
  ['out-of-range fallback score', claimTask.replace(', 90, 10', ', 90, 101'), /event field bounds/],
  ['unreachable conditional', claimTask.replace('value == 1', 'value == 3'), /reachable/],
  ['contradictory guards', claimTask.replace('  require waiting;', '  require whole request.value between 3 and 4;\n  require waiting;'), /cannot both pass/],
  ['unguarded conditional input', claimTask.replace('require whole request.value between 1 and 2;', ''), /whole-number guard/],
  ['a string in the numeric field', claimTask.replace('if(request.value == 1, 90, 10)', '"high"'), /value types/],
]) test('rejects ' + name, () => assert.throws(() => checkClaim(source), error));

test('detects narrower numeric bounds in a revised Caveat program', () => {
  const narrower = rt.interface(claimProgram.replace('confidence min 0 max 100;', 'confidence min 0 max 80;'));
  assert.throws(() => checkClaim(claimTask, narrower), /event field bounds/);
});
