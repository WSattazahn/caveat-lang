// The standalone file must work off the network. Test the repository page
// by default, or pass the path produced by scripts/pack-pr-impact.mjs.
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const url = process.argv[2] ? pathToFileURL(process.argv[2]) : new URL('../web/pr-impact.html', import.meta.url);
const channel = process.env.PLAYWRIGHT_CHANNEL;
const browser = await chromium.launch(channel ? { channel } : {});
try {
  const page = await browser.newPage({ viewport: { width: 1366, height: 900 }, offline: true });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  page.on('request', req => { if (/^https?:/.test(req.url())) errors.push(req.url()); });
  await page.goto(url.href);
  const at = selector => page.locator(selector);
  const text = selector => at(selector).textContent();
  const prs = () => at('.pr-id b').allTextContents();
  const intact = () => page.evaluate(() => JSON.stringify(globalThis.PR_IMPACT_DATA));
  const before = await intact();
  assert.equal(await at('#source option').count(), 38);
  assert.equal(await text('#headline'), '3 of 5 merges need review');
  assert.deepEqual(await at('.node.used').allTextContents(), ['#558', '#559', '#561']);
  assert.deepEqual(await at('.pr-row .check-result').allTextContents(), ['No record', 'Passed', 'Passed', 'Cancelled', 'Passed']);
  await at('#original').click();
  assert.equal(await text('#headline'), '3 of 5 merges relied on it');
  await at('#simulated').click();
  await at('#yes').click();
  assert.deepEqual(await prs(), ['#558', '#559', '#561']);
  await at('#no').click();
  assert.deepEqual(await prs(), ['#557', '#560']);
  await at('.pr-row').last().click();
  assert.match(await text('#body'), /GitHub cancelled/);
  assert.match(await text('#body'), /Chapter 11 · main@8 · Reading 6/);
  assert.equal(await at('#body .chosen').count(), 0);
  await page.keyboard.press('Escape');
  await at('.node').nth(1).click();
  assert.match(await text('#body'), /Reading 5/);
  await at('summary').click();
  assert.match(await text('.fact.chosen'), /macos-latest@5/);
  await at('#close').click();
  await at('#all').click();
  assert.equal(await text('#headline'), '213 of 311 merges need review');
  assert.equal(await at('.matrix i').count(), 311);
  await at('#next').click();
  assert.equal(await text('#page-count'), '13–24 of 311');
  await at('#back').click();
  await at('#query').fill('#584');
  assert.deepEqual(await prs(), ['#584']);
  await at('#query').fill('thisTitleDoesNotExist');
  assert.equal(await at('.pr-row').count(), 0);
  for (const label of await at('#source option').allTextContents()) {
    await at('#source').selectOption({ label });
    assert.equal(await at('.matrix i').count(), 311);
    assert.equal(await text('#total'), '311');
  }
  await at('#source').selectOption({ label: 'packed kit dependency security' });
  await at('#from').fill('308');
  await at('#to').fill('310');
  assert.deepEqual(await at('.node.used').allTextContents(), ['#308', '#310']);
  await at('#from').fill('582');
  assert.equal(await at('.pr-row').count(), 0);
  assert.equal(await at('#from').getAttribute('aria-invalid'), 'true');
  await at('#to').fill('582');
  assert.equal(await text('#headline'), 'No recorded merges');
  await at('#from').fill('581');
  assert.match(await text('#headline'), /^#581 /);
  await at('#from').fill('');
  assert.equal(await at('.node').count(), 0);
  await at('#reset').click();
  for (const width of [1024, 781, 768, 576, 430, 390, 360, 320]) {
    await page.setViewportSize({ width, height: 800 });
    const layout = await page.evaluate(() => ({
      fits: document.documentElement.scrollWidth <= window.innerWidth,
      separated: [...document.querySelectorAll('.pr-id')].every(node =>
        node.firstChild.getBoundingClientRect().right <= node.lastChild.getBoundingClientRect().left),
    }));
    assert.deepEqual(layout, { fits: true, separated: true }, 'width ' + width);
    await at('.node').first().click();
    assert.match(await text('#body'), /no result/);
    await at('#close').click();
  }
  await at('#help').click();
  assert.match(await text('#body'), /12 chapters/);
  await page.keyboard.press('Escape');
  assert.equal(await intact(), before);
  assert.deepEqual(errors, []);
  console.log('Passed offline browser checks for ' + url.pathname);
} finally {
  await browser.close();
}
