// An optional compatibility review for this specific fixture. Supply already
// installed, verified rc.15 and 1.7.0 package folders. This compares structured
// WASM outcomes/saves/restores, not the repository's native byte-level sweep.
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { readFileSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [oldDir, newDir] = process.argv.slice(2).map(value => resolve(value));
assert.ok(oldDir && newDir, 'Usage: node compare-published.mjs RC15_KIT V1_7_KIT');
assert.equal(JSON.parse(readFileSync(join(oldDir, 'package.json'), 'utf8')).version, '0.1.0-rc.15');
assert.equal(JSON.parse(readFileSync(join(newDir, 'package.json'), 'utf8')).version, '1.7.0');
async function load(dir) {
  const { loadRuntimeFromDirectory } = await import(pathToFileURL(join(dir, 'lib/node.mjs')).href);
  return loadRuntimeFromDirectory();
}
const [old, modern] = await Promise.all([load(oldDir), load(newDir)]);
const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, 'gate.cav'), 'utf8');
const scenarios = JSON.parse(readFileSync(join(here, 'gate.scenarios.json'), 'utf8')).scenarios;
const addedFields = new Set(['source_sha256', 'source_unrecorded_through', 'evidence_order']);
const mask = (1n << 64n) - 1n;
let comparisons = 0, refusals = 0, d026Differences = 0;

function compare(a, b, path) {
  if (isDeepStrictEqual(a, b)) return;
  // The repository's reviewed D026 fix propagates the withdrawn caveat to a
  // reopened decision and its predicate-derived bindings. No value, event,
  // grounds, decision status or other field is permitted to change here.
  const d026 = /^(?:outcome\/snapshot\/|save\/|restored\/)(?:reopening_qualifications\/(?:catalog|display)@\d+|predicate_qualifications\/reopened\/(?:catalog|display)@\d+|binding_(?:qualifications|explanations)\/gate\/(?:catalog|display)|commitment_bases\/(?:catalog|display)@\d+\/provenance)\/caveats$/;
  if (d026.test(path) && (a === undefined || isDeepStrictEqual(a, [])) &&
      isDeepStrictEqual(b, ['withdrawn'])) { d026Differences++; return; }
  // Re-evaluating an already reopened decision can carry that old doubt in
  // its lineage. The later runtime records the same withdrawn caveat in the
  // provenance and corresponding retained edges; no grounds are removed.
  if (/^(?:outcome\/snapshot\/|save\/|restored\/)(?:commitments|effects)\/\d+\/retained$/.test(path) &&
      isDeepStrictEqual(a, []) && isDeepStrictEqual(b, ['withdrawn'])) { d026Differences++; return; }
  if (/^outcome\/snapshot\/commitments\/\d+\/retained_authorship$/.test(path) &&
      isDeepStrictEqual(a, []) && isDeepStrictEqual(b, [{ caveat: 'withdrawn', written_by: null, written_elsewhere: null }])) {
    d026Differences++; return;
  }
  if (['outcome/snapshot/relations', 'save/graph/relations', 'restored/graph/relations'].includes(path)) {
    const decision = value => /^(?:catalog|display)@(?!1$)\d+$/.test(value);
    const isNewEdge = edge => Array.isArray(edge)
      ? edge.length === 3 && decision(edge[0]) && edge[1] === 'retains' && edge[2] === 'withdrawn'
      : Object.keys(edge).sort().join(',') === 'from,origin,relation,to' &&
        decision(edge.from) && edge.relation === 'retains' && edge.to === 'withdrawn' && edge.origin === 'live';
    assert.ok(Array.isArray(a) && Array.isArray(b), path);
    assert.ok(!a.some(isNewEdge), `${path}: old relation must not be removed`);
    const remaining = b.filter(edge => !isNewEdge(edge));
    assert.deepEqual(a, remaining, path);
    d026Differences += b.length - remaining.length;
    return;
  }
  if (a && b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b)) {
    if (Array.isArray(a)) assert.equal(a.length, b.length, path);
    for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (!addedFields.has(key)) compare(a[key], b[key], `${path}/${key}`);
    }
    return;
  }
  assert.deepEqual(a, b, path);
}
function checkStep(a, b, event, payload) {
  const first = a.dispatch(event, payload), second = b.dispatch(event, payload);
  assert.equal(first.outcome, second.outcome, event);
  if (first.outcome === 'rejected') refusals++;
  compare(first, second, 'outcome');
  const x = a.save(), y = b.save();
  compare(JSON.parse(x), JSON.parse(y), 'save');
  const restoredOld = old.restore(source, x), restoredNew = modern.restore(source, y);
  try { compare(JSON.parse(restoredOld.save()), JSON.parse(restoredNew.save()), 'restored'); }
  finally { restoredOld.close(); restoredNew.close(); }
  comparisons++;
}
function withSessions(fn) {
  const a = old.open(source), b = modern.open(source);
  try { fn(a, b); } finally { a.close(); b.close(); }
}
// Same xorshift distribution and 8 x 150 sends as save_sweep.rs. Additionally
// cover the authored display decisions with all five scenario event sequences.
for (let run = 0; run < 8; run++) {
  let seed = 0x9E3779B97F4A7C15n ^ ((BigInt(run + 1) * 0xD1B54A32D192ED03n) & mask);
  function below(n) {
    seed ^= seed >> 12n; seed ^= (seed << 25n) & mask; seed ^= seed >> 27n;
    return Number(((seed * 0x2545F4914F6CDD1Dn) & mask) % BigInt(n));
  }
  function number(min, max) {
    switch (below(6)) {
      case 0: return min;
      case 1: return max;
      case 2: return Math.round(min + (max - min) * (below(1001) / 1000));
      default: return min + (max - min) * (below(1000001) / 1000000);
    }
  }
  withSessions((a, b) => {
    const signatures = a.snapshot().events;
    assert.deepEqual(signatures, b.snapshot().events);
    for (let i = 0; i < 150; i++) {
      const e = signatures[below(signatures.length)];
      checkStep(a, b, e.name, Object.fromEntries(e.parameters.map(p => [p.name, number(p.min, p.max)])));
    }
  });
}
assert.equal(comparisons, 1200);
assert.equal(refusals, 624);
for (const scenario of scenarios) withSessions((a, b) => {
  for (const step of scenario.steps) if (step.send) checkStep(a, b, step.send, step.payload ?? {});
});
assert.equal(comparisons, 1255);
assert.equal(refusals, 638);
assert.ok(d026Differences > 0, 'D026 positive control did not exercise the reviewed change');
console.log(`${comparisons} structured outcome/save/restore comparisons; ${refusals} matching refusals; ${d026Differences} expected D026 caveat additions; no other differences.`);
