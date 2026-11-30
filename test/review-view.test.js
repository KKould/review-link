import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const context = {};
context.globalThis = context;
vm.runInNewContext(readFileSync(new URL("../src/review-view.js", import.meta.url), "utf8"), context);
const { uniqueLabels, isFocusFile, viewedStats } = context.ReviewLinkView;
const label = (labels, path) => {
  const { dir, name } = labels.get(path);
  return dir + name;
};

test("labels keep parent/name and grow until no two files look the same", () => {
  const paths = [
    "src/query/functions/src/scalars/legacy/builtin.rs",
    "src/query/expression/src/legacy/builtin.rs",
    "src/query/a/src/lib.rs",
    "src/query/b/src/lib.rs",
    "src/lib.rs",
    "README.md",
    "src/query/service/src/physical_plans/physical_table_scan.rs",
  ];
  const labels = uniqueLabels(paths);
  assert.equal(label(labels, paths[0]), "…/scalars/legacy/builtin.rs");
  assert.equal(label(labels, paths[1]), "…/src/legacy/builtin.rs");
  assert.equal(label(labels, paths[2]), "…/a/src/lib.rs");
  assert.equal(label(labels, paths[3]), "…/b/src/lib.rs");
  assert.equal(label(labels, paths[4]), "src/lib.rs");
  assert.equal(label(labels, paths[5]), "README.md");
  assert.equal(label(labels, paths[6]), "…/physical_plans/physical_table_scan.rs");
  assert.equal(new Set(paths.map((path) => label(labels, path))).size, paths.length);
  assert.equal(labels.get(paths[6]).name, "physical_table_scan.rs");
});

test("viewed progress counts only files marked viewed", () => {
  const files = [{ path: "a" }, { path: "b" }, { path: "c" }];
  const viewed = new Map([
    ["a", true],
    ["b", false],
  ]);
  assert.deepEqual({ ...viewedStats(files, viewed) }, { done: 1, total: 3 });
  assert.deepEqual({ ...viewedStats([], viewed) }, { done: 0, total: 0 });
});

test("a person's files: they lead it or hold at least 20%", () => {
  const file = { shares: [{ login: "lead", share: 0.6 }, { login: "big", share: 0.25 }, { login: "small", share: 0.1 }] };
  assert.equal(isFocusFile(file, "lead"), true);
  assert.equal(isFocusFile(file, "big"), true);
  assert.equal(isFocusFile(file, "small"), false);
  assert.equal(isFocusFile({ shares: [] }, "lead"), false);
});
