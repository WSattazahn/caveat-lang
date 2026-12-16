// Exercise the same import and replay on the Pages assets and portable file.
// No external traffic. Serve the actual dist bytes and intercept GitHub reads.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const dist = new URL('../dist/', import.meta.url);
const site = 'https://pilot.invalid/';
const api = 'https://api.github.com/repos/acme/demo';
const sample = [1, 2].map(n => ({
  number: n, title: '<img src=x onerror=alert(1)> Question ' + n,
  head: { sha: String(n).repeat(40) }, base: { ref: 'main' },
  merged_at: '2026-11-05T20:00:00Z',
}));
const format = JSON.stringify([123, 'Format']);
const replies = new Map();
for (const pr of sample) {
  replies.set(api + '/pulls/' + pr.number, pr);
  const check = {
    app: { name: 'CI', id: 123 }, name: 'Format', head_sha: pr.head.sha,
    id: pr.number, status: 'completed', conclusion: 'success', completed_at: '2026-11-05T19:00:00Z',
  };
  replies.set(api + '/commits/' + pr.head.sha + '/check-runs?filter=all&per_page=100&page=1', {
    total_count: 2, check_runs: [check, { ...check, id: 100 + pr.number, name: 'Lint', conclusion: 'failure' }],
  });
}
const assets = new Set(['pr-pilot.html', 'pr-pilot.css', 'pr-pilot.mjs', 'pr-pilot-model.mjs',
  'pr-pilot-github.mjs', 'caveat-session.js', 'pr-impact-data.js',
  'pkg-reactive/caveat_runtime.js', 'pkg-reactive/caveat_runtime_bg.wasm']);
const mime = { html: 'text/html', css: 'text/css', js: 'text/javascript', mjs: 'text/javascript', wasm: 'application/wasm' };

async function exercise(browser, url) {
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  const calls = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('dialog', dialog => { errors.push('unexpected dialog'); return dialog.dismiss(); });
  await page.route(/^https?:/, async route => {
    const req = route.request();
    const target = req.url();
    const path = target.slice(site.length);
    if (url.startsWith(site) && target.startsWith(site) && assets.has(path)) {
      return route.fulfill({ path: new URL(path, dist), contentType: mime[path.split('.').at(-1)] });
    }
    calls.push(target);
    if (req.method() !== 'GET' || req.headers().authorization || req.headers().referer || !replies.has(target)) {
      errors.push(target);
      return route.abort();
    }
    return route.fulfill({ json: replies.get(target), headers: { 'Access-Control-Allow-Origin': '*' } });
  });
  await page.goto(url);
  const at = selector => page.locator(selector);
  const text = selector => at(selector).textContent();
  const badges = () => at('li .badge').allTextContents();
  await at('#dispute-run:enabled').waitFor();
  const decisions = () => at('#example-runs .decision').allTextContents();
  assert.equal(await at('#work').isVisible(), false);
  assert.deepEqual(await decisions(), ['Supported', 'Supported']);
  assert.equal(await at('.source-link').getAttribute('href'),
    'https://github.com/WSattazahn/caveat-lang/blob/main/web/pr-pilot.mjs');
  assert.deepEqual(await at('#example-runs a').evaluateAll(links => links.map(a => a.href)), [
    'https://github.com/cline/cline/actions/runs/42035120986/job/127459956215',
    'https://github.com/cline/cline/actions/runs/42637133985/job/129228259974',
  ]);
  for (const width of [1280, 768, 360, 320]) {
    await page.setViewportSize({ width, height: 800 });
    const box = async selector => (await at(selector).boundingBox());
    const action = await box('#dispute-run');
    assert.ok(action.y + action.height < (await box('#repo')).y);
    assert.ok(await at('.source-link').isVisible());
    await at('#dispute-run').click();
    assert.deepEqual(await decisions(), ['Review', 'Supported']);
    assert.equal(await text('#case-result'), 'Review #15520 only');
    assert.deepEqual(await at('#example-runs .pass').allTextContents(), ['Passed', 'Passed']);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await at('#dispute-run').click();
    assert.deepEqual(await decisions(), ['Supported', 'Supported']);
  }
  await at('.privacy summary').click();
  assert.match(await at('.privacy').innerText(), /api\.github\.com/);
  await at('.privacy summary').click();
  await at('#repo').fill('acme/demo');
  await at('#numbers').fill('1, 1');
  await at('#load').click();
  assert.match(await text('#error'), /unique/);
  assert.equal(await at('#work').isVisible(), false);
  await at('#saved').click();
  assert.equal(await at('#numbers').inputValue(), '1, 1');
  await at('#work').waitFor();
  await page.setViewportSize({ width: 1280, height: 860 });
  assert.deepEqual(calls, []);
  assert.equal(await text('#headline'), '3 of 5 with a passing result');
  await at('#after').click();
  assert.equal(await text('#headline'), '3 PRs to review');
  assert.deepEqual(await badges(), ['Unresolved', 'Review', 'Review', 'No pass', 'Review']);
  await at('#all').uncheck();
  assert.equal(await text('#headline'), '0 PRs to review');
  await at('#repo').fill('acme/demo');
  await at('#numbers').fill('1, 1');
  await at('#load').click();
  assert.match(await text('#error'), /unique/);
  assert.deepEqual(calls, []);
  await at('#numbers').fill('#1, 2');
  await at('#load').click();
  await at('#mode').filter({ hasText: 'GitHub import' }).waitFor();
  assert.equal(calls.length, 4);
  assert.equal(await at('#rows img').count(), 0);
  assert.match(await text('#rows'), /<img src=x/);
  await at('#check').selectOption(format);
  await at('li[data-pr="2"] input').uncheck();
  await at('#after').click();
  assert.deepEqual(await badges(), ['Review', 'Still supported']);
  await at('#dispute-run').click();
  assert.deepEqual(await decisions(), ['Review', 'Supported']);
  assert.deepEqual(await badges(), ['Review', 'Still supported']);
  assert.equal(await at('#numbers').inputValue(), '#1, 2');
  assert.equal(await at('#check').inputValue(), format);
  assert.equal(calls.length, 4);
  await at('li summary').first().click();
  assert.match(await text('li:first-child'), /committed → reopened.*passed@1/);
  assert.doesNotMatch(await at('#feedback').inputValue(), /acme|demo|Format|Question|#1|#2/);
  await page.setViewportSize({ width: 360, height: 800 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await at('#before').click();
  assert.deepEqual(await badges(), ['Still supported', 'Still supported']);
  await at('#check').selectOption(JSON.stringify([123, 'Lint']));
  assert.equal(await at('#after').isDisabled(), true);
  assert.deepEqual(await badges(), ['No pass', 'No pass']);
  await at('#reset').click();
  assert.equal(await text('#mode'), 'Saved demo');
  assert.deepEqual(await decisions(), ['Review', 'Supported']);
  assert.equal(await at('#repo').inputValue(), '');
  assert.equal(calls.length, 4);
  assert.deepEqual(errors, []);
  await page.close();
  console.log('Passed merge pilot UI on desktop and mobile – ' + url);
}

const channel = process.env.PLAYWRIGHT_CHANNEL;
const browser = await chromium.launch(channel ? { channel } : {});
try {
  await exercise(browser, site + 'pr-pilot.html');
  await exercise(browser, new URL('Caveat-PR-Pilot.html', dist).href);
} finally {
  await browser.close();
}
