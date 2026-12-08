// Run with Node >=22.18 (built-in TypeScript stripping; no TypeScript package).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Museum } from "./museum.ts";

type Step = {
  send?: Parameters<Museum["dispatch"]>[0]; payload?: Parameters<Museum["dispatch"]>[1];
  rejected?: string; repeat?: number; expect?: Record<string, unknown>;
};
type Scenarios = { scenarios: { id: string; steps: Step[] }[] };
const fixtures = JSON.parse(readFileSync(new URL("./museum.scenarios.json", import.meta.url), "utf8")) as Scenarios;

// Implements only the fixtures' expectation subset; arrays must have equal length.
function compare(actual: unknown, expected: unknown, path: string): void {
  if (expected && typeof expected === "object" && "$absent" in expected) {
    assert.equal(actual, undefined, path);
  } else if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), path);
    assert.equal(actual.length, expected.length, path);
    expected.forEach((value, i) => compare(actual[i], value, path + "/" + i));
  } else if (expected && typeof expected === "object") {
    assert.ok(actual && typeof actual === "object", path);
    for (const [key, value] of Object.entries(expected)) {
      compare((actual as Record<string, unknown>)[key], value, path + "/" + key);
    }
  } else {
    assert.deepEqual(actual, expected, path);
  }
}

for (const { id, steps } of fixtures.scenarios) {
  const museum = new Museum();
  for (const step of steps) {
    if (step.send) {
      for (let i = 0; i < (step.repeat ?? 1); i++) {
        const before = museum.snapshot();
        assert.equal(museum.dispatch(step.send, step.payload), step.rejected, id + " " + step.send);
        if (step.rejected !== undefined) assert.deepEqual(museum.snapshot(), before, id + " rolled back");
      }
    } else if (step.expect) {
      const snapshot = museum.snapshot();
      for (const [path, expected] of Object.entries(step.expect)) {
        const actual = path.slice(1).split("/").reduce<unknown>((value, component) =>
          (value as Record<string, unknown> | undefined)?.[component], snapshot);
        compare(actual, expected, id + " " + path);
      }
    } else throw new Error(id + ": unsupported fixture step");
  }
  console.log("PASS " + id);
}
console.log(fixtures.scenarios.length + " passed, 0 failed");
