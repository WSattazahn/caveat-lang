# Night Wood

Three small browser games on the [front page of the site](https://wsattazahn.github.io/caveat-lang/). They replaced the earlier demos in December 2026. They exist to test the language and to show what it does; they are not part of the package.

Each game's rules are one Caveat program, written for the [Caveat 2 defaults](../spec/caveat-defaults-0.1.md). The page draws, plays sounds and handles input. What was believed, what a choice rested on, and when it stopped standing are read back from the program's view.

| Game | What you do | What the program keeps |
| --- | --- | --- |
| [Hearsay Gorge](../game/hearsay_gorge.cav) | Lay planks on stones the birds call good, and prove a few with pebbles. | A plank is a decision on the word of the birds that vouched for its stone. One disproved word withdraws everything that bird said, and reopens only the planks with nobody left behind them. |
| [Doubtful Stew](../game/doubtful_stew.cav) | Cook for seven nights from food you are not sure of. | The pot carries every doubt of what is in it. Supper is an irreversible decision, and is refused until each doubt has been owned up to. In the morning it is resolved with the doubts that came true. |
| [Owl on Watch](../game/owl_on_watch.cav) | Look down one path at a time and hoot hedgehogs home. | A look goes stale after seven seconds. A hoot rests on the look behind it, and reopens when that goes stale or a fox is seen. |

## What each one leans on from 2.0

- **Routed rules cost nothing for the other members.** Hearsay Gorge has twenty stones and five birds, so most rules are about a stone the event does not name.
- **`min` rests on the value it returns.** The crossing is a decision on the weakest plank, and its grounds name that plank's vouchers and nobody else.
- **An irreversible decision answers for its whole lineage.** No doubt reaches the table without being named, including one the cook never put in the pot.
- **The view is reused between events.** Owl on Watch sends sixteen clock events a second.

## What the pages decide

The gorge page decides which stones are within reach and which way across the mole walks ([hearsay-gorge-rules.js](../web/hearsay-gorge-rules.js)). The stew page rolls each night's basket from a seed ([doubtful-stew-rules.js](../web/doubtful-stew-rules.js)). The owl page moves the hedgehogs, the foxes and the owl's head ([owl-on-watch-world.js](../web/owl-on-watch-world.js)).

The twelve gorges are made by [make-gorge-levels.mjs](../scripts/games/make-gorge-levels.mjs). Its [solver](../scripts/games/gorge-solver.mjs) knows only what a player knows, and proves that each gorge can always be crossed with the pebbles given and not with one fewer.

## Saves

Hearsay Gorge and Doubtful Stew save after every move, in the browser's local storage. A save opens only with the exact program that wrote it, so a change to a game's rules starts the current gorge or week over; finished gorges and best scores are kept beside the save and stay. Owl on Watch keeps only which nights are done.

Trail Rescue and The Last Beacon also saved to local storage. Those saves are left where they are, but no page on the site opens them any more.

## Checks

```sh
npm run test:night-wood         # caveat check, scenarios, every gorge against the solver, a week of suppers, simulated watches
npm run test:night-wood-pages   # plays all three in a browser; WATCHES=5 wins every night of Owl on Watch
```
