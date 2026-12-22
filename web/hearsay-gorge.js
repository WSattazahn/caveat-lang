// Hearsay Gorge's page. Every word, proof, fallen plank and reason shown here
// is read back from the Caveat program; this file draws them and moves the mole.
import { $, escape, openDialog, openGame, pause, play, recall, remember, soundButton, stopGame } from './night-wood.js';
import { BIRDS, birdHead, mole, pebble, plank } from './night-wood-art.js';
import { stoneId, stonesOf, touchesFar, touchesNear, neighbours, wayAcross, withinReach } from './hearsay-gorge-rules.js';
import { LEVELS } from './hearsay-gorge-levels.js';

const KEY = 'caveat:hearsay-gorge:v1';
const SAVE = { compact: true, positional: true };
let game, session, view, level, number;
let past = [];
let clean = true;
let tool = 'lay';
let listening = null;
let busy = false;
let done = {};

const list = names => names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
const the = bird => `the ${BIRDS[bird].name.toLowerCase()}`;
const cap = text => text.charAt(0).toUpperCase() + text.slice(1);
const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const shown = index => view.bindings[stoneId(index)];
const planked = () => new Set(stonesOf(level).filter(index => shown(index).plank === 1));
const isCaught = bird => view.bindings[bird].caught === 1;
const birds = () => Object.keys(level.said);
const place = index => `Row ${Math.floor(index / level.columns) + 1}, stone ${index % level.columns + 1}`;
const say = html => { $('say').innerHTML = html; };

/** Who a plank was laid on the word of, from the record of when it was laid. */
function vouchers(index) {
  const current = view.decision_series[`${stoneId(index)}_plank`]?.current;
  if (!current) return { birds: [], proved: false };
  const names = view.commitment_grounds[current].evidence.map(name => name.split('@')[0]);
  return {
    proved: names.includes('throws'),
    birds: birds().filter(bird => names.includes(`${stoneId(index)}_${bird}`)),
  };
}

/** Sends one event. Returns true when it was accepted; otherwise says why not. */
function send(event, payload = {}) {
  const outcome = session.dispatchView(event, payload);
  if (outcome.outcome === 'rejected') { say(escape(outcome.message)); play('bad'); return false; }
  view = outcome.view;
  return true;
}
function must(event, payload) {
  const outcome = session.dispatchView(event, payload);
  if (outcome.outcome !== 'accepted') throw new Error(`${event}: ${outcome.message}`);
  view = outcome.view;
}
function guarded(work) {
  return async (...given) => {
    if (busy) return;
    try { await work(...given); } catch (error) { busy = true; stopGame(error); }
  };
}

function keep() {
  remember(KEY, { done, at: { number, now: session.save(SAVE), past: past.slice(-60), clean } });
}

function setOut(which, from) {
  session?.close();
  session = undefined;
  number = which;
  level = LEVELS[which];
  listening = null;
  if (from) {
    session = game.runtime.restore(game.source, from.now);
    past = from.past; clean = from.clean;
    view = session.view();
  } else {
    session = game.runtime.open(game.source);
    past = []; clean = true;
    must('set_out', { supply: level.pebbles, timber: level.planks });
    for (const index of level.good) must('ground', { stone: stoneId(index), truth: 'good' });
    for (const [bird, words] of Object.entries(level.said)) {
      for (const [index, word] of words) must('tell', { bird, stone: stoneId(index), word: word ? 'good' : 'rotten' });
    }
  }
  $('mole').style.transition = 'none';
  build();
  render();
  void $('mole').offsetWidth;
  $('mole').style.transition = '';
}

const wobble = (index, n) => ((Math.sin((index + 1) * 12.9898 * (n + 1) + number * 4.7) * 43758.5453) % 1) * 5;
function rock(index) {
  const at = [[8, 40], [22, 14], [52, 6], [80, 14], [94, 42], [84, 68], [50, 78], [16, 68]]
    .map(([x, y], n) => [x + wobble(index, n), y + wobble(index, n + 9)]);
  const round = points => points.map((point, n) => {
    const next = points[(n + 1) % points.length];
    const middle = [(point[0] + next[0]) / 2, (point[1] + next[1]) / 2];
    return `${n ? '' : `M${(points.at(-1)[0] + point[0]) / 2} ${(points.at(-1)[1] + point[1]) / 2}`}Q${point.join(' ')} ${middle.join(' ')}`;
  }).join('');
  return `<svg class="rock" viewBox="0 0 100 100" aria-hidden="true"><path class="side" d="${round(at.map(([x, y]) => [x, y + 13]))}Z"/><path class="top" d="${round(at)}Z"/><path class="mark" d=""/></svg>`;
}

function build() {
  const gorge = $('gorge');
  gorge.style.setProperty('--columns', level.columns);
  const cells = [];
  for (let row = level.rows - 1; row >= 0; row -= 1) {
    for (let column = 0; column < level.columns; column += 1) {
      const index = row * level.columns + column;
      if (level.gaps.includes(index)) { cells.push('<span></span>'); continue; }
      const words = birds().map(bird => [bird, level.said[bird].find(([at]) => at === index)]).filter(([, word]) => word)
        .map(([bird, [, word]]) => `<span class="word ${word ? 'yes' : 'no'}" data-bird="${bird}">${birdHead(bird)}<i></i></span>`).join('');
      cells.push(`<button class="stone" type="button" data-stone="${index}">${rock(index)}<span class="words">${words}</span></button>`);
    }
  }
  $('stones').innerHTML = `${cells.join('')}<svg class="decks" id="decks" viewBox="0 0 ${level.columns * 100} ${level.rows * 100}" aria-hidden="true"></svg>`;
  $('birds').innerHTML = birds().map(bird => `<button class="bird" type="button" data-bird="${bird}" aria-pressed="false">${birdHead(bird)}<div><b>${BIRDS[bird].name}</b><span></span></div></button>`).join('');
  $('title').textContent = `Hearsay Gorge ${number + 1}: ${level.name}`;
  const liars = level.tellers === 1 ? 'One of these birds makes things up.' : `${level.tellers} of these ${birds().length} birds make things up.`;
  $('brief').innerHTML = `Build a bridge the mole can trust. <strong>${liars}</strong>`;
  fit();
}

function fit() {
  if (!level) return;
  const wide = innerWidth > 760;
  const across = (Math.min(innerWidth, 1040) - (wide ? 400 : 24) - 44) / level.columns;
  const down = (innerHeight - (wide ? 190 : 366)) / level.rows;
  $('gorge').style.setProperty('--cell', `${Math.floor(Math.max(56, Math.min(112, across, down)))}px`);
  if (view && view.bindings.hud.stage === 0) standMole();
}

const centre = index => [(index % level.columns) * 100 + 50, (level.rows - 1 - Math.floor(index / level.columns)) * 100 + 38];
const board = (x, y, width, height, extra = '') => `<g class="deck ${extra}"><rect x="${x}" y="${y}" width="${width}" height="${height}" rx="4"/><path d="${height > width
  ? `M${x + 5} ${y + height / 3}h${width - 10}M${x + 5} ${y + 2 * height / 3}h${width - 10}`
  : `M${x + 6} ${y + height / 2}h${width - 12}`}"/></g>`;

function drawDecks(fallen = []) {
  const planks = planked();
  const parts = [];
  for (const index of planks) {
    const [x, y] = centre(index);
    for (const next of neighbours(index, level)) {
      if (next < index || !planks.has(next)) continue;
      const [nx, ny] = centre(next);
      parts.push(ny === y ? board(x + 24, y - 9, nx - x - 48, 18) : board(x - 10, ny + 14, 20, y - ny - 28));
    }
    if (touchesNear(index, level)) parts.push(board(x - 10, y + 14, 20, 66));
    if (touchesFar(index, level)) parts.push(board(x - 10, y - 58, 20, 46));
  }
  for (const index of planks) {
    const [x, y] = centre(index);
    parts.push(board(x - 31, y - 19, 62, 18), board(x - 31, y + 2, 62, 18));
  }
  for (const index of fallen) {
    const [x, y] = centre(index);
    parts.push(board(x - 31, y - 19, 62, 18, 'fall'), board(x - 31, y + 2, 62, 18, 'fall'));
  }
  $('decks').innerHTML = parts.join('');
}

function holding(index) {
  const { birds: who, proved } = vouchers(index);
  if (proved) return 'a stone you proved with a pebble';
  const still = who.filter(bird => !isCaught(bird));
  return `${list(still.map(bird => `${the(bird)}`))}${still.length === 1 ? '’s word alone' : ''}`;
}

function render(fallen = []) {
  const { hud } = view.bindings;
  const planks = planked();
  const { reach } = withinReach(planks, level);
  const playing = hud.stage === 0;
  for (const button of $('stones').querySelectorAll('.stone')) {
    const index = Number(button.dataset.stone);
    const stone = shown(index);
    const near = reach.has(index) || stone.plank === 1;
    button.className = `stone${near ? ' reach' : ''}${stone.proved === 2 ? ' proved-good' : ''}${stone.proved === 1 ? ' rotten' : ''}`;
    button.querySelector('.mark').setAttribute('class', stone.proved === 1 ? 'mark crack' : 'mark tick');
    button.querySelector('.mark').setAttribute('d', stone.proved === 1 ? 'M20 30l18 8-6 14 22 6M66 14l-8 16 20 10' : stone.proved === 2 && stone.plank !== 1 ? 'M36 36l10 11 19-24' : '');
    for (const word of button.querySelectorAll('.word')) {
      word.classList.toggle('caught', isCaught(word.dataset.bird));
      word.classList.toggle('spoke', word.dataset.bird === listening);
    }
    const told = birds().flatMap(bird => level.said[bird].filter(([at]) => at === index)
      .map(([, word]) => `${BIRDS[bird].name} says ${word ? 'good' : 'rotten'}${isCaught(bird) ? ', but was caught' : ''}`));
    button.setAttribute('aria-label', [place(index), stone.proved === 2 ? 'proved good' : stone.proved === 1 ? 'proved rotten' : null,
      stone.plank === 1 ? `plank resting on ${holding(index)}` : null, ...told, near ? null : 'out of reach'].filter(Boolean).join('. '));
  }
  $('stones').classList.toggle('listening', listening !== null);
  const caught = birds().filter(isCaught).length;
  for (const button of $('birds').querySelectorAll('.bird')) {
    const bird = button.dataset.bird;
    button.classList.toggle('caught', isCaught(bird));
    button.setAttribute('aria-pressed', String(bird === listening));
    button.querySelector('span').textContent = isCaught(bird) ? 'Caught out' : caught === level.tellers ? 'Tells the truth' : `Spoke of ${level.said[bird].length} stones`;
  }
  drawDecks(fallen);
  $('use-plank').innerHTML = `${plank()}Plank <span>${hud.planks}</span>`;
  $('use-pebble').innerHTML = `${pebble()}Pebble <span>${hud.pebbles}</span>`;
  if (tool === 'throw' && hud.pebbles === 0) tool = 'lay';
  $('use-plank').setAttribute('aria-pressed', String(tool === 'lay'));
  $('use-pebble').setAttribute('aria-pressed', String(tool === 'throw'));
  $('use-plank').disabled = !playing;
  $('use-pebble').disabled = !playing || hud.pebbles === 0;
  $('undo').disabled = past.length === 0;
  $('restart').disabled = past.length === 0;
  $('cross').disabled = !playing || !wayAcross(planks, index => shown(index).holds, level);
  if (playing) standMole();
}

function moveMole(x, y) { $('mole').style.left = `${x}px`; $('mole').style.top = `${y}px`; }
function standMole() {
  $('mole').className = '';
  const gorge = $('gorge');
  moveMole(gorge.clientWidth * 0.2, gorge.clientHeight - 8);
}
function stand(index) {
  const from = $('gorge').getBoundingClientRect();
  const at = $('stones').querySelector(`[data-stone="${index}"]`).getBoundingClientRect();
  return [at.left - from.left + at.width / 2, at.top - from.top + at.height * 0.44];
}

const press = guarded(async index => {
  if (view.bindings.hud.stage !== 0) return;
  const id = stoneId(index);
  const stone = shown(index);
  // A plank can be picked up from anywhere, so none is ever stranded.
  const picksUp = tool === 'lay' && stone.plank === 1;
  if (!picksUp && !withinReach(planked(), level).reach.has(index)) {
    say('Out of reach. You can work on stones beside the near bank, or beside a plank that is joined to it.');
    play('bad');
    return;
  }
  const before = session.save(SAVE);
  if (tool === 'throw') {
    const birdsBefore = birds().filter(isCaught);
    const planksBefore = planked();
    if (!send('throw', { stone: id })) return;
    past.push({ save: before, threw: true });
    const nowCaught = birds().filter(bird => isCaught(bird) && !birdsBefore.includes(bird));
    const fell = [...planksBefore].filter(at => shown(at).plank !== 1);
    const good = shown(index).proved === 2;
    play('throw');
    setTimeout(() => play(fell.length ? 'fall' : good ? 'good' : 'bad'), 260);
    const parts = [`<b>${good ? 'A good stone.' : 'A rotten stone.'}</b>`];
    if (nowCaught.length) {
      parts.push(`${cap(list(nowCaught.map(the)))} said it was ${good ? 'rotten' : 'good'}. Caught out! Nothing ${nowCaught.length === 1 ? 'that bird' : 'those birds'} said counts any more.`);
    }
    if (fell.length) parts.push(`${cap(count(fell.length, 'plank'))} fell, with nobody left to vouch for ${fell.length === 1 ? 'it' : 'them'}.`);
    if (birds().filter(isCaught).length === level.tellers && nowCaught.length) parts.push('You can believe every other bird.');
    say(parts.join(' '));
    render(fell);
  } else if (stone.plank === 1) {
    if (!send('lift', { stone: id })) return;
    past.push({ save: before });
    play('lift');
    say('You pick the plank back up.');
    render();
  } else {
    if (!send('lay', { stone: id })) return;
    past.push({ save: before });
    play('knock');
    say(`The plank rests on ${holding(index)}.`);
    render();
  }
  keep();
});

const cross = guarded(async () => {
  const way = wayAcross(planked(), index => shown(index).holds, level);
  if (!way) return;
  const least = Math.min(...way.map(index => shown(index).holds));
  const weak = way.filter(index => shown(index).holds === least);
  if (least === 9) return walk(way);
  openDialog($('sheet'), `<h2 id="sheet-title">Cross on this?</h2>
    <p>Your weakest ${weak.length === 1 ? 'plank rests' : 'planks rest'} on:</p>
    <ul>${weak.map(index => `<li>${place(index).toLowerCase()}: ${holding(index)}</li>`).join('')}</ul>
    <p>If ${least === 1 ? 'that bird is making it up' : 'they are making it up'}, the mole gets wet.</p>
    <div class="actions"><button class="btn main" type="button" id="go">Cross</button><button class="btn" type="button" data-close>Not yet</button></div>`);
  $('go').addEventListener('click', () => { $('sheet').close(); guarded(walk)(way); });
});

async function walk(way) {
  busy = true;
  const before = session.save(SAVE);
  for (const index of way) must('route', { stone: stoneId(index) });
  must('cross', {});
  past.push({ save: before, crossed: true });
  render();
  say('The mole sets out…');
  for (const index of way) {
    moveMole(...stand(index));
    await pause(360);
    must('step', { stone: stoneId(index) });
    if (view.bindings.hud.stage === 3) { await splash(index); return; }
    play('step');
  }
  must('arrive', {});
  moveMole($('gorge').clientWidth * 0.66, 30);
  await pause(420);
  const first = clean && !done[number];
  done[number] = Math.max(done[number] ?? 0, clean ? 2 : 1);
  play('win');
  say('<b>Across!</b>');
  busy = false;
  render();
  keep();
  const last = number === LEVELS.length - 1;
  openDialog($('sheet'), `<h2 id="sheet-title">Across!</h2>
    <p>${stoodOn()}</p>
    <p>${clean ? `A clean crossing: nothing taken back${first ? ', first time' : ''}.` : 'Cross without undoing a pebble or a crossing to make it a clean one.'}</p>
    ${last ? '<p>That was the last gorge. The mole is home, and so are you.</p>' : ''}
    <div class="actions">${last ? '' : '<button class="btn main" type="button" id="next">Next gorge</button>'}<button class="btn" type="button" id="all">All crossings</button></div>`);
  $('next')?.addEventListener('click', () => { $('sheet').close(); start(number + 1); });
  $('all').addEventListener('click', showLevels);
}

/** What the bridge came down to, from the grounds the crossing was made on. */
function stoodOn() {
  const names = view.commitment_grounds['crossing@1'].evidence.map(name => name.split('@')[0]);
  const who = birds().filter(bird => names.some(name => name.endsWith(`_${bird}`)));
  if (who.length === 0) return 'Every stone you stood on, you had proved yourself.';
  return `It came down to ${list(who.map(bird => `${the(bird)}’s word`))}, and ${who.length === 1 ? 'that bird was' : 'they were'} right.`;
}

async function splash(index) {
  const [x, y] = stand(index);
  $('mole').classList.add('in');
  $('ripple').style.left = `${x}px`; $('ripple').style.top = `${y}px`;
  $('ripple').classList.remove('go'); void $('ripple').offsetWidth; $('ripple').classList.add('go');
  play('splash');
  await pause(700);
  busy = false;
  clean = false;
  render();
  keep();
  const who = holding(index);
  say(`<b>Splash!</b> That stone was rotten.`);
  openDialog($('sheet'), `<h2 id="sheet-title">Splash!</h2>
    <p>${place(index)} was rotten. The plank on it rested on ${who}.</p>
    <p>The mole is wet, cross and otherwise fine.</p>
    <div class="actions"><button class="btn main" type="button" id="back">Take the crossing back</button><button class="btn" type="button" id="again">Start this gorge over</button></div>`);
  $('back').addEventListener('click', () => { $('sheet').close(); undo(); });
  $('again').addEventListener('click', () => { $('sheet').close(); start(number); });
}

const undo = guarded(async () => {
  const last = past.pop();
  if (!last) return;
  if (last.threw || last.crossed) clean = false;
  const earlier = game.runtime.restore(game.source, last.save);
  session.close();
  session = earlier;
  view = session.view();
  play('lift');
  render();
  say(last.threw ? 'The pebble is back in your hand, though you saw where it landed.' : last.crossed ? 'The mole is back on the near bank.' : 'Taken back.');
  keep();
});

const start = guarded(async which => {
  setOut(which);
  say(which === 0 && !done[0]
    ? 'Press a stone beside the near bank to lay a plank on it. A plank needs a bird who says the stone is good, or a pebble that proved it.'
    : `${cap(count(level.pebbles, 'pebble'))}, ${count(level.planks, 'plank')}. It can always be done without guessing.`);
  keep();
  scrollTo({ top: 0 });
});

function showLevels() {
  openDialog($('sheet'), `<h2 id="sheet-title">Crossings</h2><p>Green ones are done. A star marks a clean crossing, with nothing taken back.</p>
    <div class="levels">${LEVELS.map((one, index) => `<button type="button" data-level="${index}" class="${done[index] ? 'done' : ''}${index === number ? ' now' : ''}">${index + 1}${done[index] === 2 ? ' ★' : ''}<small>${escape(one.name)}</small></button>`).join('')}</div>
    <div class="actions"><button class="btn" type="button" data-close>Close</button></div>`);
  for (const button of document.querySelectorAll('[data-level]')) {
    button.addEventListener('click', () => { $('sheet').close(); start(Number(button.dataset.level)); });
  }
}
function showHelp() {
  openDialog($('sheet'), `<h2 id="sheet-title">How to play</h2>
    <ul>
      <li>Join the two banks with planks, then cross. A rotten stone drops the mole in the water.</li>
      <li>The birds say which stones are good (green tick) and which are rotten (red cross). Some birds make things up, and each of those is wrong at least once.</li>
      <li>You can lay a plank where a bird says the stone is good. Press it again to pick it up.</li>
      <li>Throw a pebble to find out what a stone really is. A bird that was wrong about it is caught. Nothing it said counts, and planks resting only on its word fall and are lost.</li>
    </ul>
    <p>It can always be done without guessing.</p>
    <div class="actions"><button class="btn main" type="button" data-close>Play</button></div>`);
}

$('mole').innerHTML = mole();
$('den').innerHTML = '<svg viewBox="0 0 60 44" aria-hidden="true"><path d="M2 44Q6 8 30 6t28 38z" fill="#6b4a33"/><path d="M18 44q0-24 12-24t12 24z" fill="#2a1c17"/><path d="M34 26h5v8h-5z" fill="#f4bd52"/></svg>';
soundButton($('sound'));
$('help').addEventListener('click', showHelp);
$('levels').addEventListener('click', () => { if (!busy && game) showLevels(); });
$('undo').addEventListener('click', undo);
$('restart').addEventListener('click', () => start(number));
$('cross').addEventListener('click', cross);
for (const [id, which] of [['use-plank', 'lay'], ['use-pebble', 'throw']]) {
  $(id).addEventListener('click', () => {
    tool = which;
    render();
    say(which === 'lay' ? 'Press a stone to lay a plank, or a plank to pick it up.' : 'Press a stone to throw a pebble at it and find out what it really is.');
  });
}
$('birds').addEventListener('click', event => {
  const bird = event.target.closest('.bird')?.dataset.bird;
  if (!bird || busy) return;
  listening = listening === bird ? null : bird;
  if (listening) {
    const good = level.said[bird].filter(([, word]) => word).length;
    const rests = [...planked()].filter(index => holding(index) === `${the(bird)}’s word alone`).length;
    say(isCaught(bird) ? `${cap(the(bird))} was caught making things up. Nothing it said counts, either way.`
      : `${cap(the(bird))} called ${good} good and ${level.said[bird].length - good} rotten. ${rests ? `${cap(count(rests, 'plank'))} ${rests === 1 ? 'rests' : 'rest'} on its word alone.` : 'No plank rests on its word alone.'}`);
  }
  render();
});
$('stones').addEventListener('click', event => {
  const stone = event.target.closest('.stone');
  if (stone) press(Number(stone.dataset.stone));
});
$('stones').addEventListener('keydown', event => {
  const by = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: level?.columns, ArrowDown: -(level?.columns ?? 0) }[event.key];
  const from = event.target.closest('.stone');
  if (!by || !from) return;
  event.preventDefault();
  $('stones').querySelector(`[data-stone="${Number(from.dataset.stone) + by}"]`)?.focus();
});
addEventListener('resize', fit);

try {
  game = await openGame('./hearsay_gorge.cav');
  const kept = recall(KEY);
  done = kept?.done ?? {};
  let carried = false;
  if (kept?.at && LEVELS[kept.at.number]) {
    // A save belongs to the exact program that wrote it. If the game has
    // changed since, the gorge starts over and the finished ones stay done.
    try { setOut(kept.at.number, kept.at); carried = true; } catch { carried = false; }
  }
  if (carried) {
    say('Here is where you left it.');
  } else {
    await start(kept?.at && LEVELS[kept.at.number] ? kept.at.number : 0);
    if (!kept) showHelp();
  }
  window.__gorge = Object.freeze({ view: () => view, level: () => ({ number, ...level }), busy: () => busy, clean: () => clean, done: () => ({ ...done }) });
} catch (error) { stopGame(error); }
addEventListener('pagehide', event => { if (!event.persisted) session?.close(); });
