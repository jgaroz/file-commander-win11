import assert from "node:assert/strict";
import { test } from "node:test";
import { blocks, compareLines } from "../../src/linediff.ts";

/** Every line appears once, in order, and `same` tells the truth. */
function verify(a, b) {
  const pairs = compareLines(a, b);
  assert.deepEqual(pairs.filter((p) => p.left !== null).map((p) => p.left), a.map((_, i) => i));
  assert.deepEqual(pairs.filter((p) => p.right !== null).map((p) => p.right), b.map((_, i) => i));
  for (const p of pairs) if (p.same) assert.equal(a[p.left], b[p.right]);
  return pairs;
}
const changes = (pairs) => pairs.reduce((n, p) => n + (p.same ? 0 : (p.left !== null) + (p.right !== null)), 0);

/** Fewest possible changes, by the slow and obvious method. */
function fewest(a, b) {
  const common = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      common[i][j] = a[i] === b[j] ? common[i + 1][j + 1] + 1 : Math.max(common[i + 1][j], common[i][j + 1]);
    }
  }
  return a.length + b.length - 2 * common[0][0];
}

test("simple cases", () => {
  assert.equal(changes(verify([], [])), 0);
  assert.equal(changes(verify(["a", "b"], ["a", "b"])), 0);
  assert.equal(changes(verify([], ["a"])), 1);
  const pairs = verify(["one", "two", "three"], ["one", "2", "three", "four"]);
  assert.deepEqual(pairs[1], { left: 1, right: 1, same: false });
  assert.deepEqual(blocks(pairs), [1, 3]);
});

test("random texts give the shortest comparison", () => {
  let seed = 7;
  const random = (n) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  for (let round = 0; round < 400; round++) {
    const text = () => Array.from({ length: random(25) }, () => "abcd"[random(4)]);
    const [a, b] = [text(), text()];
    assert.equal(changes(verify(a, b)), fewest(a, b), `${a.join("")} / ${b.join("")}`);
  }
});

test("large and very different texts finish quickly", () => {
  const a = Array.from({ length: 60_000 }, (_, i) => `line ${i}`);
  const b = a.map((line, i) => (i % 500 ? line : `changed ${i}`));
  const start = performance.now();
  assert.equal(changes(verify(a, b)), 240);
  verify(a, a.map((line) => `${line}!`));
  assert.ok(performance.now() - start < 5000);
});
