import assert from "node:assert/strict";
import { test } from "node:test";
import { choices, propose, toAction } from "../../src/plan.ts";

const entry = (path, size = 1) => ({ name: path.split("\\").pop(), path, size, modified: 1000 });
const difference = (state) => ({
  relative: "x", state, leftDir: "C:\\l", rightDir: "C:\\r",
  left: state === "rightOnly" ? null : entry("C:\\l\\x"),
  right: state === "leftOnly" ? null : entry("C:\\r\\x", 2),
});
const STATES = ["leftOnly", "rightOnly", "newerLeft", "newerRight", "different", "mismatch", "unreadable"];
const proposals = (mode, mirror) => STATES.map((s) => propose(difference(s), mode, mirror));

test("what is proposed in each mode", () => {
  assert.deepEqual(proposals("both", false), ["toRight", "toLeft", "toRight", "toLeft", "skip", "skip", "skip"]);
  assert.deepEqual(proposals("toRight", false), ["toRight", "skip", "toRight", "skip", "toRight", "skip", "skip"]);
  assert.deepEqual(proposals("toRight", true), ["toRight", "deleteRight", "toRight", "toRight", "toRight", "skip", "skip"]);
  assert.deepEqual(proposals("toLeft", true), ["deleteLeft", "toLeft", "toLeft", "toLeft", "toLeft", "skip", "skip"]);
});

test("nothing is deleted unless the destination has to be identical", () => {
  for (const mode of ["both", "toRight", "toLeft"]) assert.ok(!proposals(mode, false).some((c) => c.startsWith("delete")));
});

test("only possible choices are proposed", () => {
  for (const state of STATES) {
    for (const mode of ["both", "toRight", "toLeft"]) {
      for (const mirror of [false, true]) assert.ok(choices(difference(state)).includes(propose(difference(state), mode, mirror)));
    }
  }
});

test("actions carry the version that was seen", () => {
  const bins = { left: false, right: true };
  assert.deepEqual(toAction(difference("newerLeft"), "toRight", bins), {
    op: "copy", source: "C:\\l\\x", dir: "C:\\r", name: "x", target: { size: 2, modified: 1000 },
  });
  assert.equal(toAction(difference("leftOnly"), "toRight", bins).target, null);
  assert.deepEqual(toAction(difference("rightOnly"), "deleteRight", bins), {
    op: "delete", path: "C:\\r\\x", seen: { size: 2, modified: 1000 }, permanent: true,
  });
  assert.equal(toAction(difference("different"), "skip", bins), null);
});
