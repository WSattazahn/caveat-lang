// Owl on Watch's page. It moves and draws the wood. What the owl has seen, how
// fresh that is, and which hoots still stand are read from the Caveat program.
import { $, openDialog, openGame, play, recall, remember, soundButton, stopGame } from './night-wood.js';
import { fox as foxArt, hedgehog, hedgehogCurled, owlParts } from './night-wood-art.js';
import { random } from './night-wood-random.js';
import { angleOf, createWorld, foxOn, NIGHTS, REMEMBERS, SCARES, STEP, stepWorld } from './owl-on-watch-world.js';

const KEY = 'caveat:owl-on-watch:v1';
let game, session, view, world, number, layout;
let done = {};
let state = 'waiting';     // waiting, playing, paused, over
let last = 0;
let owed = 0;
let shown = new Map();     // hedgehog -> its drawing
let stops = [];            // why each path's last hoot stopped

const id = path => `p${path + 1}`;
const path = index => view.bindings[id(index)];
const count = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const say = html => { $('say').innerHTML = `<span>${html}</span>`; };
const walking = index => path(index).walking;
const age = index => world.time - path(index).seen_at;

function must(event, payload) {
  const outcome = session.dispatchView(event, payload);
  if (outcome.outcome !== 'accepted') throw new Error(`${event}: ${outcome.message}`);
  view = outcome.view;
}

// --- Where things are ---------------------------------------------------------

function lay() {
  const { clientWidth: W, clientHeight: H } = $('wood');
  const small = W < 620;
  const size = small ? 0.72 : 1;
  const door = { x: W / 2, y: H - 96 * size };
  const reach = { x: W / 2 - 40 * size, y: door.y - 64 };
  const paths = Array.from({ length: world.night.paths }, (_, index) => {
    const angle = angleOf(index, world.night.paths);
    const far = { x: door.x + Math.sin(angle) * reach.x, y: door.y - Math.cos(angle) * reach.y };
    const near = { x: door.x + Math.sin(angle) * 74 * size, y: door.y - Math.cos(angle) * 62 * size };
    const bend = (index % 2 ? 1 : -1) * 16 * size;
    const middle = { x: (far.x + near.x) / 2 + Math.cos(angle) * bend, y: (far.y + near.y) / 2 + Math.sin(angle) * bend };
    return { far, near, middle, angle };
  });
  return { W, H, size, door, reach, paths };
}
function along(index, t) {
  const { far, middle, near } = layout.paths[index];
  const u = 1 - t;
  return { x: u * u * far.x + 2 * u * t * middle.x + t * t * near.x, y: u * u * far.y + 2 * u * t * middle.y + t * t * near.y };
}
/** A spot in the undergrowth: gap 0 is left of the first path. */
function inGap(gap) {
  const step = 2.5 / Math.max(1, world.night.paths - 1);
  const angle = -1.25 + step * (gap - 0.5);
  const edge = Math.max(-1.5, Math.min(1.5, angle));
  return { x: layout.door.x + Math.sin(edge) * layout.reach.x * 0.7, y: layout.door.y - Math.cos(edge) * layout.reach.y * 0.68 };
}

const sprite = (markup, width, height, x = -width / 2, y = -height * 0.8) => markup.replace('<svg ', `<svg x="${x}" y="${y}" width="${width}" height="${height}" `);
const pine = (x, y, s, tone) => `<path d="M${x} ${y - 46 * s}l${15 * s} ${20 * s}h${-6 * s}l${12 * s} ${18 * s}h${-42 * s}l${12 * s} ${-18 * s}h${-6 * s}zM${x - 3 * s} ${y - 9 * s}h${6 * s}v${9 * s}h${-6 * s}z" fill="${tone}"/>`;

function draw() {
  layout = lay();
  const { W, H, size, door, paths } = layout;
  const roll = random(number * 31 + 7);
  const trees = [];
  for (let i = 0; i < 420 && trees.length < 90; i += 1) {
    const at = { x: roll() * W, y: 26 + roll() * (H - 60) };
    const clear = paths.every((_, index) => [0, 0.2, 0.4, 0.6, 0.8, 1].every(t => { const p = along(index, t); return Math.hypot(p.x - at.x, (p.y - at.y + 14) * 1.1) > 40 * size; }))
      && Math.hypot(at.x - door.x, at.y - door.y) > 118 * size;
    if (clear) trees.push(at);
  }
  trees.sort((a, b) => a.y - b.y);
  const line = ({ far, middle, near }) => `M${far.x} ${far.y}Q${middle.x} ${middle.y} ${near.x} ${near.y}`;
  $('wood').innerHTML = `
    <defs>
      <radialGradient id="ground" cx="50%" cy="88%" r="95%"><stop offset="0" stop-color="#2c3a63"/><stop offset=".55" stop-color="#18224a"/><stop offset="1" stop-color="#0f1730"/></radialGradient>
      <radialGradient id="light" gradientUnits="userSpaceOnUse" cx="${door.x}" cy="${door.y}" r="${Math.max(W / 2, H)}"><stop offset="0" stop-color="#ffd36b" stop-opacity=".55"/><stop offset="1" stop-color="#ffd36b" stop-opacity=".12"/></radialGradient>
    </defs>
    <rect width="${W}" height="${H}" fill="url(#ground)"/>
    <g>${trees.map(({ x, y }) => pine(x, y, size * (0.62 + (y / H) * 0.5), ['#1d2b4c', '#22335a', '#1a2745'][Math.floor(x) % 3])).join('')}</g>
    <path id="beam" fill="url(#light)"/>
    ${paths.map((each, index) => `<g class="path" data-path="${index}"><path class="trail" d="${line(each)}" stroke-width="${20 * size}"/><path class="seen" d="${line(each)}" stroke-width="${9 * size}" opacity="0"/><path class="hit" d="${line(each)}"/></g>`).join('')}
    <g id="eyes">${world.foxes.map(() => `<g class="eyes"><ellipse cx="-6" cy="0" rx="3.4" ry="4.2" fill="#ffc857"/><ellipse cx="6" cy="0" rx="3.4" ry="4.2" fill="#ffc857"/><circle cx="-6" r="1.4" fill="#1b2033"/><circle cx="6" r="1.4" fill="#1b2033"/></g>`).join('')}</g>
    <g id="hogs"></g>
    <g id="foxes">${world.foxes.map(() => `<g class="fox"><g class="turn">${sprite(foxArt(), 74 * size, 45 * size)}</g></g>`).join('')}</g>
    ${paths.map((each, index) => `<g class="path sign" data-path="${index}" transform="translate(${each.far.x} ${each.far.y - 22 - 18 * size})"><circle class="base" r="15"/><path class="left" d=""/><text y="1">?</text></g>`).join('')}
    <g transform="translate(${door.x} ${door.y})">
      <path d="M${-66 * size} ${58 * size}q${66 * size} ${-52 * size} ${132 * size} 0l${10 * size} ${50 * size}H${-76 * size}z" fill="#4a3527"/>
      <g fill="#8a6242" stroke="#4a3527" stroke-width="2">${[[-40, 66], [0, 66], [40, 66], [-20, 44], [20, 44]].map(([x, y]) => `<circle cx="${x * size}" cy="${y * size}" r="${19 * size}"/>`).join('')}</g>
      <g fill="none" stroke="#c39a6b" stroke-width="2">${[[-40, 66], [40, 66], [-20, 44], [20, 44]].map(([x, y]) => `<circle cx="${x * size}" cy="${y * size}" r="${9 * size}"/>`).join('')}</g>
      <circle cy="${70 * size}" r="${14 * size}" fill="#f4bd52"/><circle cy="${70 * size}" r="${14 * size}" fill="none" stroke="#4a3527" stroke-width="3"/>
      ${sprite(owlParts.body, 62 * size, 90 * size, -31 * size, -58 * size)}
      <g id="head">${sprite(owlParts.head, 62 * size, 51 * size, -31 * size, -60 * size)}</g>
      <circle class="wave" id="wave" r="${60 * size}" cy="${-30 * size}"/>
    </g>`;
  shown = new Map();
}

const arc = part => {
  if (part <= 0) return '';
  const turn = Math.min(part, 0.9999) * Math.PI * 2;
  return `M0 -15A15 15 0 ${turn > Math.PI ? 1 : 0} 1 ${15 * Math.sin(turn)} ${-15 * Math.cos(turn)}`;
};

function render() {
  const { size, door, reach } = layout;
  const { homes, scares } = view.bindings.hud;
  const left = Math.max(0, world.night.dawn - world.time);
  $('home').textContent = `${homes} of ${world.night.homes} home`;
  [...$('scares').children].forEach((mark, i) => mark.classList.toggle('on', i < scares));
  $('scares').setAttribute('aria-label', `${scares} of ${SCARES} scares`);
  $('moon').style.left = `calc(${Math.min(100, (world.time / world.night.dawn) * 100)}% - 9px)`;
  $('dawn').textContent = `Dawn in ${Math.ceil(left)}`;

  // The owl's look: a beam towards where its head points.
  const beam = side => {
    const angle = world.facing + side;
    return `${door.x + Math.sin(angle) * reach.x * 1.16} ${door.y - Math.cos(angle) * reach.y * 1.16}`;
  };
  const wide = Math.min(0.17, 1.1 / world.night.paths);
  $('beam').setAttribute('d', `M${door.x} ${door.y - 24 * size}L${beam(-wide)}Q${door.x + Math.sin(world.facing) * reach.x * 1.22} ${door.y - Math.cos(world.facing) * reach.y * 1.22} ${beam(wide)}Z`);
  $('head').setAttribute('transform', `translate(${Math.sin(world.facing) * 7 * size} 0) rotate(${world.facing * 15} 0 ${-30 * size})`);

  for (const group of $('wood').querySelectorAll('.path')) {
    const index = Number(group.dataset.path);
    const { sight, fresh } = path(index);
    const part = fresh ? Math.max(0, 1 - age(index) / REMEMBERS) : 0;
    group.classList.toggle('now', world.looking === index);
    group.classList.toggle('danger', fresh && sight === 1);
    if (group.classList.contains('sign')) {
      group.querySelector('.left').setAttribute('d', arc(part));
      group.querySelector('text').textContent = !fresh ? '?' : sight === 1 ? '!' : '✓';
    } else group.querySelector('.seen').setAttribute('opacity', (fresh ? 0.25 + 0.6 * part : 0).toFixed(2));
  }

  for (const [hog, node] of shown) if (!world.hogs.includes(hog)) { node.remove(); shown.delete(hog); }
  for (const hog of world.hogs) {
    let node = shown.get(hog);
    if (!node) {
      node = document.createElementNS('http://www.w3.org/2000/svg', 'g');
      node.innerHTML = `<g class="turn"><g class="up">${sprite(hedgehog(), 50 * size, 38 * size)}</g><g class="ball">${sprite(hedgehogCurled(), 46 * size, 35 * size)}</g></g><text class="why" y="${-34 * size}"></text>`;
      $('hogs').append(node);
      shown.set(hog, node);
    }
    const at = along(hog.path, hog.at);
    const on = walking(hog.path);
    const bob = on ? Math.abs(Math.sin(world.time * 9)) * 3 : 0;
    node.setAttribute('class', `hog${on || hog.flee > 0 ? '' : ' curled'}${hog.at > 0.02 ? ' stopped' : ''}`);
    node.setAttribute('transform', `translate(${at.x} ${at.y - bob})`);
    node.querySelector('.turn').setAttribute('transform', `scale(${(at.x > door.x) !== (hog.flee > 0) ? -1 : 1} 1)`);
    node.querySelector('.why').textContent = stops[hog.path] === 'fox' ? '!' : '?';
  }
  world.foxes.forEach((fox, i) => {
    const node = $('foxes').children[i];
    const eyes = $('eyes').children[i];
    node.classList.toggle('seen', fox.path !== null && world.looking === fox.path);
    eyes.classList.toggle('on', fox.path === null && fox.wait < 2.6);
    if (fox.path !== null) {
      const at = along(fox.path, fox.at);
      node.setAttribute('transform', `translate(${at.x} ${at.y})`);
      node.querySelector('.turn').setAttribute('transform', `scale(${fox.way} 1)`);
    } else {
      const at = inGap(fox.gap);
      eyes.setAttribute('transform', `translate(${at.x} ${at.y}) scale(${size * 1.35})`);
    }
  });
}

// --- Playing ------------------------------------------------------------------

function tell({ event, path: index, sight }) {
  const was = walking(index);
  const old = age(index);
  if (event === 'look') {
    must('look', { path: id(index), sight });
    if (was && !walking(index)) {
      stops[index] = 'fox';
      play('curl');
      say('<b>A fox!</b> You saw it in time. The hedgehog curls up, safe.');
    } else if (sight === 'clear') {
      const hog = world.hogs.find(each => each.path === index);
      if (hog && !walking(index)) say('Clear. Hoot, and that hedgehog will walk.');
    } else say('There is a fox down there. Wait for it to move on.');
  } else if (event === 'home') {
    must('home', { path: id(index) });
    play('home');
    say('<b>Home!</b>');
  } else {
    must('scare', { path: id(index) });
    stops[index] = 'fox';
    play('bad');
    say(`<b>Chased off!</b> A fox got to it. Your last look there was ${count(Math.max(1, Math.round(old)), 'second')} old.`);
  }
}

function tick() {
  const were = Array.from({ length: world.night.paths }, (_, index) => walking(index));
  must('advance', { dt: STEP });
  were.forEach((was, index) => {
    if (!was || walking(index)) return;
    stops[index] = 'old';
    play('curl');
    say('Your look down that path got old, so the hedgehog has curled up. Look again, then hoot.');
  });
  const hidden = world.foxes.map(fox => fox.path);
  stepWorld(world, walking, tell);
  if (world.foxes.some((fox, i) => fox.path === null && hidden[i] !== null)) play('rustle');
  const { homes, scares } = view.bindings.hud;
  if (homes >= world.night.homes || scares >= SCARES || world.time >= world.night.dawn) finish();
}

function frame(now) {
  requestAnimationFrame(frame);
  if (state !== 'playing') { last = now; return; }
  try {
    owed = Math.min(owed + (now - last) / 1000, 0.25);
    last = now;
    while (owed >= STEP && state === 'playing') { owed -= STEP; tick(); }
    render();
  } catch (error) { state = 'over'; stopGame(error); }
}

function lookAt(index) {
  if (state !== 'playing') return;
  world.target = Math.max(0, Math.min(world.night.paths - 1, index));
}
function hoot() {
  if (state !== 'playing') return;
  try {
    const index = world.looking ?? world.target;
    const hog = world.hogs.find(each => each.path === index && !(each.flee > 0));
    if (!hog) { say('Nobody is waiting on that path.'); return; }
    const outcome = session.dispatchView('hoot', { path: id(index) });
    if (outcome.outcome === 'rejected') { say(outcome.message); return; }
    view = outcome.view;
    play('hoot');
    $('wave').classList.remove('go'); void $('wave').getBoundingClientRect(); $('wave').classList.add('go');
    say('It sets off. It will walk for as long as your last look is fresh.');
    render();
  } catch (error) { state = 'over'; stopGame(error); }
}

function begin(which) {
  try {
    session?.close();
    session = undefined;
    number = which;
    stops = [];
    world = createWorld(NIGHTS[which], Math.floor(Math.random() * 1e9));
    session = game.runtime.open(game.source);
    must('dusk', { memory: REMEMBERS });
    $('title').textContent = `Owl on Watch ${which + 1}: ${NIGHTS[which].name}`;
    draw();
    render();
    owed = 0;
    setPaused(false);
    say(which === 0 ? 'Press a path to look down it. If it is clear, hoot.' : `${world.night.paths} paths, ${count(world.night.foxes, 'fox', 'foxes')}. Bring ${world.night.homes} hedgehogs home before dawn.`);
  } catch (error) { state = 'over'; stopGame(error); }
}

function setPaused(yes) {
  state = yes ? 'paused' : 'playing';
  $('paused').hidden = !yes;
  $('pause').textContent = yes ? 'Carry on' : 'Pause';
  $('hoot').disabled = yes;
  if (!yes) $('wood').focus({ preventScroll: true });
}
function hold() { if (state === 'playing') setPaused(true); }

/** How every hoot of the night ended, counted from the record. */
function hoots() {
  const journal = view.decision_journal;
  const made = journal.filter(entry => entry.change === 'committed').length;
  const ended = journal.filter(entry => entry.change === 'resolved');
  const reopened = journal.filter(entry => entry.change === 'reopened' && entry.event !== 'home' && entry.event !== 'scare');
  return {
    made,
    home: ended.filter(entry => entry.outcome === 1).length,
    chased: ended.filter(entry => entry.outcome === 0).length,
    fox: reopened.filter(entry => entry.event === 'look').length,
    old: reopened.filter(entry => entry.event === 'advance').length,
  };
}

function finish() {
  state = 'over';
  render();
  $('hoot').disabled = true;
  const { homes, scares } = view.bindings.hud;
  const won = homes >= world.night.homes;
  if (won) done[number] = Math.max(done[number] ?? 0, SCARES - scares);
  remember(KEY, { done });
  play(won ? 'win' : 'bad');
  say(won ? '<b>Everybody is home.</b>' : 'The night is over.');
  const { made, home, chased, fox, old } = hoots();
  const lines = [[home, 'walked all the way home'], [old, 'stopped because your look got old'], [fox, 'stopped because you saw a fox'], [chased, 'met a fox you had not seen']]
    .filter(([n]) => n).map(([n, text]) => `<li><b>${n}</b> ${text}</li>`);
  const final = number === NIGHTS.length - 1;
  openDialog($('sheet'), `<h2 id="sheet-title">${won ? 'Everybody is home' : scares >= SCARES ? 'Too many scares' : 'Dawn came first'}</h2>
    <p>${won ? (scares ? `${count(scares, 'scare')} on the way.` : 'Not one scare.') : `${homes} of ${world.night.homes} got home. The rest will sleep under a hedge.`}${won && final ? ' That was the longest night of the year.' : ''}</p>
    ${made ? `<p>You hooted ${count(made, 'time')}:</p><ul>${lines.join('')}</ul>` : ''}
    <div class="actions">${won && !final ? '<button class="btn main" type="button" data-night="next">Next night</button>' : ''}<button class="btn${won && !final ? '' : ' main'}" type="button" data-night="same">${won ? 'Play it again' : 'Try again'}</button></div>`);
}

function showNights() {
  hold();
  openDialog($('sheet'), `<h2 id="sheet-title">Nights</h2><p>Finish a night to open the next. A star is a night without a scare.</p>
    <div class="nights">${NIGHTS.map((night, index) => `<button class="btn" type="button" data-night="${index}"${index === 0 || done[index - 1] !== undefined ? '' : ' disabled'}>${index + 1}. ${night.name}<span>${done[index] === undefined ? `${night.paths} paths, ${count(night.foxes, 'fox', 'foxes')}` : done[index] === SCARES ? 'Done ★' : 'Done'}</span></button>`).join('')}</div>
    <div class="actions"><button class="btn" type="button" data-close>Close</button></div>`);
}
function showHelp(first) {
  hold();
  openDialog($('sheet'), `<h2 id="sheet-title">How to play</h2>
    <ul>
      <li>You are the owl. Press a path to look down it. You see one path at a time.</li>
      <li>If it is clear, press Hoot, and the hedgehog there walks home.</li>
      <li>It trusts your last look for ${REMEMBERS} seconds, shown by the ring. Look again before that runs out, or it curls up and waits.</li>
      <li>If you see a fox, that hedgehog curls up at once. Curled up is safe.</li>
      <li>A walking hedgehog that meets a fox is chased off. ${SCARES} scares end the night.</li>
      <li>Eyes shining in the trees show where a fox may step out.</li>
    </ul>
    <p class="keys">Keys: left and right to look, space to hoot.</p>
    <div class="actions"><button class="btn main" type="button" ${first ? 'data-night="0"' : 'data-close'}>${first ? 'Start the night' : 'Back'}</button></div>`);
}

soundButton($('sound'));
$('scares').innerHTML = `<i>${foxArt()}</i>`.repeat(SCARES);
$('help').addEventListener('click', () => { if (view) showHelp(false); });
$('nights').addEventListener('click', () => { if (view) showNights(); });
$('pause').addEventListener('click', () => { if (state === 'playing' || state === 'paused') setPaused(state === 'playing'); });
$('resume').addEventListener('click', () => { if (state === 'paused') setPaused(false); });
$('hoot').addEventListener('click', hoot);
$('sheet').addEventListener('click', event => {
  const choice = event.target.closest('[data-night]')?.dataset.night;
  if (choice === undefined) return;
  $('sheet').close();
  begin(choice === 'next' ? number + 1 : choice === 'same' ? number : Number(choice));
});
// Closing the last sheet of a night with Escape leaves the choices reachable.
$('sheet').addEventListener('cancel', event => { if (state === 'over' || state === 'waiting') event.preventDefault(); });
$('wood').addEventListener('pointerdown', event => {
  if (state !== 'playing') return;
  event.preventDefault();
  $('wood').focus({ preventScroll: true });
  const box = $('wood').getBoundingClientRect();
  const x = event.clientX - box.left - layout.door.x;
  const y = layout.door.y - (event.clientY - box.top);
  const angle = Math.atan2(x / layout.reach.x, y / layout.reach.y);
  const angles = layout.paths.map((_, index) => Math.abs(angleOf(index, world.night.paths) - angle));
  const index = angles.indexOf(Math.min(...angles));
  if (index === world.looking) hoot(); else lookAt(index);
});
addEventListener('keydown', event => {
  if ($('sheet').open || event.ctrlKey || event.metaKey || event.altKey) return;
  if (event.key === 'p' || event.key === 'Escape') { if (state === 'playing' || state === 'paused') setPaused(state === 'playing'); return; }
  if (state !== 'playing') return;
  if (event.key === 'ArrowLeft') lookAt(world.target - 1);
  else if (event.key === 'ArrowRight') lookAt(world.target + 1);
  else if (/^[1-7]$/.test(event.key)) lookAt(Number(event.key) - 1);
  else if ((event.key === ' ' || event.key === 'ArrowUp') && !event.target.closest('button')) { if (!event.repeat) hoot(); }
  else return;
  event.preventDefault();
});
document.addEventListener('visibilitychange', () => { if (document.hidden) hold(); });
addEventListener('resize', () => { if (world) { draw(); render(); } });

try {
  game = await openGame('./owl_on_watch.cav');
  done = recall(KEY)?.done ?? {};
  number = Math.min(NIGHTS.length - 1, Object.keys(done).length);
  world = createWorld(NIGHTS[number], 5);
  session = game.runtime.open(game.source);
  must('dusk', { memory: REMEMBERS });
  draw(); render();
  $('hoot').disabled = true;
  requestAnimationFrame(frame);
  if (Object.keys(done).length) { say('Pick a night.'); showNights(); } else showHelp(true);
  window.__owl = Object.freeze({ view: () => view, world: () => world, state: () => state, number: () => number, done: () => ({ ...done }), foxOn: index => foxOn(world, index) !== null });
} catch (error) { state = 'over'; stopGame(error); }
addEventListener('pagehide', event => { if (!event.persisted) { state = 'over'; session?.close(); } });
