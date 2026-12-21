// A differential check of dispatchView(event, payload, { reuse: true })
// against dispatchView(event, payload, { reuse: false }), the view as a new
// object each time. Over every tracked program that opens as a reactive
// session, with a seeded random stream of valid and invalid events, and over
// the Glowcap, agent ledger and Trail Rescue streams, one session goes
// through that view and a twin through the reused one.
// After every event the two outcomes must be the same JSON text, byte for
// byte, the reused view must be read-only, and every member the event left
// alone must be the object the last reused view held. Now and then the twin
// goes through dispatch(), dispatchViewDelta() or a refused event instead, so
// the view it holds goes stale and the next patch must start from nothing.
//
// The other side says { reuse: false } and does not leave it out: a call
// that names no reuse returned that view in every 1.x release and returns the
// reused one from Caveat 2.0 (docs/2.0-CANDIDATES.md, item 4), so leaving it
// out would compare the reused view with itself.
//
// DISPATCH_VIEW_EVENTS sets the random events per program (default 120) and
// DISPATCH_VIEW_SEED the seed (default 20260929).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { CaveatError, createRuntime } from '../lib/session.mjs';
import { Real, faulty, real, repo, thermostat } from './helpers.mjs';
import { loadStreams } from './workload-streams.mjs';

const EVENTS = Number(process.env.DISPATCH_VIEW_EVENTS ?? 120);
const SEED = Number(process.env.DISPATCH_VIEW_SEED ?? 20260929);

function mulberry(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };
  return { below: n => next() % Math.max(1, n), chance: p => next() / 2 ** 32 < p, unit: () => next() / 2 ** 32 };
}

const TEXTS = ['a', 'b', 'c', '602bdbec0a047a5319f53e83f336b9f7aec0e5ed', 'pr-21', 'x'.repeat(40)];

function value(random, parameter) {
  const { min, max, domain } = parameter;
  if (domain?.identifier !== undefined || domain?.id !== undefined) {
    return random.chance(0.05) ? random.below(3) + 1 : TEXTS[random.below(TEXTS.length)];
  }
  const members = domain?.entity?.members ?? domain?.member?.members;
  if (members) {
    if (random.chance(0.05)) return 'nobody';
    if (random.chance(0.2)) return random.below(members.length + 1) + 1;
    return members[random.below(members.length)];
  }
  if (random.chance(0.05)) return max + 1;
  const span = Math.min(max - min, 1e6);
  const number = min + random.unit() * span;
  if (random.chance(0.02)) return -0;
  return random.chance(0.5) ? Math.round(number) : number;
}

function randomStep(random, events) {
  if (random.chance(0.03) || !events.length) return ['no_such_event', {}];
  const { name, parameters } = events[random.below(events.length)];
  const payload = Object.fromEntries(parameters.map(parameter => [parameter.name, value(random, parameter)]));
  if (parameters.length && random.chance(0.03)) delete payload[parameters[random.below(parameters.length)].name];
  return [name, payload];
}

const fatalOf = run => { try { run(); } catch (error) { return error; } return null; };

function frozen(value) {
  if (value === null || typeof value !== 'object') return true;
  return Object.isFrozen(value) && Object.values(value).every(frozen);
}

// Plays steps on twins; `other(index)` says when the twin takes the event
// another way instead.
function play(label, source, steps, count, other = () => null) {
  const tally = { events: 0, accepted: 0, rejected: 0, fatal: 0, reused: 0, other: 0 };
  let plain = real.open(source);
  let reused = real.open(source);
  let held = null;
  try {
    for (let index = 0; index < count; index += 1) {
      const [event, payload] = Array.isArray(steps) ? steps[index] : steps(plain);
      const at = `${label}, event ${index + 1}: ${event} ${JSON.stringify(payload)}`;
      const way = other(index);
      let expected;
      const plainFatal = fatalOf(() => { expected = plain.dispatchView(event, payload, { reuse: false }); });
      let outcome;
      const reusedFatal = fatalOf(() => {
        if (way === 'dispatch') outcome = reused.dispatch(event, payload);
        else if (way === 'delta') outcome = reused.dispatchViewDelta(event, payload);
        else outcome = reused.dispatchView(event, payload, { reuse: true });
      });
      tally.events += 1;
      if (plainFatal || reusedFatal) {
        assert.ok(plainFatal && reusedFatal, `${at}: fatal on one path only: ${plainFatal?.message ?? reusedFatal?.message}`);
        assert.equal(reusedFatal.message, plainFatal.message, at);
        tally.fatal += 1;
        plain.close(); reused.close();
        plain = real.open(source);
        reused = real.open(source);
        held = null;
        continue;
      }
      if (way !== null) {
        tally.other += 1;
        // The runtime forgets the view it kept, so the next one is new.
        held = null;
        assert.equal(outcome.outcome, expected.outcome, at);
        continue;
      }
      assert.equal(JSON.stringify(outcome), JSON.stringify(expected), `${at}: not the same text`);
      if (outcome.outcome === 'accepted') {
        tally.accepted += 1;
        assert.ok(frozen(outcome.view), `${at}: the view is not read-only`);
        assert.equal(JSON.stringify(JSON.parse(reused.viewText())), JSON.stringify(outcome.view), `${at}: not the session's view`);
        if (held) {
          // A member the event left alone is the held one; one it changed is new.
          for (const [name, member] of Object.entries(outcome.view)) {
            if (member === null || typeof member !== 'object') continue;
            if (JSON.stringify(member) === JSON.stringify(held[name])) {
              assert.equal(member, held[name], `${at}: ${name} is unchanged but not reused`);
              tally.reused += 1;
            } else {
              assert.notEqual(member, held[name], `${at}: ${name} changed but is the held object`);
            }
          }
        }
        held = outcome.view;
      } else {
        tally.rejected += 1;
      }
    }
  } finally { plain.close(); reused.close(); }
  return tally;
}

const add = (total, tally) => { for (const key of Object.keys(tally)) total[key] = (total[key] ?? 0) + tally[key]; };

test('the reused view is dispatchView\'s view, byte for byte, on every tracked program', async () => {
  const listed = spawnSync('git', ['ls-files', '-z', '--', '*.cav'], { cwd: repo, encoding: 'utf8' });
  assert.equal(listed.status, 0, listed.stderr);
  const files = listed.stdout.split('\0').filter(Boolean).sort();
  const total = { programs: 0 };
  for (const [index, file] of files.entries()) {
    const source = await readFile(path.join(repo, file), 'utf8');
    let probe;
    try { probe = real.open(source); } catch (error) {
      assert.equal(error.kind, 'load', file);
      continue;
    }
    const { events } = probe.snapshot();
    probe.close();
    const random = mulberry(SEED + index);
    const ways = mulberry(SEED - index);
    const other = () => (ways.chance(0.05) ? (ways.chance(0.5) ? 'dispatch' : 'delta') : null);
    add(total, play(`${file} (seed ${SEED + index})`, source, () => randomStep(random, events), EVENTS, other));
    total.programs += 1;
  }
  console.log(`dispatch-view reuse: ${JSON.stringify(total)}`);
  assert.ok(total.programs >= 50, `only ${total.programs} programs open`);
  assert.ok(total.accepted > 0 && total.rejected > 0 && total.other > 0);
  assert.ok(total.reused > 0, 'no member was ever reused');
});

test('the reused view is dispatchView\'s view on the Glowcap, ledger and Trail Rescue streams', async () => {
  const totals = {};
  for (const { id, source, episodes, skipped } of await loadStreams()) {
    if (skipped) { console.log(`dispatch-view reuse workloads: skipped ${id}: ${skipped}`); continue; }
    const total = { episodes: 0 };
    for (const [number, steps] of episodes.entries()) {
      add(total, play(`${id} episode ${number + 1}`, source, steps, steps.length));
      total.episodes += 1;
    }
    assert.equal(total.fatal, 0, id);
    totals[id] = total;
  }
  console.log(`dispatch-view reuse workloads: ${JSON.stringify(totals)}`);
});

test('reuse is checked before the runtime is called', () => {
  const session = real.open(thermostat);
  try {
    assert.throws(() => session.dispatchView('read', { value: 20 }, { reuse: 'yes' }), TypeError);
    assert.throws(() => session.dispatchView('read', { value: 20 }, { reuse: true, fields: ['bindings'] }), TypeError);
    assert.equal(session.snapshot().sequence, 0);
    const { view } = session.dispatchView('read', { value: 20 }, { reuse: true });
    assert.equal(view.sequence, 1);
    assert.throws(() => { 'use strict'; view.bindings.extra = 1; }, TypeError);
  } finally { session.close(); }
});

const AGENT_SOURCE = `state x = 0 min 0 max 10;
state y = 1 min 0 max 10;
agent main sends set_x;
event set_x v min 0 max 10;
on set_x set x = v;
bind a.x = x;
bind b.y = y;`;

// The view a host may write to, by its name. It is what a host that edits
// its view asks for (docs/UPGRADING_TO_2.0.md), so what it is does not
// depend on what a call that leaves reuse out returns.
test('reuse: false gives the view as a new object each time, which the host may write to', () => {
  const session = real.open(AGENT_SOURCE);
  const twin = real.open(AGENT_SOURCE);
  try {
    let held = [];
    for (const [v, agent] of [[3, 'main'], [3, 'main'], [4, 'intruder'], [11, 'main'], [7, 'main']]) {
      const at = `set_x ${v} as ${agent}`;
      const outcome = session.dispatchView('set_x', { v }, { reuse: false, agent });
      const reused = twin.dispatchView('set_x', { v }, { reuse: true, agent });
      assert.equal(JSON.stringify(outcome), JSON.stringify(reused), `${at}: the text of the reused view`);
      if (outcome.outcome !== 'accepted') {
        assert.ok(agent === 'intruder' || v === 11, at);
        continue;
      }
      assert.equal(JSON.stringify(outcome.view), JSON.stringify(JSON.parse(session.viewText())), `${at}: the session's view`);
      const now = parts(outcome.view);
      assert.ok(now.every(part => !Object.isFrozen(part)), `${at}: no part is read-only`);
      assert.ok(now.every(part => !held.includes(part)), `${at}: no part of an earlier view`);
      held = held.concat(now);
      // Written to, it is the host's copy: the session and the next view do not show it.
      const before = session.viewText();
      outcome.view.sequence = -1;
      outcome.view.bindings.a.x = 'edited';
      outcome.view.bindings.extra = { made: 'by the host' };
      outcome.view.relations.push('edited');
      assert.equal(session.viewText(), before, at);
    }
    assert.equal(held.length > 0, true);
    const last = session.dispatchView('set_x', { v: 7 }, { reuse: false, agent: 'main' });
    assert.equal(last.view.bindings.a.x, 7);
    assert.equal(Object.hasOwn(last.view.bindings, 'extra'), false);
    assert.equal(last.view.relations.includes('edited'), false);
  } finally { session.close(); twin.close(); }
});

test('reuse: false with fields gives the selection, and a call may change from one view to the other', () => {
  const session = real.open(thermostat);
  const twin = real.open(thermostat);
  try {
    const selected = session.dispatchView('read', { value: 20 }, { reuse: false, fields: ['bindings'] });
    assert.deepEqual(selected, twin.dispatchView('read', { value: 20 }, { fields: ['bindings'] }));
    assert.equal(Object.isFrozen(selected.view), false);
    // One session, both views in turn: each is the session's view after its event.
    for (const [value, reuse] of [[21, true], [22, false], [23, true], [23, true], [24, false]]) {
      const outcome = session.dispatchView('read', { value }, { reuse });
      assert.equal(JSON.stringify(outcome.view), JSON.stringify(JSON.parse(session.viewText())), `read ${value}`);
      assert.equal(Object.isFrozen(outcome.view), reuse, `read ${value}`);
    }
  } finally { session.close(); twin.close(); }
});

// The one check here that is of this release and not of a view: from Caveat
// 2.0 a call that names neither reuse nor fields gets the reused view, where
// every 1.x release gave it the view of reuse: false (docs/2.0-CANDIDATES.md,
// item 4).
test('this release gives a dispatchView call that names neither reuse nor fields the reused view', () => {
  const session = real.open(thermostat);
  const twin = real.open(thermostat);
  try {
    let last = null;
    let lastTwin = null;
    for (const [value, options] of [[20, undefined], [21, {}], [21, { reuse: undefined }], [25, undefined]]) {
      const at = `read ${value}, asked with ${JSON.stringify(options) ?? 'no options'}`;
      const outcome = options === undefined ? session.dispatchView('read', { value }) : session.dispatchView('read', { value }, options);
      const reused = twin.dispatchView('read', { value }, { reuse: true });
      assert.equal(JSON.stringify(outcome), JSON.stringify(reused), at);
      assert.ok(parts(outcome.view).every(part => Object.isFrozen(part)), `${at}: every part is read-only`);
      assert.throws(() => { outcome.view.bindings.extra = 1; }, TypeError, at);
      if (last !== null) {
        for (const key of Object.keys(outcome.view)) {
          assert.equal(outcome.view[key] === last[key], reused.view[key] === lastTwin[key], `${at}: ${key} is shared as with reuse: true`);
        }
      }
      last = outcome.view;
      lastTwin = reused.view;
    }
  } finally { session.close(); twin.close(); }
});

// A runtime build older than 1.5.0 has no reused view. There a call that
// names no reuse gets the whole view, frozen, so the view such a call returns
// is read-only whichever build answers; { reuse: true } throws as it always
// has, and { reuse: false } is the host's to write to.
test('on a runtime build with no view patch, a call that names no reuse gets the whole view read-only', () => {
  const { runtime } = faulty();
  const session = runtime.open(thermostat);
  const twin = real.open(thermostat);
  try {
    const first = session.dispatchView('read', { value: 20 });
    assert.equal(JSON.stringify(first), JSON.stringify(twin.dispatchView('read', { value: 20 }, { reuse: false })));
    assert.ok(parts(first.view).every(part => Object.isFrozen(part)), 'every part is read-only');
    assert.throws(() => { first.view.bindings.extra = 1; }, TypeError);
    const second = session.dispatchView('read', { value: 21 }, {});
    assert.ok(parts(second.view).every(part => Object.isFrozen(part) && !parts(first.view).includes(part)), 'read-only, and a new object');
    assert.throws(() => session.dispatchView('read', { value: 22 }, { reuse: true }),
      error => error instanceof CaveatError && error.kind === 'load' && /predates dispatchView reuse/.test(error.message));
    const writable = session.dispatchView('read', { value: 22 }, { reuse: false });
    assert.ok(parts(writable.view).every(part => !Object.isFrozen(part)), 'reuse: false is the host\'s to write to');
    const refused = session.dispatchView('missing', {});
    assert.equal(refused.outcome, 'rejected');
  } finally { session.close(); twin.close(); }
});

test('malformed or truncated binary view patches are fatal and never return accepted', () => {
  const validBuf = () => {
    const raw = new Real(thermostat);
    try {
      return raw.dispatch_view_patch_binary_outcome('read', '{"value":20}', undefined);
    } finally { raw.free(); }
  };
  const good = validBuf();
  const trailing = new Uint8Array(good.length + 1);
  trailing.set(good);
  trailing[good.length] = 0;

  // Mask with missing member bit on a full patch (since=null, mask=0x01fe instead of 0x01ff).
  const missingMember = new Uint8Array(good);
  // Header layout: [1 (accepted), 0 (hasSince=0), seq(1 byte), 1 (hasLastEvent=1), lenTag, ...last_event, maskLo, maskHi]
  const lastEventBytes = new TextEncoder().encode('read');
  const maskOffset = 1 + 1 + 1 + 1 + 1 + lastEventBytes.length;
  missingMember[maskOffset] = 0xfe;
  missingMember[maskOffset + 1] = 0x01;

  // Mask with unknown high bit (0x02ff).
  const unknownMaskBit = new Uint8Array(good);
  unknownMaskBit[maskOffset + 1] = 0x03;

  // Infinite-varint continuation bytes that would hang without EOF / shift bounds.
  const truncatedVarint = new Uint8Array([1, 1, 0x80]);
  const overflowVarint = new Uint8Array([1, 1, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x80, 0x01]);

  // Wrong `since` (claims held sequence 99 when session holds nothing).
  const wrongSince = new Uint8Array([1, 1, 99, 1, 0, 0, 0]);

  const malformedCases = [
    ['non-Uint8Array', 'not bytes'],
    ['empty buffer', new Uint8Array(0)],
    ['unknown outcome tag', new Uint8Array([2])],
    ['truncated rejected outcome', new Uint8Array([0, 0])],
    ['invalid rejection origin tag', new Uint8Array([0, 99, 0, 0])],
    ['truncated varint', truncatedVarint],
    ['varint overflow', overflowVarint],
    ['wrong since', wrongSince],
    ['truncated valid patch', good.subarray(0, Math.floor(good.length / 2))],
    ['trailing bytes', trailing],
    ['missing member on full patch', missingMember],
    ['unknown mask bit', unknownMaskBit],
  ];

  for (const [label, bad] of malformedCases) {
    class BadBinary {
      constructor(source) { this.inner = new Real(source); this.viewCalls = 0; }
      dispatch_outcome(event, payload) { return this.inner.dispatch_outcome(event, payload); }
      dispatch_view_patch_binary_outcome() { return bad; }
      snapshot() { return this.inner.snapshot(); }
      view() { this.viewCalls += 1; return this.inner.view(); }
      save() { return this.inner.save(); }
      free() { this.inner.free(); }
    }
    const session = createRuntime(BadBinary).open(thermostat);
    try {
      assert.throws(
        () => session.dispatchView('read', { value: 20 }, { reuse: true }),
        error => error instanceof CaveatError && error.kind === 'fatal' && /malformed binary view patch/.test(error.message),
        label,
      );
      assert.equal(session.state, 'fatal', `${label}: session must become fatal`);
      assert.throws(() => session.view(), error => error instanceof CaveatError && error.kind === 'fatal', `${label}: subsequent calls must refuse`);
    } finally { session.close(); }
  }
});

test('reuse falls back to JSON text view patches when binary patch exports are absent', () => {
  const AGENT_SRC = `state x = 0 min 0 max 10;
agent main sends bump;
event bump v min 0 max 10;
on bump set x = v;
bind hud.x = x;`;

  let textCalls = 0;
  class TextPatchOnly {
    constructor(source) { this.inner = new Real(source); }
    dispatch_outcome(event, payload) { return this.inner.dispatch_outcome(event, payload); }
    dispatch_view_patch_outcome(event, payload, held) {
      textCalls += 1;
      return this.inner.dispatch_view_patch_outcome(event, payload, held);
    }
    dispatch_view_patch_outcome_as(event, payload, held, agent) {
      textCalls += 1;
      return this.inner.dispatch_view_patch_outcome_as(event, payload, held, agent);
    }
    snapshot() { return this.inner.snapshot(); }
    view() { return this.inner.view(); }
    save() { return this.inner.save(); }
    free() { this.inner.free(); }
  }

  const runtime = createRuntime(TextPatchOnly);
  const s1 = runtime.open(thermostat);
  const s2 = runtime.open(AGENT_SRC);
  try {
    const a = s1.dispatchView('read', { value: 17 }, { reuse: true });
    assert.equal(a.outcome, 'accepted');
    assert.ok(frozen(a.view));
    const b = s1.dispatchView('read', { value: 25 }, { reuse: true });
    assert.equal(b.outcome, 'accepted');
    assert.equal(b.view.cues, a.view.cues);
    assert.equal(b.view.bindings.heating.text, '0%');

    const c = s2.dispatchView('bump', { v: 4 }, { reuse: true, agent: 'main' });
    assert.equal(c.outcome, 'accepted');
    assert.equal(c.view.bindings.hud.x, 4);
    const d = s2.dispatchView('bump', { v: 5 }, { reuse: true, agent: 'other' });
    assert.equal(d.outcome, 'rejected');
    assert.equal(d.code, 'wrong_agent');
    assert.equal(textCalls, 4);
  } finally { s1.close(); s2.close(); }
});

test('binary view patch supports agent dispatch and preserves held view across refusals', () => {
  const session = real.open(AGENT_SOURCE);
  try {
    const first = session.dispatchView('set_x', { v: 3 }, { reuse: true, agent: 'main' });
    assert.equal(first.outcome, 'accepted');
    assert.equal(first.view.bindings.a.x, 3);
    assert.ok(frozen(first.view));

    const refused = session.dispatchView('set_x', { v: 4 }, { reuse: true, agent: 'intruder' });
    assert.equal(refused.outcome, 'rejected');
    assert.equal(refused.origin, 'input');
    assert.equal(refused.code, 'wrong_agent');

    const second = session.dispatchView('set_x', { v: 7 }, { reuse: true, agent: 'main' });
    assert.equal(second.outcome, 'accepted');
    assert.equal(second.view.bindings.a.x, 7);
    assert.equal(second.view.bindings.b, first.view.bindings.b, 'unchanged target reused across refusal');
  } finally { session.close(); }
});

// The parts of a view, every object and array in it.
function parts(view) {
  const found = [];
  const walk = value => {
    if (value === null || typeof value !== 'object') return;
    found.push(value);
    for (const member of Object.values(value)) walk(member);
  };
  walk(view);
  return found;
}

test('D113: a reused view keeps a leading U+FEFF, in text and in refusal messages', () => {
  const source = `identifiers limit 4096;
state head = 0;
event pushed commit id;
event checks commit id;
on pushed set head = commit;
on checks when commit != head reject "\uFEFFChecks for a commit that is not the head.";
bind pr.head = id_text(head);`;
  const plain = real.open(source);
  const reused = real.open(source);
  try {
    for (const commit of ['\uFEFF602bdbec', '\uFEFF', 'x\uFEFF']) {
      const expected = plain.dispatchView('pushed', { commit });
      const outcome = reused.dispatchView('pushed', { commit }, { reuse: true });
      assert.equal(JSON.stringify(outcome), JSON.stringify(expected), JSON.stringify(commit));
      assert.equal(outcome.view.bindings.pr.head, commit);
      // A host can send back the identifier the view shows.
      const echoed = reused.dispatchView('checks', { commit: outcome.view.bindings.pr.head }, { reuse: true });
      assert.equal(echoed.outcome, 'accepted', JSON.stringify(commit));
      plain.dispatchView('checks', { commit });
    }
    const expected = plain.dispatchView('checks', { commit: 'other' });
    const refused = reused.dispatchView('checks', { commit: 'other' }, { reuse: true });
    assert.equal(refused.outcome, 'rejected');
    assert.equal(refused.message, '\uFEFFChecks for a commit that is not the head.');
    assert.equal(JSON.stringify(refused), JSON.stringify(expected));
  } finally { plain.close(); reused.close(); }
});

test('D114: a reused view shows an examine cost of 2^56 or more as dispatchView does', () => {
  for (const cost of ['72057594037927937', '81064793292668951', '9223372036854775809', '18446744073709551615']) {
    const source = `budget 18446744073709551615;
caveat k consequence material;
event look;
on look examine k cost ${cost};
bind ui.text = "x";`;
    const plain = real.open(source);
    const reused = real.open(source);
    try {
      const expected = plain.dispatchView('look', {});
      const outcome = reused.dispatchView('look', {}, { reuse: true });
      assert.equal(outcome.outcome, 'accepted', cost);
      assert.equal(outcome.view.effects[0].cost, JSON.parse(cost), cost);
      assert.equal(JSON.stringify(outcome), JSON.stringify(expected), cost);
    } finally { plain.close(); reused.close(); }
  }
});

test('D115: a rebuilt reused view is all new objects, shared with no other member or session', () => {
  const source = `state v = 0 min 0 max 10;
event go x min 0 max 10;
on go set v = x;
bind ui.v = v;`;
  const session = real.open(source);
  const other = real.open(source);
  try {
    const first = session.dispatchView('go', { x: 1 }, { reuse: true });
    session.dispatch('go', { x: 2 });
    // dispatch() ended the reuse, so the next view is built again.
    const rebuilt = session.dispatchView('go', { x: 3 }, { reuse: true });
    const elsewhere = other.dispatchView('go', { x: 1 }, { reuse: true });
    const before = new Set(parts(first.view));
    const there = new Set(parts(elsewhere.view));
    const seen = new Set();
    for (const part of parts(rebuilt.view)) {
      assert.ok(!before.has(part), `a part of the rebuilt view is the earlier view's: ${JSON.stringify(part)}`);
      assert.ok(!there.has(part), `a part of the view is another session's: ${JSON.stringify(part)}`);
      assert.ok(!seen.has(part), `two members of the view are one object: ${JSON.stringify(part)}`);
      seen.add(part);
    }
    assert.ok(seen.size > 1);
  } finally { session.close(); other.close(); }
});
