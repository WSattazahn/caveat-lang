// What the Night Wood games share: starting the Caveat runtime, stopping
// cleanly when it fails, sound, and saved progress on this device.
import { loadRuntime } from './caveat-session.js';

export const $ = id => document.getElementById(id);
export const escape = text => String(text).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

export async function openGame(program) {
  const [runtime, response] = await Promise.all([
    loadRuntime({
      module: new URL('./pkg-reactive/caveat_runtime.js', location.href).href,
      wasm: new URL('./pkg-reactive/caveat_runtime_bg.wasm', location.href),
    }),
    fetch(program),
  ]);
  if (!response.ok) throw new Error(`${program} did not load (${response.status}).`);
  return { runtime, source: await response.text() };
}

/** Says so on the page and disables the controls. Nothing calls the runtime after this. */
export function stopGame(error) {
  console.warn('The game stopped:', error?.message ?? error);
  const notice = $('stopped');
  if (notice) notice.hidden = false;
  for (const control of document.querySelectorAll('main button:not([data-keep])')) control.disabled = true;
}

export function remember(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); return true; } catch { return false; }
}
export function recall(key) {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
}

// Small sounds, made here. Browsers allow sound only after a press, so the
// first one starts it.
let audio;
let on = recall('caveat:night-wood:sound') !== false;
const NOTES = {
  knock: [[180, 0.07, 'triangle', 0.5], [120, 0.08, 'triangle', 0.4, 0.04]],
  lift: [[220, 0.05, 'triangle', 0.3], [300, 0.05, 'triangle', 0.25, 0.05]],
  throw: [[700, 0.05, 'sine', 0.2], [320, 0.12, 'sine', 0.35, 0.16]],
  good: [[523, 0.12, 'sine', 0.3], [784, 0.2, 'sine', 0.3, 0.1]],
  bad: [[260, 0.16, 'sawtooth', 0.12], [174, 0.26, 'sawtooth', 0.12, 0.13]],
  fall: [[300, 0.1, 'triangle', 0.4], [200, 0.1, 'triangle', 0.4, 0.09], [110, 0.22, 'triangle', 0.5, 0.18]],
  splash: [['noise', 0.5, 900, 0.5]],
  step: [[150, 0.05, 'triangle', 0.35]],
  plop: [[420, 0.06, 'sine', 0.35], [240, 0.1, 'sine', 0.35, 0.05]],
  hoot: [[392, 0.16, 'sine', 0.4], [330, 0.34, 'sine', 0.45, 0.2]],
  home: [[659, 0.1, 'sine', 0.25], [880, 0.1, 'sine', 0.25, 0.09], [1047, 0.2, 'sine', 0.25, 0.18]],
  curl: [[280, 0.08, 'sine', 0.2], [220, 0.12, 'sine', 0.2, 0.08]],
  rustle: [['noise', 0.18, 3200, 0.12]],
  win: [[523, 0.14, 'sine', 0.3], [659, 0.14, 'sine', 0.3, 0.13], [784, 0.14, 'sine', 0.3, 0.26], [1047, 0.4, 'sine', 0.3, 0.39]],
};
export function play(name) {
  if (!on) return;
  try {
    audio ??= new (window.AudioContext || window.webkitAudioContext)();
    if (audio.state === 'suspended') audio.resume();
    for (const [pitch, length, kind, volume, wait = 0] of NOTES[name]) {
      const from = audio.currentTime + wait;
      const gain = audio.createGain();
      let source;
      if (pitch === 'noise') {
        source = audio.createBufferSource();
        source.buffer = audio.createBuffer(1, audio.sampleRate * length, audio.sampleRate);
        const data = source.buffer.getChannelData(0);
        for (let i = 0; i < data.length; i += 1) data[i] = Math.random() * 2 - 1;
        const filter = audio.createBiquadFilter();
        filter.type = 'lowpass'; filter.frequency.value = kind;
        source.connect(filter).connect(gain);
      } else {
        source = audio.createOscillator();
        source.type = kind; source.frequency.value = pitch;
        source.connect(gain);
      }
      gain.gain.setValueAtTime(volume * 0.35, from);
      gain.gain.exponentialRampToValueAtTime(0.0001, from + length);
      gain.connect(audio.destination);
      source.start(from); source.stop(from + length);
    }
  } catch { /* A device without sound plays without it. */ }
}
export function soundButton(button) {
  const show = () => {
    button.setAttribute('aria-pressed', String(on));
    button.setAttribute('aria-label', 'Sound');
    button.title = on ? 'Sound is on' : 'Sound is off';
    button.innerHTML = `<svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9v6h4l5 4V5L8 9z" fill="currentColor"/>${on ? '<path d="M16.5 9q2 3 0 6M19.5 6.5q4 5.5 0 11"/>' : '<path d="M17 9.5l5 5m0-5l-5 5"/>'}</svg>`;
  };
  button.addEventListener('click', () => { on = !on; remember('caveat:night-wood:sound', on); show(); if (on) play('good'); });
  show();
}

/** Fills and shows a dialog. A button with `data-close` closes it. */
export function openDialog(dialog, html) {
  if (html !== undefined) dialog.querySelector('.sheet').innerHTML = html;
  if (!dialog.open) dialog.showModal();
}
for (const dialog of document.querySelectorAll('dialog')) {
  dialog.addEventListener('click', event => { if (event.target.closest('[data-close]')) dialog.close(); });
}
export const calm = matchMedia('(prefers-reduced-motion: reduce)');
export const pause = ms => new Promise(done => setTimeout(done, calm.matches ? Math.min(ms, 60) : ms));
