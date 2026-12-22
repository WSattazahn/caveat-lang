// Proves how few pebbles a gorge needs, whatever is really under the stones.
//
// The solver knows what a player knows: what each bird said, how many of them
// make things up (each of those is wrong at least once), and that there is a
// way across. It keeps every arrangement of good and rotten stones that fits,
// and looks for a plan that ends on a bridge which is safe in all of them.
import { neighbours, stonesOf, touchesFar, touchesNear } from '../../web/hearsay-gorge-rules.js';

const bit = index => 1 << index;

function combinations(items, size) {
  if (size === 0) return [[]];
  if (items.length < size) return [];
  const [first, ...rest] = items;
  return [...combinations(rest, size - 1).map(some => [first, ...some]), ...combinations(rest, size)];
}

/** Every simple way across, as stone lists, shortest first. */
export function crossings(level) {
  const found = [];
  const walk = (path, mask) => {
    const at = path.at(-1);
    if (touchesFar(at, level)) { found.push({ path: [...path], mask }); return; }
    for (const next of neighbours(at, level)) {
      // A way that brushes past itself is never shorter than one that does not.
      if (mask & bit(next) || touchesNear(next, level)) continue;
      if (neighbours(next, level).some(other => other !== at && mask & bit(other))) continue;
      path.push(next); walk(path, mask | bit(next)); path.pop();
    }
  };
  for (const start of stonesOf(level)) if (touchesNear(start, level)) walk([start], bit(start));
  return found.sort((a, b) => a.path.length - b.path.length);
}

/** Every arrangement that fits what the player is told, as bit masks of good stones. */
export function worldsOf(level) {
  const stones = stonesOf(level);
  const ways = crossings(level).map(way => way.mask);
  const worlds = new Set();
  for (const tellers of combinations(Object.keys(level.said), level.tellers)) {
    let fixed = 0, good = 0, clash = false;
    for (const [bird, words] of Object.entries(level.said)) {
      if (tellers.includes(bird)) continue;
      for (const [index, word] of words) {
        if (fixed & bit(index) && Boolean(good & bit(index)) !== Boolean(word)) clash = true;
        fixed |= bit(index);
        if (word) good |= bit(index);
      }
    }
    if (clash) continue;
    const free = stones.filter(index => !(fixed & bit(index)));
    for (let pick = 0; pick < 2 ** free.length; pick += 1) {
      let world = good;
      free.forEach((index, place) => { if (pick & bit(place)) world |= bit(index); });
      if (!tellers.every(bird => level.said[bird].some(([index, word]) => Boolean(world & bit(index)) !== Boolean(word)))) continue;
      if (!ways.some(way => (world & way) === way)) continue;
      worlds.add(world);
    }
  }
  return [...worlds];
}

export function analyse(level) {
  const stones = stonesOf(level);
  const ways = crossings(level);
  const words = Object.entries(level.said);
  const start = worldsOf(level);

  // The stones a plank can be laid on: proved good, or vouched for by a bird
  // no pebble has caught, and not proved rotten.
  function standing(proved) {
    let layable = 0;
    for (const [, said] of words) {
      if (said.some(([index, word]) => proved[index] !== undefined && proved[index] !== word)) continue;
      for (const [index, word] of said) if (word) layable |= bit(index);
    }
    for (const index of stones) {
      if (proved[index] === 1) layable |= bit(index);
      if (proved[index] === 0) layable &= ~bit(index);
    }
    return layable;
  }

  /** The fewest planks to stand beside each stone, with the stones they lie on. */
  function approaches(layable) {
    const best = new Map(stones.filter(index => touchesNear(index, level)).map(index => [index, 0]));
    const queue = [...best.keys()];
    for (const index of queue) {
      if (!(layable & bit(index))) continue;
      for (const next of neighbours(index, level)) {
        if (best.has(next)) continue;
        best.set(next, best.get(index) | bit(index));
        queue.push(next);
      }
    }
    return best;
  }
  const count = mask => { let n = 0; for (let m = mask; m; m &= m - 1) n += 1; return n; };

  const memo = new Map();
  function wins(proved, worlds, pebbles, planks) {
    const layable = standing(proved);
    const sure = worlds.reduce((all, world) => all & world, -1);
    if (ways.some(way => way.path.length <= planks && (way.mask & layable & sure) === way.mask)) return true;
    if (pebbles === 0) return false;
    const key = `${stones.map(index => proved[index] ?? '-').join('')}/${pebbles}/${planks}`;
    if (memo.has(key)) return memo.get(key);
    const result = throwsThatWork(proved, worlds, pebbles, planks, true).length > 0;
    memo.set(key, result);
    return result;
  }
  function throwsThatWork(proved, worlds, pebbles, planks, first = false) {
    const layable = standing(proved);
    const found = [];
    for (const [target, laid] of approaches(layable)) {
      if (proved[target] !== undefined || count(laid) > planks) continue;
      const works = [0, 1].every(truth => {
        const left = worlds.filter(world => Boolean(world & bit(target)) === Boolean(truth));
        if (left.length === 0) return true;
        const next = { ...proved, [target]: truth };
        const lost = count(laid & ~standing(next));
        return wins(next, left, pebbles - 1, planks - lost);
      });
      if (works) { found.push(target); if (first) return found; }
    }
    return found;
  }

  const fitting = proved => start.filter(world => Object.entries(proved).every(([index, truth]) => Boolean(world & bit(index)) === Boolean(truth)));

  return {
    worlds: start.length,
    /** The fewest pebbles that always suffice, up to `most`, or null. */
    pebbles(planks, most) {
      for (let n = 0; n <= most; n += 1) if (wins({}, start, n, planks)) return n;
      return null;
    },
    firstThrows: (pebbles, planks) => throwsThatWork({}, start, pebbles, planks),
    reachableFirst: () => approaches(standing({})).size,
    /** What to do next: `cross` a way that is safe for certain, or `throw` at a stone standing on `from`. */
    plan(proved, pebbles, planks) {
      const layable = standing(proved);
      const worlds = fitting(proved);
      const sure = worlds.reduce((all, world) => all & world, -1);
      const way = ways.find(({ path, mask }) => path.length <= planks && (mask & layable & sure) === mask);
      if (way) return { cross: way.path };
      if (pebbles === 0) return null;
      const [target] = throwsThatWork(proved, worlds, pebbles, planks, true);
      if (target === undefined) return null;
      const from = approaches(layable).get(target);
      return { throw: target, from: stones.filter(index => from & bit(index)) };
    },
  };
}
