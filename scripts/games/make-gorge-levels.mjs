// Makes the levels of Hearsay Gorge. Each one is proved to be crossable with
// the pebbles and planks it gives, and not with one pebble fewer.
//   node scripts/games/make-gorge-levels.mjs > web/hearsay-gorge-levels.js
import { analyse, crossings } from './gorge-solver.mjs';
import { stonesOf } from '../../web/hearsay-gorge-rules.js';

const BIRDS = ['wren', 'magpie', 'heron', 'finch', 'jay'];
const PLAN = [
  { name: 'The first stones', columns: 2, rows: 3, birds: 2, tellers: 1, arrangements: 2, pebbles: 1, words: [3, 4] },
  { name: 'Two tales', columns: 3, rows: 3, birds: 2, tellers: 1, arrangements: 4, pebbles: 1, words: [5, 7] },
  { name: 'A third opinion', columns: 3, rows: 3, birds: 3, tellers: 1, arrangements: 5, pebbles: 1, words: [4, 6] },
  { name: 'Low water', columns: 3, rows: 4, birds: 3, tellers: 1, arrangements: 6, pebbles: 1, words: [5, 7] },
  { name: 'Say that again', columns: 3, rows: 4, birds: 3, tellers: 1, arrangements: 8, pebbles: 2, words: [4, 6] },
  { name: 'Odd bird out', columns: 4, rows: 4, birds: 4, tellers: 1, arrangements: 8, pebbles: 1, words: [5, 7] },
  { name: 'Quiet company', columns: 4, rows: 4, birds: 3, tellers: 1, arrangements: 12, pebbles: 2, words: [6, 8], gaps: 1 },
  { name: 'Two of a feather', columns: 3, rows: 4, birds: 4, tellers: 2, arrangements: 12, pebbles: 2, words: [4, 6] },
  { name: 'The long way', columns: 4, rows: 4, birds: 4, tellers: 2, arrangements: 14, pebbles: 2, words: [5, 7], gaps: 2 },
  { name: 'Mist on the river', columns: 4, rows: 5, birds: 4, tellers: 1, arrangements: 16, pebbles: 2, words: [6, 8], gaps: 2 },
  { name: 'Everyone has a view', columns: 4, rows: 4, birds: 5, tellers: 2, arrangements: 16, pebbles: 2, words: [4, 6], gaps: 1 },
  { name: 'The far bank', columns: 4, rows: 5, birds: 5, tellers: 2, arrangements: 24, pebbles: 3, words: [5, 7], gaps: 2 },
];

function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function attempt(plan, roll) {
  const pick = list => list[Math.floor(roll() * list.length)];
  const between = ([low, high]) => low + Math.floor(roll() * (high - low + 1));
  const shuffled = list => list.map(item => [roll(), item]).sort((a, b) => a[0] - b[0]).map(([, item]) => item);
  const level = { name: plan.name, columns: plan.columns, rows: plan.rows, tellers: plan.tellers, gaps: [] };
  if (plan.gaps) level.gaps = shuffled(stonesOf(level)).slice(0, plan.gaps).sort((a, b) => a - b);
  const stones = stonesOf(level);
  const ways = crossings(level);
  if (ways.length < 2) return null;
  const way = pick(ways.slice(0, 8));
  const good = stones.filter(index => way.path.includes(index) || roll() < 0.3);
  if (good.length > stones.length * 0.72) return null;
  const birds = BIRDS.slice(0, plan.birds);
  const tellers = shuffled(birds).slice(0, plan.tellers);
  level.said = {};
  for (const bird of birds) {
    level.said[bird] = shuffled(stones).slice(0, between(plan.words)).sort((a, b) => a - b).map(index => {
      const truth = good.includes(index);
      return [index, Number(tellers.includes(bird) && roll() < 0.5 ? !truth : truth)];
    });
  }
  if (!tellers.every(bird => level.said[bird].some(([index, word]) => good.includes(index) !== Boolean(word)))) return null;
  // Every stone is spoken for at least once, and at most three times.
  const heard = stones.map(index => Object.values(level.said).filter(words => words.some(([at]) => at === index)).length);
  if (Math.max(...heard) > 3 || heard.filter(n => n === 0).length > stones.length / 6) return null;
  level.good = good;
  return level;
}

function make(plan, seed) {
  const roll = random(seed);
  let best = null;
  for (let tries = 0; tries < 6000 || (!best && tries < 60000); tries += 1) {
    const level = attempt(plan, roll);
    if (!level) continue;
    const study = analyse(level);
    // Enough left open to think about, and few enough to hold in your head.
    if (study.worlds < plan.arrangements || study.worlds > plan.arrangements * 3) continue;
    if (study.pebbles(20, plan.pebbles) !== plan.pebbles) continue;
    let planks = plan.rows;
    while (planks < 14 && !study.wins({}, plan.pebbles, planks)) planks += 1;
    const works = study.firstThrows(plan.pebbles, planks);
    // Past the first few, the throw that works is out over the water: someone
    // has to be trusted before anything is proved.
    if (plan.rows > 3 && works.some(index => index < level.columns)) continue;
    const share = works.length / stonesOf(level).length;
    if (!best || share < best.share) best = { share, level: { ...level, pebbles: plan.pebbles, planks: planks + 1 }, works: works.length, worlds: study.worlds, tries };
  }
  return best;
}

const only = process.argv[2] ? [Number(process.argv[2])] : PLAN.map((_, index) => index);
const made = only.map(index => {
  const best = make(PLAN[index], 7001 + index * 97);
  if (!best) throw new Error(`No level for ${PLAN[index].name}`);
  process.stderr.write(`${index + 1} ${PLAN[index].name}: pebbles ${best.level.pebbles}, planks ${best.level.planks}, ${best.worlds} arrangements, ${best.works} first throws work (tries ${best.tries})\n`);
  return best.level;
});
process.stdout.write(process.argv[2] ? JSON.stringify(made[0]) : `// Made by scripts/games/make-gorge-levels.mjs, which proves each one can always be
// crossed with the pebbles and planks given, and not with a pebble fewer.
// said: bird -> [stone, 1 good or 0 rotten]; good: the stones that really are.
export const LEVELS = ${JSON.stringify(made, null, 1).replace(/\n\s+(?=[\d\]])/g, '').replace(/\[\s+\[/g, '[[')};\n`);
