// The Night Wood games against their Caveat programs, without a browser: every
// gorge can be crossed by the moves its page allows, a week of suppers adds up
// to what the record says, and an owl that watches well gets everybody home.
// Run after `npm run build`.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, test } from 'node:test';
import { loadRuntimeFromDirectory } from '../../kit/lib/node.mjs';
import { makeNight, NIGHTS as WEEK, POT, WORRIES } from '../../web/doubtful-stew-rules.js';
import { LEVELS } from '../../web/hearsay-gorge-levels.js';
import { stoneId, stonesOf, wayAcross, withinReach } from '../../web/hearsay-gorge-rules.js';
import { createWorld, NIGHTS, REMEMBERS, SCARES, STEP, stepWorld } from '../../web/owl-on-watch-world.js';
import { analyse } from './gorge-solver.mjs';

const runtime = await loadRuntimeFromDirectory();
const open = [];
after(() => open.forEach(session => session.close()));

/** A session and a `send` that fails the test on any refusal. */
async function play(name) {
  const session = runtime.open(await readFile(new URL(`../../game/${name}.cav`, import.meta.url), 'utf8'));
  open.push(session);
  const game = { session, view: session.view() };
  game.try = (event, payload = {}) => {
    const outcome = session.dispatchView(event, payload);
    if (outcome.outcome === 'accepted') game.view = outcome.view;
    return outcome;
  };
  game.send = (event, payload) => {
    const outcome = game.try(event, payload);
    assert.equal(outcome.outcome, 'accepted', `${event} ${JSON.stringify(payload)}: ${outcome.message}`);
  };
  return game;
}

for (const [number, level] of LEVELS.entries()) {
  test(`gorge ${number + 1}, ${level.name}: ${level.pebbles} pebble(s) always suffice and one fewer does not, and the program agrees`, async () => {
    const study = analyse(level);
    assert.equal(study.pebbles(level.planks, level.pebbles), level.pebbles);
    // Each bird that makes things up is wrong at least once, and no other is.
    const wrong = Object.values(level.said).filter(words => words.some(([index, word]) => Boolean(word) !== level.good.includes(index)));
    assert.equal(wrong.length, level.tellers);

    const game = await play('hearsay_gorge');
    game.send('set_out', { supply: level.pebbles, timber: level.planks });
    for (const index of level.good) game.send('ground', { stone: stoneId(index), truth: 'good' });
    for (const [bird, words] of Object.entries(level.said)) {
      for (const [index, word] of words) game.send('tell', { bird, stone: stoneId(index), word: word ? 'good' : 'rotten' });
    }
    const shown = index => game.view.bindings[stoneId(index)];
    const laid = () => new Set(stonesOf(level).filter(index => shown(index).plank === 1));
    const stand = wanted => {
      for (const index of laid()) if (!wanted.includes(index)) game.send('lift', { stone: stoneId(index) });
      while (wanted.some(index => !laid().has(index))) {
        const { reach } = withinReach(laid(), level);
        const next = wanted.find(index => !laid().has(index) && reach.has(index));
        assert.notEqual(next, undefined, 'a stone of the plan is out of reach');
        game.send('lay', { stone: stoneId(next) });
      }
    };
    for (let turns = 0; ; turns += 1) {
      assert.ok(turns <= level.pebbles, 'the plan ran out of pebbles');
      const { hud } = game.view.bindings;
      const proved = Object.fromEntries(stonesOf(level).filter(index => shown(index).proved).map(index => [index, shown(index).proved - 1]));
      const plan = study.plan(proved, hud.pebbles, hud.planks + laid().size);
      assert.ok(plan, 'the solver has no plan');
      if (!plan.cross) {
        stand(plan.from);
        assert.ok(withinReach(laid(), level).reach.has(plan.throw));
        game.send('throw', { stone: stoneId(plan.throw) });
        continue;
      }
      stand(plan.cross);
      const way = wayAcross(laid(), index => shown(index).holds, level);
      for (const index of way) game.send('route', { stone: stoneId(index) });
      assert.equal(game.view.bindings.hud.weakest, Math.min(...way.map(index => shown(index).holds)));
      game.send('cross');
      for (const index of way) game.send('step', { stone: stoneId(index) });
      game.send('arrive');
      assert.equal(game.view.bindings.hud.stage, 2);
      break;
    }
  });
}

test('a week of suppers: the record agrees with a separate sum, night by night', async () => {
  for (const [week, looks] of [[3, true], [8, false], [21, true], [1234, true]]) {
    const game = await play('doubtful_stew');
    let hearts = 3; let fed = 0;
    for (let n = 1; n <= WEEK && hearts > 0; n += 1) {
      const evening = makeNight(week, n);
      game.send('dusk', { night: `night${n}`, guests: evening.guests, light: evening.candles,
        ...Object.fromEntries(evening.worries.map(each => [`bad_${each.id}`, each.truth])) });
      for (const find of evening.finds) {
        game.send('forage', { find: find.id, food: find.food, ...Object.fromEntries(WORRIES.map(id => [`with_${id}`, Number(find.doubts.includes(id))])) });
      }
      const known = {};
      if (looks) {
        for (const each of [...evening.worries].sort((a, b) => a.odds - b.odds).slice(0, evening.candles)) {
          game.send('inspect', { worry: each.id });
          known[each.id] = each.truth;
          assert.equal(game.view.bindings[each.id].known, 1 + each.truth);
        }
      }
      const pot = evening.finds.filter(find => !find.doubts.some(id => known[id] === 1))
        .sort((a, b) => b.food - a.food).slice(0, POT);
      for (const find of pot) game.send('put', { find: find.id });
      const carried = WORRIES.filter(id => known[id] === undefined && pot.some(find => find.doubts.includes(id)));
      assert.equal(game.view.bindings.hud.pot, pot.reduce((sum, find) => sum + find.food, 0));
      assert.deepEqual(WORRIES.filter(id => game.view.bindings[id].in_pot), carried);
      if (carried.length) assert.equal(game.try('serve', { night: `night${n}`, say_a: 0, say_b: 0, say_c: 0 }).outcome, 'rejected');
      game.send('serve', { night: `night${n}`, ...Object.fromEntries(WORRIES.map(id => [`say_${id}`, Number(carried.includes(id))])) });
      assert.deepEqual(game.view.commitment_grounds[`night${n}_supper@1`].caveats, carried.map(id => `doubt_${id}`));
      game.send('morning', { night: `night${n}` });
      const right = carried.filter(id => evening.worries.find(each => each.id === id).truth === 1);
      const eaten = pot.filter(find => !find.doubts.some(id => right.includes(id))).reduce((sum, find) => sum + find.food, 0);
      hearts = Math.max(0, hearts - right.length - Number(eaten < evening.guests));
      fed += eaten;
      const turned = game.view.decision_journal.find(entry => entry.decision === `night${n}_supper` && entry.change === 'resolved');
      assert.equal(turned.outcome, eaten);
      assert.deepEqual(turned.materialized ?? [], right.map(id => `doubt_${id}`));
      const { hud } = game.view.bindings;
      assert.deepEqual([hud.hearts, hud.fed, hud.eaten], [hearts, fed, eaten]);
    }
  }
});

/** One night watched by a player who reacts in `react` seconds. */
async function watch(night, seed, react) {
  const world = createWorld(night, seed);
  const game = await play('owl_on_watch');
  const path = index => game.view.bindings[`p${index + 1}`];
  const walking = index => path(index).walking;
  const age = index => (path(index).sight ? world.time - path(index).seen_at : 99);
  game.send('dusk', { memory: REMEMBERS });
  let wait = 0;
  while (world.time < night.dawn && world.homes < night.homes && game.view.bindings.hud.scares < SCARES) {
    game.send('advance', { dt: STEP });
    stepWorld(world, walking, ({ event, path: index, sight }) => {
      game.send(event, event === 'look' ? { path: `p${index + 1}`, sight } : { path: `p${index + 1}` });
    });
    // The page's idea of what a hoot is worth and the record's never differ.
    for (const hog of world.hogs) if (walking(hog.path)) assert.ok(path(hog.path).fresh && path(hog.path).sight === 2);
    wait -= STEP;
    if (wait > 0 || world.looking === null) continue;
    wait = react;
    const here = world.looking;
    const hog = world.hogs.find(each => each.path === here && !(each.flee > 0));
    if (hog && !walking(here) && path(here).sight === 2 && path(here).fresh) { game.send('hoot', { path: `p${here + 1}` }); continue; }
    const eyes = index => world.foxes.some(fox => fox.path === null && (fox.gap === index || fox.gap === index + 1));
    const needs = world.hogs.map(({ path: index }) => [index, (walking(index) ? (age(index) / REMEMBERS) * 2 + (eyes(index) ? 1.2 : 0) : age(index) > 1.5 ? 1.3 : 0) - (index === here ? 0.6 : 0)])
      .sort((a, b) => b[1] - a[1]);
    if (needs.length && needs[0][1] > 0.5) world.target = needs[0][0];
  }
  assert.equal(game.view.bindings.hud.homes, world.homes);
  return world.homes >= night.homes;
}

test('every night can be won by watching well, and the last is hard', async () => {
  for (const [index, night] of NIGHTS.entries()) {
    let won = 0;
    for (let seed = 1; seed <= 12; seed += 1) won += Number(await watch(night, seed * 77, 0.35));
    assert.ok(won >= [11, 10, 7, 5, 3][index], `night ${index + 1}: won ${won} of 12`);
  }
});
