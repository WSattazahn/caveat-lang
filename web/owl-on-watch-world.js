// The wood of Owl on Watch: where the hedgehogs, the foxes and the owl's head
// are. It decides nothing about who may walk. That comes from the Caveat
// program, owl_on_watch.cav, through `walking`.
import { random } from './night-wood-random.js';

export const STEP = 1 / 16;
const TURN = 5.2;          // How fast the owl turns, in radians a second.
const DWELL = 1.25;        // How often a path is looked at again while the owl stares.
const NEAR = 0.12;         // How close a fox has to be, as a part of the path.
const FOX_PACE = 0.12;

/** `walk`: seconds a hedgehog needs. `dawn`: seconds in the night. */
export const NIGHTS = [
  { name: 'First watch', paths: 3, foxes: 1, homes: 4, walk: 9, dawn: 60 },
  { name: 'Leaf fall', paths: 4, foxes: 1, homes: 8, walk: 9, dawn: 65 },
  { name: 'Two shadows', paths: 5, foxes: 2, homes: 10, walk: 10, dawn: 75 },
  { name: 'Low moon', paths: 6, foxes: 2, homes: 12, walk: 10, dawn: 75 },
  { name: 'The long night', paths: 7, foxes: 3, homes: 14, walk: 10, dawn: 80 },
];
export const SCARES = 3;
export const REMEMBERS = 7;

export const angleOf = (path, paths) => (paths === 1 ? 0 : -1.25 + (2.5 * path) / (paths - 1));

export function createWorld(night, seed) {
  const roll = random(seed);
  const world = {
    night, roll, time: 0, homes: 0, target: Math.floor(night.paths / 2), facing: 0, looking: null,
    sampled: Array(night.paths).fill(-9), sight: Array(night.paths).fill(null),
    hogs: [], arrivals: [], foxes: [],
  };
  world.facing = angleOf(world.target, night.paths);
  const spots = Array.from({ length: night.paths }, (_, i) => i).sort(() => roll() - 0.5);
  for (const path of spots.slice(0, Math.min(night.paths - 1, night.homes))) world.hogs.push({ path, at: 0 });
  const gaps = Array.from({ length: night.paths + 1 }, (_, i) => i).sort(() => roll() - 0.5);
  // A fox is in a gap of the undergrowth (gap i is left of path i) or on a path.
  for (let i = 0; i < night.foxes; i += 1) world.foxes.push({ gap: gaps[i], path: null, at: 0.4, wait: 3 + i * 1.7 + roll() * 2, way: roll() < 0.5 ? -1 : 1 });
  return world;
}

/** The fox the owl would see on `path`, if there is one. */
export const foxOn = (world, path) => world.foxes.find(fox => fox.path === path) ?? null;

/**
 * Moves the wood on by one step. `walking(path)` says whether a hoot stands
 * there. Everything that happens goes to `tell` at once, so a fox seen in this
 * step stops the hedgehog before it takes another pace.
 */
export function stepWorld(world, walking, tell) {
  const { night, roll } = world;
  world.time += STEP;

  const aim = angleOf(world.target, night.paths);
  const turn = Math.max(-TURN * STEP, Math.min(TURN * STEP, aim - world.facing));
  world.facing += turn;
  world.looking = Math.abs(aim - world.facing) < 0.02 ? world.target : null;

  for (const fox of world.foxes) {
    fox.wait -= STEP;
    if (fox.path !== null) {
      const hog = world.hogs.find(each => each.path === fox.path && walking(each.path));
      if (hog) fox.at += Math.sign(hog.at - fox.at) * FOX_PACE * STEP;
      if (fox.wait <= 0) {
        fox.gap = fox.way > 0 ? fox.path + 1 : fox.path;
        fox.path = null;
        fox.wait = 2 + roll() * 2;
      }
    } else if (fox.wait <= 0) {
      if (fox.gap === 0) fox.way = 1;
      else if (fox.gap === night.paths) fox.way = -1;
      else if (roll() < 0.3) fox.way = -fox.way;
      const path = fox.way > 0 ? fox.gap : fox.gap - 1;
      if (foxOn(world, path)) { fox.wait = 0.6; fox.way = -fox.way; continue; }
      // It never steps out on top of a hedgehog.
      const hog = world.hogs.find(each => each.path === path);
      fox.path = path;
      fox.at = !hog ? 0.35 + roll() * 0.3 : hog.at < 0.45 ? hog.at + 0.42 : hog.at - 0.42;
      fox.wait = 2.6 + roll() * 2.6;
    }
  }

  const { looking } = world;
  if (looking !== null) {
    const sight = foxOn(world, looking) ? 'fox' : 'clear';
    if (sight !== world.sight[looking] || world.time - world.sampled[looking] >= DWELL) {
      world.sight[looking] = sight;
      world.sampled[looking] = world.time;
      tell({ event: 'look', path: looking, sight });
    }
  }

  for (const hog of world.hogs) {
    if (hog.flee > 0) { hog.flee -= STEP; hog.at = Math.max(0, hog.at - STEP * 0.9); continue; }
    if (!walking(hog.path)) continue;
    hog.at += STEP / night.walk;
    const fox = foxOn(world, hog.path);
    if (hog.at >= 1) {
      hog.home = true;
      world.homes += 1;
      world.arrivals.push(world.time + 1.2);
      tell({ event: 'home', path: hog.path });
    } else if (fox && Math.abs(fox.at - hog.at) < NEAR) {
      hog.flee = 1.2;
      fox.wait = Math.min(fox.wait, 1);
      tell({ event: 'scare', path: hog.path });
    }
  }
  world.hogs = world.hogs.filter(hog => !hog.home);

  // The next hedgehog turns up on an empty path, while any are still out.
  while (world.arrivals.length && world.arrivals[0] <= world.time) {
    world.arrivals.shift();
    if (world.homes + world.hogs.length >= night.homes) continue;
    const empty = Array.from({ length: night.paths }, (_, i) => i).filter(path => !world.hogs.some(hog => hog.path === path));
    if (empty.length) world.hogs.push({ path: empty[Math.floor(roll() * empty.length)], at: 0 });
  }
}
