// What turns up in the basket each night of Doubtful Stew, from a seed, so an
// undo or a reload meets the same evening. What the pot carries and how supper
// turned out belong to the Caveat program, doubtful_stew.cav.
import { random } from './night-wood-random.js';

export const NIGHTS = 7;
export const POT = 5;
export const WORRIES = ['a', 'b', 'c'];

const GUESTS = [7, 9, 10, 11, 12, 13, 15];
const CANDLES = [1, 2, 2, 2, 2, 2, 2];

/** Doubts, each with what it turns out to be. `odds: 3` is right one time in three. */
const DOUBTS = [
  { tag: 'odd spots', say: 'It had odd spots on it.', fine: 'The spots were only mud.', bad: 'The spots were a warning. Bellyache all round.' },
  { tag: 'smells off', say: 'It smelled a bit off.', fine: 'That smell was the badger.', bad: 'It had turned. Everyone could tell by midnight.' },
  { tag: 'not ours', say: 'It may have been somebody’s dinner.', fine: 'Nobody came asking for it.', bad: 'The otters want their dinner back.' },
  { tag: 'by the bog', say: 'It was picked beside the bog.', fine: 'The bog water never reached it.', bad: 'Bog water. It tasted of boots.' },
  { tag: 'picked at dusk', say: 'It was picked too late to see well.', fine: 'It was just what it looked like.', bad: 'In daylight it is clearly not a parsnip.' },
  { tag: 'something moved', say: 'Something in it moved.', fine: 'It was only a leaf.', bad: 'It was not a leaf.' },
  { tag: 'very cheap', say: 'The stoat sold it to me very cheap.', fine: 'A fair stoat, for once.', bad: 'The stoat has left the wood.' },
];

const FOODS = {
  plain: ['Turnip', 'Oats', 'Leek', 'Crust', 'Chestnuts', 'Onion', 'Barley', 'Carrot'],
  odd: ['Brown caps', 'Pond cress', 'Hedge plums', 'Long root', 'Bog beans', 'Speckled eggs', 'Moss cakes', 'Sloes', 'Pale tuber', 'Wild garlic'],
};

/** Night `number`, from 1. `truth` is what each worry really is: 1 if it was right. */
export function makeNight(seed, number) {
  const roll = random(Math.imul(seed, 7919) + number * 104729);
  const between = (low, high) => low + Math.floor(roll() * (high - low + 1));
  const shuffled = list => list.map(item => [roll(), item]).sort((a, b) => a[0] - b[0]).map(([, item]) => item);
  const odds = shuffled([2, 3, 4]);
  const worries = shuffled(DOUBTS).slice(0, 3).map((doubt, index) => ({
    id: WORRIES[index], ...doubt, odds: odds[index], truth: Number(roll() < 1 / odds[index]),
  }));
  const plain = shuffled(FOODS.plain);
  const odd = shuffled(FOODS.odd);
  const finds = [];
  for (let i = 0; i < 3; i += 1) finds.push({ name: plain[i], food: between(2, 3), doubts: [] });
  // Every doubt is on at least one find of its own.
  for (const worry of worries) finds.push({ name: odd.pop(), food: between(3, 5), doubts: [worry.id] });
  finds.push({ name: odd.pop(), food: between(4, 6), doubts: [worries[between(0, 2)].id] });
  finds.push({ name: odd.pop(), food: between(6, 8), doubts: shuffled(WORRIES).slice(0, 2).sort() });
  return {
    number, guests: GUESTS[number - 1], candles: CANDLES[number - 1], worries,
    finds: shuffled(finds).map((find, index) => ({ id: `f${index + 1}`, ...find })),
  };
}
