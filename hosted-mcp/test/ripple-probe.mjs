// Shared by the local HTTP handler, the bundled Worker and the offline
// candidate check. Older published pins must not advertise newer tools.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const names = ['caveat_record', 'caveat_what_if', 'caveat_reconsider'];
const entries = [
  { kind: 'fact', id: 'tests', text: 'The test passed on this build.' },
  { kind: 'fact', id: 'copy', text: 'The manual was reviewed.' },
  { kind: 'decision', id: 'accept', text: 'Accept the build.', because: ['tests'] },
  { kind: 'decision', id: 'release', text: 'Release the build.', because: ['accept', 'copy'] },
  { kind: 'decision', id: 'print', text: 'Print the manual.', because: ['copy'] },
];

export async function checkRipple(rpc) {
  const init = await rpc('initialize', {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'ripple-probe', version: '1' },
  });
  const [major, minor] = init.serverInfo.version.split('.').map(Number);
  const supported = major > 2 || (major === 2 && minor >= 2);
  const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
  for (const extra of [{}, { _meta: meta }]) {
    const discovery = extra._meta ? await rpc('server/discover', extra) : init;
    const { tools } = await rpc('tools/list', extra);
    for (const name of names) {
      assert.equal(tools.some(tool => tool.name === name), supported, name);
      assert.equal(discovery.instructions.includes(name), supported, name);
    }
    if (!supported) continue;

    const request = (name, args) => rpc('tools/call', { name, arguments: args, ...extra });
    const call = async (name, args) => {
      const result = await request(name, args);
      assert.equal(result.isError, false, JSON.stringify(result));
      const value = result.structuredContent;
      assert.deepEqual(JSON.parse(result.content[0].text), value);
      assert.equal(value.exitCode, 0);
      assert.equal(value.inputSha256, createHash('sha256').update(JSON.stringify(args)).digest('hex'));
      assert.equal(value.report.schema, 'caveat-ripple/0.1');
      assert.equal(value.report.operation, name);
      return value.report;
    };
    const { ledger } = await call('caveat_record', { entries });
    const preview = await call('caveat_what_if', { ledger, fact: 'tests' });
    assert.deepEqual(preview.ledger, entries);
    assert.deepEqual(preview.affected, ['accept', 'release']);
    assert.deepEqual(preview.standing, ['print']);
    const reason = 'The test covered a different build.';
    const updated = await call('caveat_reconsider', { ledger, fact: 'tests', reason });
    assert.deepEqual(updated.decisions, preview.decisions);
    assert.deepEqual(updated.ledger, [...entries, { kind: 'withdraw', fact: 'tests', reason }]);
    const replay = await call('caveat_record', { ledger: updated.ledger, brief: true });
    assert.deepEqual(replay.reopened, preview.affected);
    assert.deepEqual(replay.affected, []);
    assert.deepEqual((await call('caveat_record', { ledger })).reopened, []);
    const invalid = await request('caveat_what_if', { fact: 'tests' });
    assert.equal(invalid.isError, true);
    assert.equal(invalid.structuredContent.error.kind, 'input');
  }
}
