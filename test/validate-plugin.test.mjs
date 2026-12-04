import { test } from "node:test";
import assert from "node:assert/strict";
import { problems } from "../scripts/validate-plugin.mjs";

const binWarning = { path: "bin", message: "claude.ai refuses a plugin with files in its bin/ folder, though Claude Code loads it.", code: null };

test("validate-plugin: the bin/ folder warning is accepted", () => {
  assert.deepEqual(problems({ success: true, manifest: { errors: [], warnings: [] }, contents: [{ file: "bin", errors: [], warnings: [binWarning] }] }), []);
});

test("validate-plugin: any other warning or error still fails", () => {
  const r = { success: true, manifest: { file: "m", errors: [{ path: "name", message: "bad" }], warnings: [] }, contents: [{ file: "p", errors: [], warnings: [binWarning, { path: "x", message: "unknown field" }] }] };
  const out = problems(r);
  assert.equal(out.length, 2);
  assert.match(out[0], /^error m/);
  assert.match(out[1], /unknown field/);
});

test("validate-plugin: a failed report with nothing listed still fails", () => {
  assert.equal(problems({ success: false, manifest: { errors: [], warnings: [] }, contents: [] }).length, 1);
});
