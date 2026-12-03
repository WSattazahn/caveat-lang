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
