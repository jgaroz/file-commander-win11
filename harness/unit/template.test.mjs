import assert from "node:assert/strict";
import { test } from "node:test";
import { newName, problems } from "../../src/template.ts";

const RULES = {
  name: "[N]", ext: "[E]", find: "", replace: "", regex: false, matchCase: false,
  letters: "same", start: 1, step: 1, digits: 1,
};
const item = (name, extra = {}) => ({ name, isDir: false, modified: new Date(2024, 1, 29, 7, 5, 9).getTime(), parent: "Trip", ...extra });
const rename = (name, rules, index = 0, extra) => newName(item(name, extra), index, { ...RULES, ...rules });

test("without rules nothing changes", () => {
  for (const name of ["a.txt", "no extension", ".hidden", "two.dots.tar", "año [N] [C].txt"]) assert.equal(rename(name, {}), name);
  assert.equal(rename("v1.2", {}, 0, { isDir: true }), "v1.2");
});

test("masks", () => {
  assert.equal(rename("photo.JPG", { name: "[P] [C]", digits: 3, start: 5, step: 10 }, 2), "Trip 025.JPG");
  assert.equal(rename("photo.jpg", { name: "[D]_[T]" }), "2024-02-29_07.05.09.jpg");
  assert.equal(rename("abcdef.txt", { name: "[N2-3]-[N5-]-[N1]-[N99]" }), "bc-ef-a-.txt");
  assert.equal(rename("😀bc.txt", { name: "[N1-2]" }), "😀b.txt");
  assert.equal(rename("a.txt", { name: "[X][N" }), "[X][N.txt");
  assert.equal(rename("a.txt", { ext: "" }), "a");
  assert.equal(rename("a.txt", { name: "[D][N]" }, 0, { modified: 0 }), "a.txt");
});

test("find and replace", () => {
  assert.equal(rename("IMG_01 (1).jpg", { find: "(1)", replace: "$&" }), "IMG_01 $&.jpg");
  assert.equal(rename("Foto foto.jpg", { find: "foto", replace: "x" }), "x x.jpg");
  assert.equal(rename("Foto foto.jpg", { find: "foto", replace: "x", matchCase: true }), "Foto x.jpg");
  assert.equal(rename("2024-12.txt", { find: "(\\d+)-(\\d+)", replace: "$2-$1", regex: true }), "12-2024.txt");
  assert.throws(() => rename("a", { find: "(", regex: true }));
});

test("letters", () => {
  assert.equal(rename("éCOLE de l'été.JPG", { letters: "words" }), "École De L'été.jpg");
  assert.equal(rename("MY FILE.TXT", { letters: "first" }), "My file.txt");
  assert.equal(rename("my file.txt", { letters: "upper" }), "MY FILE.TXT");
});

test("problems are found before renaming", () => {
  const found = problems(["a", "b", "c", "d", "e", "f"], ["b", "a", "x", "X", "Taken", "co:n"], ["a", "b", "c", "d", "e", "f", "taken"]);
  assert.deepEqual(found, [null, null, "repeated", "repeated", "taken", "invalid"]);
  assert.deepEqual(problems(["a", "b", "c", "d"], ["", "nul.txt", "end.", "ok"], ["a", "b", "c", "d"]), ["empty", "invalid", "invalid", null]);
  // Changing only the case of a name is allowed.
  assert.deepEqual(problems(["a"], ["A"], ["a"]), [null]);
});
