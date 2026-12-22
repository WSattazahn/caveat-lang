// The shape of a gorge: which stones touch, what is within reach, and which
// way across to walk. The page and the level maker share it, so a level that
// is proved solvable is solvable by the rules the page plays. Who said what
// and what a plank rests on belong to the Caveat program, hearsay_gorge.cav.

/** Stones are numbered from the near bank, left to right: 0 is `s1`. */
export const stoneId = index => `s${index + 1}`;

export function neighbours(index, level) {
  const column = index % level.columns;
  const out = [];
  if (column > 0) out.push(index - 1);
  if (column < level.columns - 1) out.push(index + 1);
  if (index >= level.columns) out.push(index - level.columns);
  if (index + level.columns < level.columns * level.rows) out.push(index + level.columns);
  return out.filter(other => !level.gaps?.includes(other));
}

export const stonesOf = level => Array.from({ length: level.columns * level.rows }, (_, index) => index)
  .filter(index => !level.gaps?.includes(index));
export const touchesNear = (index, level) => index < level.columns;
export const touchesFar = (index, level) => index >= level.columns * (level.rows - 1);

/** Every stone you can stand beside: next to the near bank, or to a plank joined to it. */
export function withinReach(planks, level) {
  const joined = new Set();
  const queue = stonesOf(level).filter(index => touchesNear(index, level) && planks.has(index));
  while (queue.length) {
    const index = queue.pop();
    if (joined.has(index)) continue;
    joined.add(index);
    for (const next of neighbours(index, level)) if (planks.has(next) && !joined.has(next)) queue.push(next);
  }
  const reach = new Set(stonesOf(level).filter(index => touchesNear(index, level)));
  for (const index of joined) for (const next of neighbours(index, level)) reach.add(next);
  return { reach, joined };
}

/**
 * The way the mole walks: of all the ways across the planks, the one whose
 * weakest plank is strongest, and the shortest of those. Null with no way across.
 */
export function wayAcross(planks, strength, level) {
  const levels = [...new Set([...planks].map(strength))].sort((a, b) => b - a);
  for (const least of levels) {
    const usable = new Set([...planks].filter(index => strength(index) >= least));
    const from = new Map();
    const queue = stonesOf(level).filter(index => touchesNear(index, level) && usable.has(index));
    for (const index of queue) from.set(index, null);
    for (const index of queue) {
      if (touchesFar(index, level)) {
        const path = [];
        for (let at = index; at !== null; at = from.get(at)) path.unshift(at);
        return path;
      }
      for (const next of neighbours(index, level)) {
        if (usable.has(next) && !from.has(next)) { from.set(next, index); queue.push(next); }
      }
    }
  }
  return null;
}
