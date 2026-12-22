// The cast of the Night Wood games, drawn as SVG. Nothing here is loaded from
// anywhere else, and nothing here knows a rule.

const svg = (box, inner, label) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${box}" ${label ? `role="img" aria-label="${label}"` : 'aria-hidden="true" focusable="false"'}>${inner}</svg>`;

export const BIRDS = {
  wren: { name: 'Wren', colour: '#c98249', deep: '#8a5228' },
  magpie: { name: 'Magpie', colour: '#e9eef2', deep: '#39445a' },
  heron: { name: 'Heron', colour: '#8fb9cf', deep: '#4b7891' },
  finch: { name: 'Finch', colour: '#f0c13e', deep: '#a87c12' },
  jay: { name: 'Jay', colour: '#e88fa0', deep: '#a34c62' },
};

const eye = (x, y, r = 2.2) => `<circle cx="${x}" cy="${y}" r="${r}" fill="#1b2033"/><circle cx="${x + r * 0.35}" cy="${y - r * 0.35}" r="${r * 0.35}" fill="#fff"/>`;

const HEADS = {
  wren: `<path d="M7 27a16 15 0 0 1 31-6l7 3-7 4a16 14 0 0 1-31-1z" fill="#c98249"/><path d="M38 21l9 3-9 4z" fill="#5d3718"/><path d="M14 17q9-6 20 0" stroke="#f3dcb6" stroke-width="3" fill="none" stroke-linecap="round"/><path d="M12 33q10 9 22 1z" fill="#f3dcb6"/>${eye(29, 22)}`,
  magpie: `<path d="M7 27a16 16 0 0 1 32-4 16 16 0 0 1-32 4z" fill="#39445a"/><path d="M37 19l12 5-12 5z" fill="#1b2033"/><path d="M9 31q13-6 27 1a16 14 0 0 1-27-1z" fill="#fff"/><circle cx="29" cy="21" r="3.6" fill="#fff"/>${eye(29, 21)}`,
  heron: `<path d="M9 27a14 14 0 0 1 27-6 14 14 0 0 1-27 6z" fill="#a9cbdc"/><path d="M34 20l16 6-16 3z" fill="#e9a43a"/><path d="M29 14Q12 9 2 17q12-1 20 4z" fill="#34566b"/><path d="M12 32q10 7 20 0z" fill="#fff"/>${eye(28, 21)}`,
  finch: `<path d="M7 26a16 16 0 0 1 32 0 16 16 0 0 1-32 0z" fill="#f0c13e"/><path d="M36 19l10 6-10 7q-3-7 0-13z" fill="#ef7f45"/><path d="M12 15Q20 6 31 13q-9 1-13 6z" fill="#5d4a16"/>${eye(29, 23)}`,
  jay: `<path d="M7 27a16 15 0 0 1 32-3 16 15 0 0 1-32 3z" fill="#e88fa0"/><path d="M12 17L10 5l8 6 2-8 7 8 6 3q-10-1-21 3z" fill="#4c7fd0"/><path d="M37 21l10 4-10 4z" fill="#33283a"/><path d="M33 29l5 6-9-2z" fill="#33283a"/><path d="M13 33q9 7 18 1z" fill="#fff"/>${eye(29, 23)}`,
};
export const birdHead = kind => svg('0 0 52 46', HEADS[kind]);

export const mole = () => svg('0 0 60 64', `
  <ellipse cx="30" cy="60" rx="17" ry="3" fill="#0005"/>
  <path d="M13 40q0-28 17-28t17 28q0 19-17 19T13 40z" fill="#4b4663"/>
  <path d="M21 45q9 6 18 0l-2 13H23z" fill="#d9574a"/><path d="M17 38q13 9 26 0l1 6q-14 8-28 0z" fill="#f2b84b"/>
  <path d="M30 28q8 0 8 5t-8 5-8-5 8-5z" fill="#f3a9a4"/><path d="M27 31h6l-3 3z" fill="#7a3340"/>
  <circle cx="24" cy="24" r="4.4" fill="none" stroke="#f6ecd6" stroke-width="1.6"/><circle cx="36" cy="24" r="4.4" fill="none" stroke="#f6ecd6" stroke-width="1.6"/><path d="M28.4 24h3.2" stroke="#f6ecd6" stroke-width="1.6"/>
  <circle cx="24" cy="24.4" r="1.6" fill="#1b2033"/><circle cx="36" cy="24.4" r="1.6" fill="#1b2033"/>
  <path d="M10 44q-5 3-3 8 5 1 8-4zM50 44q5 3 3 8-5 1-8-4z" fill="#f3a9a4"/>`);

export const badger = () => svg('0 0 120 130', `
  <ellipse cx="60" cy="124" rx="42" ry="5" fill="#0004"/>
  <path d="M22 122q-6-56 38-58 44 2 38 58z" fill="#6d7488"/>
  <path d="M40 74q20 14 40 0l8 48H32z" fill="#f6ecd6"/><path d="M40 74q20 12 40 0" fill="none" stroke="#d9574a" stroke-width="5"/>
  <path d="M28 46q0-28 32-28t32 28q0 14-14 22-18 10-36 0-14-8-14-22z" fill="#f6ecd6"/>
  <path d="M40 22q-4 26 4 42 8 2 9-6 1-22-3-39zM80 22q4 26-4 42-8 2-9-6-1-22 3-39z" fill="#343a50"/>
  <circle cx="33" cy="24" r="8" fill="#343a50"/><circle cx="87" cy="24" r="8" fill="#343a50"/><circle cx="33" cy="25" r="4" fill="#f3a9a4"/><circle cx="87" cy="25" r="4" fill="#f3a9a4"/>
  <circle cx="47" cy="44" r="2.6" fill="#fff"/><circle cx="73" cy="44" r="2.6" fill="#fff"/>
  <ellipse cx="60" cy="57" rx="7" ry="5" fill="#1b2033"/><path d="M60 62v4m-7 2q7 5 14 0" stroke="#1b2033" stroke-width="2.2" fill="none" stroke-linecap="round"/>
  <path d="M40 18q-2-16 10-15 10-6 20 0 12-1 10 15-20-7-40 0z" fill="#fff"/><path d="M41 20q19-8 38 0" stroke="#cfd6e2" stroke-width="4" fill="none"/>`);

const owlHead = `
  <path d="M12 26Q10 6 18 10l12 6q10-4 20 0l12-6q8-4 6 16 2 34-28 34T12 26z" fill="#8c6a4c"/>
  <circle cx="28" cy="34" r="13" fill="#f0dcb8"/><circle cx="52" cy="34" r="13" fill="#f0dcb8"/>
  <circle cx="28" cy="34" r="8" fill="#f2b84b"/><circle cx="52" cy="34" r="8" fill="#f2b84b"/>
  <circle cx="28" cy="34" r="4.6" fill="#1b2033"/><circle cx="52" cy="34" r="4.6" fill="#1b2033"/><circle cx="30" cy="32" r="1.6" fill="#fff"/><circle cx="54" cy="32" r="1.6" fill="#fff"/>
  <path d="M36 42h8l-4 9z" fill="#e58a35"/>`;
const owlBody = `
  <path d="M16 62q-4 44 24 46 28-2 24-46-24-16-48 0z" fill="#745439"/><path d="M27 66q13-9 26 0 3 34-13 37-16-3-13-37z" fill="#e8d0a5"/>
  <path d="M31 74q4 5 8 0m2 0q4 5 8 0m-14 9q4 5 8 0m-14 0q4 5 6 1m10-1q4 5 6 1" stroke="#b08c5e" stroke-width="2" fill="none" stroke-linecap="round"/>
  <path d="M30 107v5m5-5v5m10-5v5m5-5v5" stroke="#e58a35" stroke-width="3" stroke-linecap="round"/>`;
export const owl = () => svg('0 0 80 116', owlBody + owlHead);
export const owlParts = { head: svg('0 0 80 66', owlHead), body: svg('0 0 80 116', owlBody) };

export const hedgehog = (step = 0) => svg('0 0 64 48', `
  <ellipse cx="32" cy="45" rx="24" ry="2.6" fill="#0005"/>
  <path d="M6 38Q2 14 28 9q22-2 28 26l-6 6H12z" fill="#7a5a44"/>
  <path d="M8 34L3 28l6-1-4-8 7 1-2-8 8 3 0-8 7 5 3-7 5 7 6-5 1 8 7-2-2 8 6 2" fill="#5b4133"/>
  <path d="M40 40q-3-14 8-15 12 3 14 13-8 5-22 2z" fill="#f0d3a6"/>
  <circle cx="62" cy="37" r="2.6" fill="#1b2033"/>${eye(51, 31, 1.9)}<path d="M42 27q-5-1-5 5 5 2 7-2z" fill="#d9ad7c"/>
  <path d="M${18 + step * 4} 40v5M${44 - step * 4} 41v4" stroke="#3d2c22" stroke-width="5" stroke-linecap="round"/>`);

export const hedgehogCurled = () => svg('0 0 64 48', `
  <ellipse cx="32" cy="45" rx="19" ry="2.6" fill="#0005"/>
  <path d="M32 4l4 5 6-3 2 6 7 0 0 7 6 3-3 6 3 6-6 3-1 6-7 1-4 5-7-2-6 2-4-5-7-1-1-6-6-3 3-6-3-6 6-3 0-7 7 0 2-6 6 3z" fill="#5b4133"/>
  <circle cx="32" cy="26" r="15" fill="#7a5a44"/><path d="M23 30q9 9 18 0" stroke="#f0d3a6" stroke-width="5" fill="none" stroke-linecap="round"/><path d="M27 26q2 2 4 0m4 0q2 2 4 0" stroke="#1b2033" stroke-width="1.6" fill="none" stroke-linecap="round"/>`);

export const fox = () => svg('0 0 92 56', `
  <ellipse cx="46" cy="53" rx="34" ry="3" fill="#0005"/>
  <path d="M2 34Q-2 12 16 14q14 3 14 20l-4 8Q8 46 2 34z" fill="#e2763a"/><path d="M2 34Q0 20 8 16q4 8 2 22-6 1-8-4z" fill="#f6ecd6"/>
  <path d="M22 38q0-16 22-16 22 0 24 14l-2 10H26z" fill="#d9662c"/>
  <path d="M30 42v9m8-9v9m20-9v9m7-10v10" stroke="#4a2a20" stroke-width="5" stroke-linecap="round"/>
  <path d="M56 12l6 8h12l8-9 1 14q8 6 6 10-8 8-20 7-14-3-14-16z" fill="#e2763a"/><path d="M64 34q12 8 25 1-6 9-16 8-8-2-9-9z" fill="#f6ecd6"/>
  <circle cx="90" cy="34" r="2.6" fill="#1b2033"/>${eye(76, 28, 2.1)}<path d="M59 16l3 5h4zM80 15l-3 5h4z" fill="#4a2a20"/>`);

export const heart = full => svg('0 0 24 22', `<path d="M12 21Q1 13 1 7a5.5 5.5 0 0 1 11-2 5.5 5.5 0 0 1 11 2q0 6-11 14z" fill="${full ? '#e8604f' : 'none'}" stroke="${full ? '#e8604f' : '#8b93ad'}" stroke-width="1.6"/>`);
export const candle = lit => svg('0 0 18 30', `<rect x="4" y="12" width="10" height="17" rx="2" fill="${lit ? '#f6ecd6' : '#59617c'}"/><path d="M9 12V9" stroke="#1b2033" stroke-width="1.5"/>${lit ? '<path d="M9 0q5 6 0 9.5-5-3.5 0-9.5z" fill="#f2b84b"/>' : ''}`);
export const pebble = () => svg('0 0 24 20', '<path d="M2 12Q3 3 12 2t10 9q-1 7-10 7T2 12z" fill="#b9c2d3"/><path d="M6 9q3-4 8-4" stroke="#fff" stroke-width="1.8" fill="none" stroke-linecap="round"/>');
export const plank = () => svg('0 0 34 14', '<rect x="1" y="2" width="32" height="10" rx="2" fill="#c48a4c"/><path d="M4 5h16M12 9h18" stroke="#8d5c2c" stroke-width="1.4" stroke-linecap="round"/><circle cx="4.5" cy="8.5" r="1" fill="#6d4520"/><circle cx="29.5" cy="5" r="1" fill="#6d4520"/>');

// Food for the pot: a few shapes in a few colours, one for each name.
const FOOD = {
  Turnip: ['root', '#e9d8ef', '#a55c9a'], Oats: ['heap', '#e3c78c', '#b08d4a'], Leek: ['stalk', '#eef3d8', '#6fa457'], Crust: ['loaf', '#d99a55', '#9a5f2a'],
  Chestnuts: ['nuts', '#9a5532', '#5e2f18'], Onion: ['bulb', '#e6b06c', '#a36a2e'], Barley: ['heap', '#d8b46a', '#96722e'], Carrot: ['carrot', '#f08b3e', '#5f9a4c'],
  'Brown caps': ['cap', '#a8703f', '#f0dcb8'], 'Pond cress': ['leaf', '#6fae72', '#3d7547'], 'Hedge plums': ['nuts', '#7b5ab0', '#45307a'], 'Long root': ['carrot', '#cbb089', '#6f8f4a'],
  'Bog beans': ['pod', '#86a94f', '#4f6e2b'], 'Speckled eggs': ['eggs', '#dfe8e4', '#7d8f8b'], 'Moss cakes': ['loaf', '#7f9d55', '#4c6630'], Sloes: ['nuts', '#4c5f9c', '#28365f'],
  'Pale tuber': ['root', '#efe3c4', '#b7a06a'], 'Wild garlic': ['stalk', '#f4f6ec', '#4f8f56'],
};
const SHAPES = {
  root: (a, b) => `<path d="M12 26q0-12 18-12t18 12-14 20l-4 10-4-10Q12 38 12 26z" fill="${a}"/><path d="M12 25q2-11 18-11t18 11q-18 6-36 0z" fill="${b}"/><path d="M30 14q-6-8-12-8m12 8q0-8 2-12m-2 12q6-8 12-7" stroke="#6fa457" stroke-width="4" fill="none" stroke-linecap="round"/>`,
  heap: (a, b) => `<path d="M6 44q24 10 48 0l-4 10q-20 6-40 0z" fill="#6d7488"/><path d="M9 45Q18 20 30 20t21 25q-21 8-42 0z" fill="${a}"/><path d="M20 38l3 3m6-12l3 3m6 5l3 3m-18-10l3 2m8 10l3 2" stroke="${b}" stroke-width="2.6" stroke-linecap="round"/>`,
  stalk: (a, b) => `<path d="M24 56q-2-20 2-30h8q4 10 2 30z" fill="${a}"/><path d="M26 28Q14 18 12 4q12 6 16 16Q28 8 34 2q4 10 0 18Q42 8 50 8q-4 14-16 20z" fill="${b}"/>`,
  loaf: (a, b) => `<path d="M6 40q0-20 24-20t24 20q0 10-6 10H12q-6 0-6-10z" fill="${a}"/><path d="M18 26l4 10m7-12l4 11m7-9l4 10" stroke="${b}" stroke-width="3" stroke-linecap="round"/>`,
  nuts: (a, b) => `<circle cx="20" cy="40" r="11" fill="${a}"/><circle cx="40" cy="42" r="11" fill="${a}"/><circle cx="31" cy="24" r="11" fill="${a}"/><path d="M14 36q3-4 8-3m12 6q3-4 8-3M25 20q3-4 8-3" stroke="#fff8" stroke-width="2.6" fill="none" stroke-linecap="round"/><path d="M31 13V6m0 2q6-4 10-1" stroke="${b}" stroke-width="2.6" fill="none" stroke-linecap="round"/>`,
  bulb: (a, b) => `<path d="M30 8q-2 10-12 16-10 8-6 20 6 10 18 10t18-10q4-12-6-20Q32 18 30 8z" fill="${a}"/><path d="M30 14q-8 18-4 38m4-38q8 18 4 38" stroke="${b}" stroke-width="2.2" fill="none"/>`,
  carrot: (a, b) => `<path d="M20 18q12-6 20 2 2 20-16 36-12-18-4-38z" fill="${a}"/><path d="M22 28h8m-4 10h7" stroke="#0003" stroke-width="2.4" stroke-linecap="round"/><path d="M30 17q-8-6-10-13m10 13q2-8 2-14m-2 14q8-4 14-10" stroke="${b}" stroke-width="4" fill="none" stroke-linecap="round"/>`,
  cap: (a, b) => `<path d="M22 34h12q-2 10 2 20H20q4-10 2-20z" fill="${b}"/><path d="M6 34Q8 12 28 12t22 22q-22 8-44 0z" fill="${a}"/><circle cx="20" cy="24" r="3" fill="${b}"/><circle cx="34" cy="20" r="2.4" fill="${b}"/><circle cx="41" cy="29" r="2.6" fill="${b}"/>`,
  leaf: (a, b) => `<path d="M30 56Q28 30 12 24q-2-14 10-16 8 4 10 20 4-18 16-18 8 12-2 22-12 6-14 24z" fill="${a}"/><path d="M30 54q0-20 14-34M29 44Q26 26 18 16" stroke="${b}" stroke-width="2.4" fill="none"/>`,
  pod: (a, b) => `<path d="M8 18q26-10 44 18 2 12-10 14Q14 48 8 18z" fill="${a}"/><circle cx="22" cy="27" r="5" fill="${b}"/><circle cx="33" cy="33" r="5" fill="${b}"/><circle cx="43" cy="41" r="4.5" fill="${b}"/>`,
  eggs: (a, b) => `<ellipse cx="21" cy="38" rx="11" ry="14" fill="${a}"/><ellipse cx="41" cy="38" rx="11" ry="14" fill="${a}"/><ellipse cx="31" cy="28" rx="11" ry="14" fill="${a}" stroke="#0002"/><path d="M27 22h.1M34 28h.1M29 34h.1M18 42h.1M44 38h.1M40 46h.1M22 48h.1" stroke="${b}" stroke-width="4" stroke-linecap="round"/>`,
};
export function food(name) {
  const [shape, a, b] = FOOD[name] ?? ['nuts', '#999', '#555'];
  return svg('0 0 60 60', SHAPES[shape](a, b));
}

/** An SVG string as an image a canvas can draw, at `width` by `height`. */
export function picture(markup, width, height) {
  const image = new Image();
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup.replace('<svg ', `<svg width="${width}" height="${height}" `))}`;
  return image.decode().then(() => image);
}
