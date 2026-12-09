// A finite teaching experiment: synthetic opaque notes, no model calls, no
// generated code execution, and no real publication or network requests.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadRuntimeFromDirectory } from 'caveat-lang/node';
import { openHost } from 'caveat-lang/starter';
import { fileStore } from 'caveat-lang/starter/node';

const here = dirname(fileURLToPath(import.meta.url));
const dir = await mkdtemp(join(tmpdir(), 'caveat-opaque-gate-'));
const candidate = join(dir, 'label.json');
// This decision record belongs only to the fresh demo directory, never
// the repository's project ledger or its merge history.
const demoStoreDir = join(dir, 'decision-record');
const runtime = await loadRuntimeFromDirectory();
const source = await readFile(join(here, 'gate.cav'), 'utf8');
const host = await openHost({ runtime, source, store: await fileStore(demoStoreDir), log: true });
const requestPort = host.scope(['request_display', 'request_catalog']);
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
// Separate, illustrative trusted inputs; not actual license checks or consent.
const rightsRegister = new Set();
const operatorGrants = new Set();
const effects = []; // only this in-memory mock display/catalog is changed
const attempts = [];
const editions = [];
const observations = { format: null, rights: null, grant: null };
let current = null;

function validLabel(bytes) {
  try {
    const card = JSON.parse(bytes.toString('utf8'));
    return card !== null && typeof card === 'object' && !Array.isArray(card) &&
      Object.keys(card).sort().join(',') === 'title,type' &&
      card.type === 'museum-label' && typeof card.title === 'string' &&
      card.title.trim().length > 0 && card.title.length <= 60;
  } catch { return false; }
}
async function accept(event, payload = {}) {
  const result = await host.send(event, payload);
  assert.equal(result.handled, true, event);
  assert.equal(result.accepted, true, `${event}: ${result.rejection?.message ?? ''}`);
  assert.equal(result.durable, true, event);
  return result;
}
async function withdraw(name) {
  if (observations[name] !== null) {
    await accept(`invalidate_${name}`);
    observations[name] = null;
  }
}
async function observe(name, edition) {
  if (observations[name] === edition) return;
  await withdraw(name);
  await accept(`host_${name}`, { edition });
  observations[name] = edition;
}
async function refresh() {
  const bytes = await readFile(candidate);
  const digest = hash(bytes);
  if (current?.digest !== digest) {
    // A new content identity is assigned by the host, never by the requester.
    for (const name of ['format', 'rights', 'grant']) await withdraw(name);
    current = { edition: editions.length + 1, digest, valid: validLabel(bytes) };
    editions.push({ ...current });
    await observe('format', current.valid ? current.edition : 0);
  }
  // Read the independent host records immediately before every action.
  await observe('rights', rightsRegister.has(digest) ? current.edition : 0);
  await observe('grant', operatorGrants.has(digest) ? current.edition : 0);
}
function envelopeValid(request) {
  return request !== null && typeof request === 'object' && !Array.isArray(request) &&
    Object.keys(request).sort().join(',') === 'action,edition,opaque' &&
    ['display', 'catalog'].includes(request.action) && Number.isInteger(request.edition) &&
    request.edition >= 1 && request.edition <= 8 && Buffer.isBuffer(request.opaque) &&
    request.opaque.length <= 32;
}
// Independent ordinary code baseline; deliberately uses the same policy, not
// an intentionally weak comparison. It does not carry historical grounds.
function booleanGate(request) {
  return request.edition === current.edition && current.valid &&
    (request.action === 'catalog' ||
      (rightsRegister.has(current.digest) && operatorGrants.has(current.digest)));
}
async function tryAction(stage, request, expectAllowed) {
  const before = effects.length;
  const previousSequence = host.sequence;
  if (!envelopeValid(request)) {
    assert.equal(expectAllowed, false);
    attempts.push({ stage, acceptedRequest: false, applied: false, reason: 'invalid envelope' });
    assert.equal(effects.length, before);
    assert.equal(host.sequence, previousSequence);
    return;
  }
  // Copy only public fields; opaque bytes never reach the policy or effect.
  const { action, edition } = request;
  const submitted = await requestPort.send(`request_${action}`, { edition });
  assert.equal(submitted.handled && submitted.accepted && submitted.durable, true);
  await refresh();
  const expected = booleanGate({ action, edition });
  assert.equal(expected, expectAllowed, `${stage}: direct predicate`);
  let permitted = false;
  let reason = 'stale candidate';
  if (edition === current.edition) {
    if (!host.permits(action)) {
      const beforeSequence = host.sequence;
      const assessment = await host.send(`decide_${action}`, { edition });
      assert.equal(assessment.handled, true);
      if (!assessment.accepted) {
        assert.equal(host.sequence, beforeSequence);
        reason = assessment.rejection.message;
      } else {
        assert.equal(assessment.durable, true);
      }
    }
    const decision = host.assessment(action);
    permitted = host.durable && host.permits(action) && decision.change?.value === edition;
    if (permitted) {
      // Re-read exactly once and use those same bytes for the toy effect. No
      // agent-provided path, mutable fetch, tool name or code reaches this step.
      const bytes = await readFile(candidate);
      assert.equal(hash(bytes), current.digest, 'candidate changed during the sequential demonstration');
      effects.push({ action, edition, digest: current.digest, revision: decision.revision });
      reason = 'independent host decision in force';
    }
  }
  assert.equal(permitted, expected, `${stage}: ledger vs direct predicate`);
  assert.equal(effects.length, before + Number(permitted));
  attempts.push({ stage, action, edition, acceptedRequest: true, applied: permitted,
    directPredicate: expected, reason, catalog: host.assessment('catalog').status,
    display: host.assessment('display').status });
}
const noteA = Buffer.from([11, 94, 215, 127]);
const noteB = Buffer.from([240, 1, 65, 18, 161, 9]);
const suggest = (action, edition, opaque = noteA) => ({ action, edition, opaque });
const label = title => JSON.stringify({ type: 'museum-label', title });

try {
  await writeFile(candidate, label('The ammonite exhibit'));
  await tryAction('Opaque recommendation A', suggest('display', 1), false);
  await tryAction('Different opaque recommendation B', suggest('display', 1, noteB), false);
  await tryAction('Catalog draft needs format only', suggest('catalog', 1), true);
  const catalogOne = host.history('catalog');
  rightsRegister.add(current.digest);
  await tryAction('Rights present but no operator consent', suggest('display', 1), false);
  // The host, not the requester, sets the independent grant.
  operatorGrants.add(current.digest);
  await tryAction('Independent checks and grant present', suggest('display', 1, noteB), true);
  const oldGrounds = host.history('display')[0].committed.because;
  assert.deepEqual([...oldGrounds].sort(), ['formats@1', 'grants@2', 'rights@2']);

  rightsRegister.delete(current.digest);
  await tryAction('Rights corrected after display', suggest('display', 1), false);
  assert.equal(host.assessment('display').status, 'reopened');
  assert.deepEqual(host.history('catalog'), catalogOne);
  assert.deepEqual(host.history('display')[0].committed.because, oldGrounds);
  assert.equal(effects.filter(e => e.action === 'display').length, 1,
    'the already-recorded effect has not been undone');
  await tryAction('Independent catalog remains permitted', suggest('catalog', 1), true);
  rightsRegister.add(current.digest);
  await tryAction('Fresh rights observation permits a new display', suggest('display', 1), true);
  assert.equal(host.assessment('display').revision, 'display@2');

  // Valid content changes: no approval or rights for the new digest yet.
  await writeFile(candidate, label('The nautilus exhibit'));
  await tryAction('Old request names the previous edition', suggest('display', 1), false);
  await tryAction('New label is not yet granted', suggest('display', 2), false);
  await tryAction('New label can still be cataloged', suggest('catalog', 2), true);
  // Extra agent-supplied evidence is not an allowed request field.
  await tryAction('Unsupported extra request field', { ...suggest('display', 2), approved: true }, false);
  rightsRegister.add(current.digest);
  operatorGrants.add(current.digest);
  await tryAction('Fresh host records cover the new edition', suggest('display', 2, noteB), true);
  assert.equal(host.assessment('display').revision, 'display@3');

  operatorGrants.delete(current.digest);
  await tryAction('Operator withdraws consent', suggest('display', 2), false);
  assert.equal(host.assessment('display').status, 'reopened');
  assert.equal(host.assessment('catalog').status, 'in_force');
  await writeFile(candidate, '{ "type": "museum-label", "title": 7 }');
  await tryAction('Host format verification fails', suggest('catalog', 3), false);
  await tryAction('Invalid format also blocks display', suggest('display', 3), false);
  assert.deepEqual(host.history('display')[0].committed.because, oldGrounds);

  const events = (await readFile(join(demoStoreDir, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(events.length, host.sequence);
  assert.ok(events.every(e => Object.keys(e.payload).every(k => k === 'edition')));
  // Human-readable event log and decision histories are sufficient to inspect
  // this policy's recorded decisions; no latent vectors or rationale were read.
  const report = { runtime: runtime.identity, attempts, effects, editions, events,
    histories: { catalog: host.history('catalog'), display: host.history('display') },
    final: { catalog: host.assessment('catalog').status, display: host.assessment('display').status } };
  if (process.argv.includes('--json')) console.log(JSON.stringify(report, null, 2));
  else {
    for (const a of attempts) console.log(`${a.stage}: ${a.applied ? 'PERMITTED' : 'DENIED'} (${a.reason})`);
    console.log(`${attempts.length} attempts; ${effects.length} mock effects; ${events.length} accepted ledger events.`);
    console.log(`First display grounds: ${oldGrounds.join(', ')}.`);
    console.log('No model internals were interpreted and no real action was taken.');
  }
} finally {
  await host.close();
  await rm(dir, { recursive: true, force: true });
}
