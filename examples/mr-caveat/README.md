# Is It Dark Out?

The program behind Mr. Caveat's vampire story, [A Vampire Asks: Is It Dark Out?](https://youtu.be/_3i8lUTt2J0) on YouTube. A vampire would like to go
out, and asks Mr. Caveat at the stage door whether it is dark. Mr. Caveat
says yes four times. Each yes rests on a look that has a caveat attached, and
each time that caveat comes true the decision to go out is reopened:

1. At noon his hat was over his eyes. The hat comes off; the sun reopens it.
2. A little later it was an eclipse. The eclipse ends; the sun reopens it.
3. After sunset there is a garlic festival tonight. The band marches by.
4. He reads out every caveat he has. That took all night; the sun comes up.

The screen still says "YES" at the end, and `caveat explain` shows what that
"YES" rests on: a list that has since been withdrawn.

| File | What it is |
| --- | --- |
| `is_it_dark_out.cav` | The program, exactly as it appears in the story. |
| `is_it_dark_out.events.jsonl` | The twelve events of the whole story, in order. |
| `is_it_dark_out.scenarios.json` | What must happen: no going out before anyone looks, each of the four tries and what reopened it, and no fifth try. |

Run it with the published package:

```
npx caveat-lang@2 explain is_it_dark_out.cav is_it_dark_out.events.jsonl
npx caveat-lang@2 test is_it_dark_out.scenarios.json
```

or, from the repository root, `npm run test:mr-caveat`.

`caveat check` warns that the rules for the four looks repeat each other
(C001) and suggests a `proc`. The program keeps them written out so that it
reads the same as the story.
