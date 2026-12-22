// Doubtful Stew's page. What the pot carries, what each supper was served on and
// how it turned out are read back from the Caveat program; this file draws them.
import { $, escape, openDialog, openGame, pause, play, recall, remember, soundButton, stopGame } from './night-wood.js';
import { badger, candle, food, heart } from './night-wood-art.js';
import { makeNight, NIGHTS, POT, WORRIES } from './doubtful-stew-rules.js';

const KEY = 'caveat:doubtful-stew:v1';
const SAVE = { compact: true, positional: true };
let game, session, view, night, week, number;
let past = [];
let best = null;
let busy = false;

const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const say = html => { $('say').innerHTML = html; };
const hud = () => view.bindings.hud;
const worry = id => night.worries.find(each => each.id === id);
const chip = (id, text = worry(id).tag) => `<span class="chip" data-worry="${id}">${escape(text)}</span>`;
const nightly = n => `night${n}`;
const over = () => hud().stage === 2 && (hud().hearts === 0 || number === NIGHTS);

function must(event, payload) {
  const outcome = session.dispatchView(event, payload);
  if (outcome.outcome !== 'accepted') throw new Error(`${event}: ${outcome.message}`);
  view = outcome.view;
}
/** Sends one of the player's moves. A refusal is shown in the program's own words. */
function send(event, payload) {
  const outcome = session.dispatchView(event, payload);
  if (outcome.outcome === 'rejected') { say(escape(outcome.message)); play('bad'); return false; }
  view = outcome.view;
  return true;
}
function guarded(work) {
  return async (...given) => {
    if (busy) return;
    try { await work(...given); } catch (error) { busy = true; stopGame(error); }
  };
}
function keep() {
  remember(KEY, { best, at: { week, number, now: session.save(SAVE), past } });
}

/** The supper of night `n` as the record has it: what it was served on and how it turned out. */
function supper(n) {
  const entries = view.decision_journal.filter(entry => entry.decision === `${nightly(n)}_supper`);
  const served = entries.find(entry => entry.change === 'committed');
  const turned = entries.find(entry => entry.change === 'resolved');
  if (!served) return null;
  const ids = names => names.map(name => name.replace('doubt_', '')).filter(id => WORRIES.includes(id));
  return { helpings: served.value, doubts: ids(served.caveats), eaten: turned?.outcome, right: ids(turned?.materialized ?? []) };
}

function dusk(n) {
  number = n;
  night = makeNight(week, n);
  past = [];
  must('dusk', {
    night: nightly(n), guests: night.guests, light: night.candles,
    ...Object.fromEntries(night.worries.map(each => [`bad_${each.id}`, each.truth])),
  });
  for (const find of night.finds) {
    must('forage', { find: find.id, food: find.food, ...Object.fromEntries(WORRIES.map(id => [`with_${id}`, Number(find.doubts.includes(id))])) });
  }
  build();
  render();
  say(n === 1 ? 'Press food to put it in the pot. You need a helping for every guest.' : `${count(night.guests, 'guest')} tonight. The pot holds ${POT} things.`);
  keep();
}

const begin = guarded(async chosen => {
  session?.close();
  session = undefined;
  week = chosen;
  session = game.runtime.open(game.source);
  view = session.view();
  dusk(1);
  scrollTo({ top: 0 });
});
const newWeek = () => 1 + Math.floor(Math.random() * 9999);

function build() {
  $('finds').innerHTML = night.finds.map(find => `<button class="find" type="button" data-find="${find.id}" aria-pressed="false"><span class="art">${food(find.name)}</span><span class="name">${escape(find.name)}</span><span class="worth"></span><span class="chips"></span></button>`).join('');
  $('worries').innerHTML = night.worries.map(each => `<div class="worry" data-worry="${each.id}"><p></p><button class="btn" type="button" data-look="${each.id}" aria-label="Look closer: ${escape(each.tag)}. Costs a candle.">Look closer ${candle(true)}</button></div>`).join('');
}

function render() {
  const { stage, guests, pot, in_pot: held, hearts, candles, fed } = hud();
  const cooking = stage === 0;
  $('night').textContent = `Night ${number} of ${NIGHTS}`;
  $('hearts').innerHTML = Array.from({ length: 3 }, (_, i) => heart(i < hearts)).join('') + `<span class="visually-hidden">${count(hearts, 'heart')} left</span>`;
  $('candles').innerHTML = Array.from({ length: night.candles }, (_, i) => candle(i < candles)).join('') + `<span class="visually-hidden">${count(candles, 'candle')} left</span>`;
  $('total').textContent = `${fed} eaten`;
  for (const find of night.finds) {
    const button = $('finds').querySelector(`[data-find="${find.id}"]`);
    const now = view.bindings[find.id];
    button.setAttribute('aria-pressed', String(now.in_pot === 1));
    button.classList.toggle('gone', now.here === 0);
    button.disabled = !cooking || now.here === 0;
    button.querySelector('.worth').textContent = now.here ? count(find.food, 'helping') : 'thrown out';
    button.querySelector('.chips').innerHTML = now.here ? find.doubts.filter(id => view.bindings[id].known === 0).map(id => chip(id)).join('') : '';
  }
  for (const each of night.worries) {
    const row = $('worries').querySelector(`[data-worry="${each.id}"]`);
    const { known } = view.bindings[each.id];
    const on = night.finds.filter(find => find.doubts.includes(each.id)).length;
    row.classList.toggle('known', known !== 0);
    row.querySelector('p').innerHTML = known === 0
      ? `${chip(each.id)} on ${on === 1 ? 'one find' : `${on} finds`}. <span>Turns out bad 1 time in ${each.odds}.</span>`
      : `<b>${escape(known === 1 ? each.fine : each.bad)}</b> <span>${known === 1 ? 'Nothing to worry about.' : on === 1 ? 'Out it goes.' : 'Out they go.'}</span>`;
    const button = row.querySelector('button');
    button.hidden = known !== 0;
    button.disabled = !cooking || candles === 0;
  }
  const inside = night.finds.filter(find => view.bindings[find.id].in_pot === 1);
  const were = new Set([...$('inside').querySelectorAll('button')].map(button => button.dataset.find));
  $('inside').innerHTML = inside.map(find => `<button type="button" data-find="${find.id}" aria-label="Take ${escape(find.name)} out"${cooking ? '' : ' disabled'}${were.has(find.id) ? ' style="animation:none"' : ''}>${food(find.name)}</button>`).join('')
    + '<span></span>'.repeat(POT - held);
  $('bowls').innerHTML = Array.from({ length: Math.max(guests, Math.min(pot, 24)) }, (_, i) => `<i class="${i < pot ? (i < guests ? 'full' : 'more') : ''}"></i>`).join('');
  $('count').className = `count${pot >= guests ? ' enough' : ''}`;
  $('count').textContent = pot >= guests ? `${pot} helpings for ${guests} guests${pot > guests ? `, ${pot - guests} to spare` : ''}` : `${pot} helpings for ${guests} guests`;
  const carried = WORRIES.filter(id => view.bindings[id].in_pot);
  $('carries').innerHTML = held === 0 ? '<span>The pot is empty.</span>' : carried.length ? `<span>This pot carries:</span> ${carried.map(id => chip(id)).join(' ')}` : '<span>No doubts in this pot.</span>';
  $('broth').setAttribute('fill', held === 0 ? '#5a6a8a' : carried.length ? '#7c8a3c' : '#a8693a');
  $('undo').disabled = !cooking || past.length === 0;
  $('serve').disabled = !cooking || held === 0;
}

const toggle = guarded(async id => {
  const find = night.finds.find(each => each.id === id);
  const inside = view.bindings[id].in_pot === 1;
  const before = session.save(SAVE);
  if (!send(inside ? 'take' : 'put', { find: id })) return;
  past.push(before);
  play(inside ? 'lift' : 'plop');
  if (!inside) stir();
  render();
  const open = find.doubts.filter(each => view.bindings[each].known === 0);
  const name = escape(find.name);
  say(inside ? `${name}: back in the basket.` : !open.length ? `${name}: into the pot.`
    : `${name}: into the pot, and ${open.length === 1 ? 'a doubt goes' : 'two doubts go'} in with it.`);
  keep();
});
function stir() { $('badger').classList.remove('stir'); void $('badger').offsetWidth; $('badger').classList.add('stir'); }

const look = guarded(async id => {
  const out = night.finds.filter(find => find.doubts.includes(id));
  if (!send('inspect', { worry: id })) return;
  // What you know stays known, so a look can't be taken back.
  past = [];
  const right = view.bindings[id].known === 2;
  play(right ? 'bad' : 'good');
  render();
  say(right ? `<b>${escape(worry(id).bad)}</b> ${escape(out.map(find => find.name).join(' and '))} thrown out.`
    : `<b>${escape(worry(id).fine)}</b> The doubt is gone from everything it was on.`);
  keep();
});

const undo = guarded(async () => {
  const last = past.pop();
  if (!last) return;
  const earlier = game.runtime.restore(game.source, last);
  session.close();
  session = earlier;
  view = session.view();
  play('lift');
  render();
  say('Taken back.');
  keep();
});

const askToServe = guarded(async () => {
  const { pot, guests } = hud();
  const carried = WORRIES.filter(id => view.bindings[id].in_pot);
  if (carried.length === 0 && pot >= guests) return serve();
  openDialog($('sheet'), `<h2 id="sheet-title">Before you serve</h2>
    ${pot < guests ? `<p><b>${count(pot, 'helping')} for ${guests} guests.</b> Somebody goes to bed hungry, and that costs a heart.</p>` : ''}
    ${carried.length ? `<p>The badger taps the pot and owns up to what is in it:</p><ul class="worked">${carried.map(id => `<li>${chip(id)}<span>“${escape(worry(id).say)}”<br>Turns out bad 1 time in ${worry(id).odds}.</span></li>`).join('')}</ul><p>Each one that turns out bad costs a heart, and spoils the food it came with.</p>` : ''}
    <div class="actions"><button class="btn main" type="button" id="go">${carried.length ? 'Say so and serve' : 'Serve anyway'}</button><button class="btn" type="button" data-close>Keep cooking</button></div>`);
  $('go').addEventListener('click', () => { $('sheet').close(); guarded(serve)(); });
});

async function serve() {
  busy = true;
  must('serve', { night: nightly(number), ...Object.fromEntries(WORRIES.map(id => [`say_${id}`, Number(view.bindings[id].in_pot)])) });
  render();
  say('Everybody eats. The fire burns low…');
  play('plop');
  await pause(900);
  must('morning', { night: nightly(number) });
  past = [];
  if (over() && hud().hearts > 0 && hud().fed > (best?.fed ?? 0)) best = { fed: hud().fed, week };
  render();
  busy = false;
  keep();
  morning();
}

function morning() {
  const { hearts, guests } = hud();
  const { helpings, doubts, eaten, right } = supper(number);
  play(right.length || eaten < guests ? 'bad' : 'win');
  say(right.length || eaten < guests ? 'A hard night.' : 'A good supper.');
  const lines = doubts.map(id => `<li>${chip(id)}<span>${escape(right.includes(id) ? worry(id).bad : worry(id).fine)}${right.includes(id) ? ' <b>One heart.</b>' : ''}</span></li>`);
  openDialog($('sheet'), `<h2 id="sheet-title">${right.length || eaten < guests ? 'The morning after' : 'Everybody slept well'}</h2>
    <p>${eaten === helpings ? `${count(eaten, 'helping')} eaten by ${guests} guests.` : `${helpings - eaten} of the ${helpings} helpings were spoiled. ${eaten} eaten by ${guests} guests.`}
    ${eaten < guests ? '<b>Somebody went hungry. One heart.</b>' : ''}</p>
    ${lines.length ? `<ul class="worked">${lines.join('')}</ul>` : '<p>There was no doubt in the pot, so nothing to find out.</p>'}
    <p class="icons">${Array.from({ length: 3 }, (_, i) => heart(i < hearts)).join('')}<span class="visually-hidden">${count(hearts, 'heart')} left</span></p>
    <div class="actions"><button class="btn main" type="button" id="on">${over() ? 'How the week went' : 'Next night'}</button></div>`);
  $('on').addEventListener('click', () => { if (over()) return ending(); $('sheet').close(); guarded(async () => dusk(number + 1))(); });
}

function ending() {
  const { hearts, fed } = hud();
  const rows = Array.from({ length: number }, (_, index) => {
    const one = supper(index + 1);
    const names = makeNight(week, index + 1).worries;
    const doubts = one.doubts.map(id => `<span class="${one.right.includes(id) ? 'bad' : ''}">${escape(names.find(each => each.id === id).tag)}${one.right.includes(id) ? ' (it was)' : ''}</span>`);
    return `<tr><td>${index + 1}</td><td>${one.eaten} of ${one.helpings}</td><td>${doubts.join(', ') || 'no doubts'}</td></tr>`;
  });
  openDialog($('sheet'), `<h2 id="sheet-title">${hearts ? 'The camp is fed' : 'The camp has had enough'}</h2>
    <p>${hearts ? `Seven nights, ${count(hearts, 'heart')} left.` : `They are eating with the otters from now on. You lasted ${count(number, 'night')}.`}</p>
    <p class="big">${fed} helpings</p>
    <p>${hearts && best?.fed === fed && best.week === week ? 'Your best full week so far.' : best ? `Your best full week is ${best.fed}.` : 'Get through all seven nights to set a best.'}</p>
    <table class="suppers"><thead><tr><th>Night</th><th>Eaten</th><th>Served with</th></tr></thead><tbody>${rows.join('')}</tbody></table>
    <div class="actions"><button class="btn main" type="button" id="fresh">New week</button><button class="btn" type="button" id="same">Same week again</button></div>`);
  $('fresh').addEventListener('click', () => { $('sheet').close(); begin(newWeek()); });
  $('same').addEventListener('click', () => { $('sheet').close(); begin(week); });
}

function showHelp() {
  openDialog($('sheet'), `<h2 id="sheet-title">How to play</h2>
    <ul>
      <li>Cook for the camp for seven nights. The pot holds ${POT} things, and every guest needs a helping.</li>
      <li>The best food comes with doubts. A doubt goes into the pot with the food, and stays with the whole stew.</li>
      <li>Look closer at a doubt by burning a candle. If it was nothing, it is gone. If it was right, the food it was about is thrown out.</li>
      <li>You have to own up to every doubt left in the pot before you serve.</li>
      <li>In the morning, each doubt that turns out bad costs a heart and spoils its food. So does sending somebody to bed hungry. You have three hearts for the week.</li>
      <li>Your score is the helpings eaten, so extra food counts.</li>
    </ul>
    <div class="actions"><button class="btn main" type="button" data-close>Cook</button></div>`);
}

$('badger').innerHTML = badger();
soundButton($('sound'));
$('help').addEventListener('click', showHelp);
$('again').addEventListener('click', () => {
  if (busy || !session) return;
  openDialog($('sheet'), `<h2 id="sheet-title">Start a new week?</h2><p>This week, number ${week}, stops at night ${number}.</p>
    <div class="actions"><button class="btn main" type="button" id="fresh">New week</button><button class="btn" type="button" data-close>Carry on</button></div>`);
  $('fresh').addEventListener('click', () => { $('sheet').close(); begin(newWeek()); });
});
$('undo').addEventListener('click', undo);
$('serve').addEventListener('click', askToServe);
for (const id of ['finds', 'inside']) {
  $(id).addEventListener('click', event => { const button = event.target.closest('[data-find]'); if (button) toggle(button.dataset.find); });
}
$('worries').addEventListener('click', event => { const button = event.target.closest('[data-look]'); if (button) look(button.dataset.look); });
// The morning's news has to be read: Escape leads on to the next night too.
$('sheet').addEventListener('cancel', event => { if (view && hud().stage === 2) { event.preventDefault(); ($('on') ?? $('fresh'))?.click(); } });

try {
  game = await openGame('./doubtful_stew.cav');
  const kept = recall(KEY);
  best = kept?.best ?? null;
  const asked = Number(new URLSearchParams(location.search).get('week'));
  const wanted = Number.isInteger(asked) && asked > 0 && asked < 1e9 ? asked : null;
  let carried = false;
  if (kept?.at && (!wanted || wanted === kept.at.week)) {
    // A save belongs to the exact program that wrote it. If the game has
    // changed since, a new week starts and the best score stays.
    try {
      session = game.runtime.restore(game.source, kept.at.now);
      ({ week, number, past } = kept.at);
      night = makeNight(week, number);
      view = session.view();
      carried = true;
    } catch { carried = false; }
  }
  if (carried) {
    build(); render();
    say('Here is where you left it.');
    if (hud().stage === 2) morning();
  } else {
    await begin(wanted ?? newWeek());
    if (!kept) showHelp();
  }
  window.__stew = Object.freeze({ view: () => view, night: () => night, week: () => week, busy: () => busy, best: () => best, supper });
} catch (error) { stopGame(error); }
addEventListener('pagehide', event => { if (!event.persisted) session?.close(); });
