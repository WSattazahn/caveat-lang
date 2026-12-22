// Plays the Night Wood games in real browsers with real input, from an empty
// browser: every gorge, a whole week of suppers, and nights on watch, on a
// desktop with mouse and keyboard and on a phone by touch. Also undo, a reload
// in the middle, losing, a damaged save, a runtime that will not start, and the
// notes left at the old games' addresses. Run after `npm run build`.
//   BROWSERS=chromium,webkit   which browsers (default chromium)
//   WATCHES=5                  how many nights of Owl on Watch to win (default 1)
//   NIGHT_WOOD_PARTS=gorge,stew,owl,edges  which parts (default all)
//   BROWSER_PATH=...           a browser already on this machine
//   SITE_URL=...               test a deployed copy instead
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import * as playwright from 'playwright';
import { analyse, crossings } from './games/gorge-solver.mjs';
import { LEVELS } from '../web/hearsay-gorge-levels.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const results = path.join(root, 'test-results');
const port = process.env.PORT || '4187';
const site = process.env.SITE_URL || `http://127.0.0.1:${port}/`;
const at = page => new URL(page, site.endsWith('/') ? site : `${site}/`).href;
const watches = Number(process.env.WATCHES || 1);
// Its own name, and unknown parts fail: the workflow already has a GAMES=true,
// which once made this file pass without playing anything.
const PARTS = ['gorge', 'stew', 'owl', 'edges'];
const parts = process.env.NIGHT_WOOD_PARTS ? process.env.NIGHT_WOOD_PARTS.split(',') : PARTS;
assert.deepEqual(parts.filter(part => !PARTS.includes(part)), [], 'NIGHT_WOOD_PARTS names a part that does not exist');
let server;

async function startServer() {
  if (process.env.SITE_URL) return;
  server = spawn(process.execPath, ['scripts/serve.mjs'], {
    cwd: root, env: { ...process.env, PORT: port }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Server did not start: ${output}`)), 10000);
    const collect = chunk => {
      output += chunk;
      if (output.includes('CAVEAT games:')) { clearTimeout(timeout); resolve(); }
    };
    server.stdout.on('data', collect);
    server.stderr.on('data', collect);
    server.once('exit', code => { clearTimeout(timeout); reject(new Error(`Server exited ${code}: ${output}`)); });
  });
}

/** A fresh browser profile whose page fails the test on any error. */
async function fresh(browser, device, options = {}) {
  const context = await browser.newContext({ ...device, ...options });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('response', response => { if (response.status() >= 400) errors.push(`HTTP ${response.status()} ${response.url()}`); });
  page.press1 = target => (device.hasTouch ? target.tap() : target.click());
  page.done = async () => { assert.deepEqual(errors, []); await context.close(); };
  page.errors = errors;
  return page;
}
const button = (page, name) => page.getByRole('button', { name, exact: true });
async function fits(page, what) {
  const [content, width] = await page.evaluate(() => [document.documentElement.scrollWidth, innerWidth]);
  assert.ok(content <= width, `${what}: ${content}px of content in ${width}px`);
}

// --- Hearsay Gorge -------------------------------------------------------------

async function gorge(browser, name, device, options) {
  const page = await fresh(browser, device, options);
  const shot = part => page.screenshot({ path: path.join(results, `night-wood-gorge-${name}-${part}.png`) });
  const state = () => page.evaluate(() => {
    const { bindings } = window.__gorge.view();
    const { number } = window.__gorge.level();
    return { bindings, number, busy: window.__gorge.busy(), done: window.__gorge.done(), clean: window.__gorge.clean() };
  });
  const stone = index => page.locator(`[data-stone="${index}"]`);
  const say = () => page.locator('#say').innerText();

  // From the front page, as a visitor would.
  await page.goto(at('./'));
  await fits(page, 'front page');
  await page.press1(page.getByRole('link', { name: /Hearsay Gorge/ }));
  await page.waitForFunction(() => window.__gorge);
  await page.press1(button(page, 'Play'));
  await fits(page, 'gorge');
  await shot('start');

  const laid = now => LEVELS[now.number] && Object.entries(now.bindings).filter(([id, value]) => /^s\d+$/.test(id) && value.plank === 1).map(([id]) => Number(id.slice(1)) - 1);
  async function stand(wanted) {
    let now = await state();
    if (laid(now).some(index => !wanted.includes(index)) || wanted.some(index => !laid(now).includes(index))) await page.press1(page.locator('#use-plank'));
    for (let guard = 0; guard < 60; guard += 1) {
      now = await state();
      const extra = laid(now).filter(index => !wanted.includes(index));
      const missing = wanted.filter(index => !laid(now).includes(index));
      if (missing.length === 0 && extra.length === 0) return;
      // Lay what is within reach first, so nothing needed is cut off, then tidy.
      let pressed = false;
      for (const index of now.bindings.hud.planks > 0 ? [...missing, ...extra] : [...extra, ...missing]) {
        if (!(await stone(index).getAttribute('class')).includes('reach')) continue;
        await page.press1(stone(index));
        pressed = true;
        break;
      }
      assert.ok(pressed, `nothing to press: wanted ${wanted}, laid ${laid(now)}`);
    }
    assert.fail('never got the planks where they belong');
  }

  for (const [number, level] of LEVELS.entries()) {
    assert.equal((await state()).number, number);
    await page.getByRole('heading', { name: `Hearsay Gorge ${number + 1}: ${level.name}` }).waitFor();
    if (number === 0) await smallThings();
    const study = analyse(level);
    for (;;) {
      const now = await state();
      const { hud } = now.bindings;
      const proved = Object.fromEntries(Object.entries(now.bindings).filter(([id, value]) => /^s\d+$/.test(id) && value.proved).map(([id, value]) => [Number(id.slice(1)) - 1, value.proved - 1]));
      const plan = study.plan(proved, hud.pebbles, hud.planks + laid(now).length);
      assert.ok(plan, `gorge ${number + 1}: no plan left`);
      await stand(plan.cross ?? plan.from);
      if (plan.cross) break;
      await page.press1(page.locator('#use-pebble'));
      await page.press1(stone(plan.throw));
      assert.match(await say(), /^A (good|rotten) stone\./);
    }
    if (number === 9) await shot('bridge');
    await page.press1(button(page, 'Cross'));
    // A bridge that rests on a bird's word is asked about first; a proved one is not.
    await page.waitForFunction(() => document.querySelector('#sheet').open || window.__gorge.busy() || window.__gorge.view().bindings.hud.stage === 2);
    const go = page.locator('#go');
    if (await go.count()) {
      assert.match(await page.locator('#sheet').innerText(), /word alone|and the /);
      await page.press1(go);
    }
    await page.getByRole('heading', { name: 'Across!' }).waitFor();
    assert.equal((await state()).done[number], 2, `gorge ${number + 1} is a clean crossing`);
    if (number === 11) await shot('last');
    else await page.press1(button(page, 'Next gorge'));
  }
  assert.match(await page.locator('#sheet').innerText(), /last gorge/);
  await page.press1(button(page, 'All crossings'));
  assert.equal(await page.locator('.levels .done').count(), 12);
  await page.press1(page.locator('[data-level="4"]'));
  await page.getByRole('heading', { name: /Hearsay Gorge 5/ }).waitFor();
  await page.done();

  async function smallThings() {
    // Out of reach, laying, undo and a reload in the middle.
    const [near] = LEVELS[0].said.wren.concat(LEVELS[0].said.magpie).filter(([index, word]) => word && index < LEVELS[0].columns);
    await page.press1(stone(LEVELS[0].columns * (LEVELS[0].rows - 1)));
    assert.match(await say(), /Out of reach/);
    await page.press1(stone(near[0]));
    assert.match(await say(), /rests on the/);
    const before = (await state()).bindings.hud.planks;
    assert.equal(before, LEVELS[0].planks - 1);
    await page.reload();
    await page.waitForFunction(() => window.__gorge);
    assert.equal((await state()).bindings.hud.planks, before);
    assert.equal(await page.locator('#sheet').evaluate(sheet => sheet.open), false);
    await page.press1(button(page, 'Undo'));
    assert.equal((await state()).bindings.hud.planks, LEVELS[0].planks);
    assert.equal(await button(page, 'Undo').isDisabled(), true);
    // A bird tells what it said.
    await page.press1(page.locator('.bird').first());
    assert.match(await say(), /called \d+ good/);
    await page.press1(page.locator('.bird').first());
  }
}

/** Crosses on a bad word, falls in and takes it back, by keyboard alone. */
async function splash(browser, name, device) {
  const page = await fresh(browser, device);
  await page.goto(at('hearsay-gorge.html'));
  await page.waitForFunction(() => window.__gorge);
  await page.keyboard.press('Enter');
  // The first gorge with a bridge the birds vouch for that has a rotten stone in it.
  const vouches = (level, index) => Object.values(level.said).some(words => words.some(([at, word]) => at === index && word));
  const trap = level => crossings(level).find(({ path: way }) => way.length <= level.planks
    && way.every(index => vouches(level, index)) && way.some(index => !level.good.includes(index)));
  const number = LEVELS.findIndex(trap);
  await button(page, 'Crossings').focus();
  await page.keyboard.press('Enter');
  await page.locator(`[data-level="${number}"]`).focus();
  await page.keyboard.press('Enter');
  await page.waitForFunction(wanted => window.__gorge.level().number === wanted, number);
  for (const index of trap(LEVELS[number]).path) {
    await page.locator(`[data-stone="${index}"]`).focus();
    await page.keyboard.press('Enter');
  }
  await page.locator('#cross').focus();
  await page.keyboard.press('Enter');
  await page.locator('#go').waitFor();
  await page.keyboard.press('Enter');
  await page.getByRole('heading', { name: 'Splash!' }).waitFor();
  await page.screenshot({ path: path.join(results, `night-wood-gorge-${name}-splash.png`) });
  await page.keyboard.press('Enter');
  assert.equal(await page.evaluate(() => window.__gorge.view().bindings.hud.stage), 0);
  assert.equal(await page.evaluate(() => window.__gorge.clean()), false);
  await page.done();
}

// --- Doubtful Stew -------------------------------------------------------------

async function stew(browser, name, device, options) {
  const page = await fresh(browser, device, options);
  const shot = part => page.screenshot({ path: path.join(results, `night-wood-stew-${name}-${part}.png`) });
  const state = () => page.evaluate(() => ({ bindings: window.__stew.view().bindings, night: window.__stew.night(), week: window.__stew.week(), best: window.__stew.best() }));
  const find = id => page.locator(`#finds [data-find="${id}"]`);

  await page.goto(at('doubtful-stew.html?week=12'));
  await page.waitForFunction(() => window.__stew);
  await page.press1(button(page, 'Cook'));
  await fits(page, 'stew');
  await shot('start');
  assert.equal(await button(page, 'Serve supper').isDisabled(), true);

  // In, out and undo.
  await page.press1(find('f1'));
  await page.press1(find('f2'));
  assert.equal((await state()).bindings.hud.in_pot, 2);
  await page.press1(page.locator('#inside [data-find="f1"]'));
  assert.equal((await state()).bindings.hud.in_pot, 1);
  await page.press1(button(page, 'Undo'));
  assert.equal((await state()).bindings.hud.in_pot, 2);
  await page.press1(button(page, 'Undo'));
  await page.press1(button(page, 'Undo'));
  assert.equal((await state()).bindings.hud.in_pot, 0);
  assert.equal(await button(page, 'Undo').isDisabled(), true);

  let nights = 0;
  for (;;) {
    nights += 1;
    let { bindings, night } = await state();
    // Look at the likeliest doubts first, as far as the candles go.
    for (const worry of [...night.worries].sort((a, b) => a.odds - b.odds).slice(0, bindings.hud.candles)) {
      await page.press1(page.locator(`[data-look="${worry.id}"]`));
      assert.equal(await page.locator('#say').innerText().then(text => text.startsWith(worry.truth ? worry.bad : worry.fine)), true);
    }
    ({ bindings } = await state());
    assert.equal(await button(page, 'Undo').isDisabled(), true, 'a look cannot be taken back');
    const open = food => food.doubts.filter(id => bindings[id].known === 0).length;
    const sure = night.finds.filter(food => bindings[food.id].here === 1).sort((a, b) => open(a) - open(b) || b.food - a.food);
    let pot = sure.slice(0, 5);
    if (pot.reduce((sum, food) => sum + food.food, 0) < night.guests) pot = [...sure].sort((a, b) => b.food - a.food).slice(0, 5);
    for (const food of pot) await page.press1(find(food.id));
    if (nights === 2) {
      // A reload in the middle of cooking finds the same pot.
      await page.reload();
      await page.waitForFunction(() => window.__stew);
      assert.equal((await state()).bindings.hud.in_pot, pot.length);
    }
    ({ bindings } = await state());
    const carried = night.worries.filter(worry => bindings[worry.id].in_pot);
    await page.press1(button(page, 'Serve supper'));
    if (carried.length || bindings.hud.pot < night.guests) {
      const sheet = await page.locator('#sheet').innerText();
      for (const worry of carried) assert.ok(sheet.includes(worry.say), worry.say);
      if (nights === 1) await shot('own-up');
      await page.press1(page.locator('#go'));
    }
    await page.locator('#on').waitFor();
    const { hud } = (await state()).bindings;
    const bad = carried.filter(worry => worry.truth).length + Number(hud.eaten < night.guests);
    assert.equal(hud.hearts, Math.max(0, bindings.hud.hearts - bad));
    if (nights === 3) {
      // The morning's news is still there after a reload.
      await page.reload();
      await page.locator('#on').waitFor();
    }
    await page.press1(page.locator('#on'));
    if (hud.hearts === 0 || nights === 7) break;
    await page.waitForFunction(number => window.__stew.night().number === number, nights + 1);
  }
  await page.locator('.suppers').waitFor();
  assert.equal(await page.locator('.suppers tbody tr').count(), nights);
  await shot('end');
  await page.press1(button(page, 'Same week again'));
  const again = await state();
  assert.deepEqual([again.week, again.night.number, again.bindings.hud.hearts], [12, 1, 3]);

  // Losing: serve one small thing a night.
  for (let n = 1; n <= 3; n += 1) {
    await page.waitForFunction(number => window.__stew.night().number === number, n);
    const plain = (await state()).night.finds.find(food => food.doubts.length === 0);
    await page.press1(find(plain.id));
    await page.press1(button(page, 'Serve supper'));
    assert.match(await page.locator('#sheet').innerText(), /Somebody goes to bed hungry/);
    await page.press1(button(page, 'Serve anyway'));
    await page.locator('#on').waitFor();
    await page.press1(page.locator('#on'));
  }
  await page.getByRole('heading', { name: 'The camp has had enough' }).waitFor();
  await page.press1(button(page, 'New week').last());
  await page.waitForFunction(() => window.__stew.night().number === 1 && window.__stew.view().bindings.hud.hearts === 3);
  await page.done();
  return nights;
}

// --- Owl on Watch --------------------------------------------------------------

async function owl(browser, name, device, nights) {
  const page = await fresh(browser, device);
  const shot = part => page.screenshot({ path: path.join(results, `night-wood-owl-${name}-${part}.png`) });
  await page.goto(at('owl-on-watch.html'));
  await page.waitForFunction(() => window.__owl);
  await page.press1(button(page, 'Start the night'));
  await fits(page, 'owl');

  // Pausing stops the wood.
  await page.press1(button(page, 'Pause'));
  const still = await page.evaluate(() => window.__owl.world().time);
  await page.waitForTimeout(400);
  assert.equal(await page.evaluate(() => window.__owl.world().time), still);
  await page.press1(page.locator('#resume'));

  // Only what the player can see: where hedgehogs are, how old each look is,
  // which hoots stand, and eyes shining in the trees.
  const see = () => page.evaluate(() => {
    const world = window.__owl.world();
    const { bindings } = window.__owl.view();
    return {
      state: window.__owl.state(), looking: world.looking, target: world.target, paths: world.night.paths,
      hogs: world.hogs.map(hog => ({ path: hog.path, flee: hog.flee > 0 })),
      eyes: world.foxes.filter(fox => fox.path === null).map(fox => fox.gap),
      rows: world.sight.map((_, i) => { const p = bindings[`p${i + 1}`]; return { sight: p.sight, fresh: p.fresh, walking: p.walking, age: p.sight ? world.time - p.seen_at : 99 }; }),
    };
  });
  async function look(from, to) {
    if (!device.hasTouch) {
      for (let i = from; i !== to; i += Math.sign(to - from)) await page.keyboard.press(to > from ? 'ArrowRight' : 'ArrowLeft');
      return;
    }
    const spot = await page.evaluate(index => {
      const box = document.querySelector(`.sign[data-path="${index}"] .base`).getBoundingClientRect();
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    }, to);
    await page.touchscreen.tap(spot.x, spot.y);
  }
  const hoot = () => (device.hasTouch ? page.press1(page.locator('#hoot')) : page.keyboard.press(' '));

  for (let night = 0; night < nights; night += 1) {
    let tries = 0;
    for (;;) {
      tries += 1;
      assert.ok(tries <= 12, `${name}: night ${night + 1} was not won in 12 tries`);
      let pictured = false;
      for (;;) {
        const now = await see();
        if (now.state === 'over') break;
        assert.equal(now.state, 'playing');
        const here = now.looking;
        const row = now.rows[here];
        if (here !== null && now.hogs.some(hog => hog.path === here && !hog.flee) && !row.walking && row.sight === 2 && row.fresh) {
          await hoot();
          if (!pictured && now.rows.filter(each => each.walking).length > 1) { pictured = true; await shot(`night-${night + 1}`); }
        } else if (here !== null) {
          const needs = now.hogs.map(({ path: index }) => {
            const each = now.rows[index];
            const near = now.eyes.some(gap => gap === index || gap === index + 1);
            return [index, (each.walking ? (each.age / 7) * 2 + (near ? 1.2 : 0) : each.age > 1.5 ? 1.3 : 0) - (index === here ? 0.6 : 0)];
          }).sort((a, b) => b[1] - a[1]);
          if (needs.length && needs[0][1] > 0.5 && needs[0][0] !== here) await look(here, needs[0][0]);
        }
        await page.waitForTimeout(200);
      }
      const sheet = await page.locator('#sheet').innerText();
      assert.match(sheet, /You hooted \d+ times?/);
      if (/Everybody is home/.test(sheet)) break;
      console.log(`  ${name}: night ${night + 1} lost: ${sheet.split('\n')[0]}`);
      await page.press1(button(page, 'Try again'));
      await page.waitForFunction(() => window.__owl.state() === 'playing');
    }
    if (night === 0) await shot('won');
    if (night + 1 < nights) {
      await page.press1(button(page, 'Next night'));
      await page.waitForFunction(number => window.__owl.number() === number && window.__owl.state() === 'playing', night + 1);
    }
    console.log(`  ${name}: night ${night + 1} won on try ${tries}`);
  }
  // The finished nights are remembered, and the next one is open.
  await page.reload();
  await page.locator('.nights').waitFor();
  assert.equal(await page.locator('.nights button:not([disabled])').count(), Math.min(5, nights + 1));
  await page.done();
}

// --- What can go wrong, and the old addresses -----------------------------------

async function edges(browser, name, device) {
  // A save that cannot be read starts over and keeps what was finished.
  const page = await fresh(browser, device);
  await page.goto(at('about.html'));
  await page.evaluate(() => {
    localStorage.setItem('caveat:hearsay-gorge:v1', JSON.stringify({ done: { 0: 2 }, at: { number: 1, now: 'not a save', past: [] } }));
    localStorage.setItem('caveat:doubtful-stew:v1', '{');
    localStorage.setItem('caveat.trail-rescue.save.v1', 'an old game');
  });
  await page.goto(at('hearsay-gorge.html'));
  await page.waitForFunction(() => window.__gorge);
  assert.deepEqual(await page.evaluate(() => [window.__gorge.level().number, window.__gorge.done()]), [1, { 0: 2 }]);
  await page.goto(at('doubtful-stew.html'));
  await page.waitForFunction(() => window.__stew);

  for (const old of ['trail-rescue', 'rescue', 'last-beacon', 'moon-garden-3d', 'mr-caveat', '3d', 'door', 'graphics']) {
    await page.goto(at(`${old}.html`));
    await page.getByRole('heading', { name: /has been replaced/ }).waitFor();
    assert.equal(await page.locator('.shelf a').count(), 3);
    await fits(page, old);
  }
  assert.equal(await page.evaluate(() => localStorage.getItem('caveat.trail-rescue.save.v1')), 'an old game', 'old saves are left alone');
  await page.press1(page.getByRole('link', { name: 'All the games' }));
  await page.getByRole('heading', { name: 'Night Wood' }).waitFor();
  await page.screenshot({ path: path.join(results, `night-wood-front-${name}.png`) });
  await page.done();

  // The narrowest phones, and a phone whose font runs wide.
  for (const [game, start] of [['hearsay-gorge', 'Play'], ['doubtful-stew', 'Cook'], ['owl-on-watch', 'Start the night']]) {
    const narrow = await fresh(browser, { ...device, viewport: { width: 320, height: 568 } });
    await narrow.goto(at(`${game}.html`));
    await narrow.press1(button(narrow, start));
    await fits(narrow, `${game} at 320px`);
    await narrow.addStyleTag({ content: ':root { font-family: Verdana, "DejaVu Sans", sans-serif !important; }' });
    await fits(narrow, `${game} at 320px in a wide font`);
    await narrow.done();
  }

  // If the runtime does not arrive, each game says so.
  for (const game of ['hearsay-gorge', 'doubtful-stew', 'owl-on-watch']) {
    const broken = await fresh(browser, device);
    await broken.route('**/caveat_runtime_bg.wasm', route => route.abort());
    await broken.goto(at(`${game}.html`));
    await broken.locator('#stopped').waitFor({ state: 'visible' });
    await broken.context().close();
  }
}

await mkdir(results, { recursive: true });
await startServer();
try {
  for (const kind of (process.env.BROWSERS || 'chromium').split(',')) {
    const browser = await playwright[kind].launch(process.env.BROWSER_PATH ? { executablePath: process.env.BROWSER_PATH } : {});
    try {
      const { defaultBrowserType, ...phone } = playwright.devices['iPhone 13'];
      const desk = { viewport: { width: 1200, height: 760 } };
      const calm = { reducedMotion: 'reduce' };
      // Every part runs to its own end, so one failure does not hide another.
      const failures = [];
      const run = async (game, work) => {
        if (!parts.includes(game)) return;
        try { await work(); } catch (error) { failures.push(error); console.error(`${kind} ${game}: ${error.stack}`); }
      };
      await Promise.all([
        run('gorge', () => gorge(browser, `${kind}-desktop`, desk)),
        run('gorge', () => gorge(browser, `${kind}-phone`, phone, calm)),
        run('gorge', () => splash(browser, `${kind}-desktop`, desk)),
        run('stew', () => stew(browser, `${kind}-desktop`, desk)),
        run('stew', () => stew(browser, `${kind}-phone`, phone, calm)),
        run('edges', () => edges(browser, `${kind}-phone`, phone)),
        run('edges', () => edges(browser, `${kind}-desktop`, desk)),
      ]);
      // The owl game runs in real time, so the others are finished first.
      await Promise.all([
        run('owl', () => owl(browser, `${kind}-desktop`, desk, watches)),
        run('owl', () => owl(browser, `${kind}-phone`, phone, watches)),
      ]);
      assert.equal(failures.length, 0, `${kind}: ${failures.length} parts failed`);
      console.log(`${kind}: Night Wood pages passed on desktop and phone (${parts.join(', ')}).`);
    } finally { await browser.close(); }
  }
} finally { server?.kill(); }
