import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const workflow = readFileSync(new URL("../../.github/workflows/fork-ci.yml", import.meta.url), "utf8");

test("fork CI keeps specialized upstream gates explicit", () => {
  for (const job of [
    "runner_static:",
    "runner_rust:",
    "runner_package:",
    "runner_vitest:",
    "serialized:",
    "runner_support:",
  ]) assert.match(workflow, new RegExp(`\\n  ${job}`));

  for (const command of [
    "pnpm --filter @paperclipai/paperclip-runner check:static",
    "pnpm --filter @paperclipai/paperclip-runner check:runner",
    "pnpm --filter @paperclipai/paperclip-runner test:typescript:vitest",
    "pnpm test:run:serialized",
    "node tests/runner-e2e/run-unit.mjs",
  ]) assert.ok(workflow.includes(command), `missing command: ${command}`);

  assert.match(workflow, /pnpm verify --full --no-cache/);
  assert.doesNotMatch(workflow, /full suite[\s\S]{0,120}required|complete coverage/i);
});
