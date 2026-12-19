import test from "node:test";
import assert from "node:assert/strict";

import { parseModelSpec, takeModelShorthand } from "../plugins/gemini/scripts/lib/model-spec.mjs";

test("model specs split into a model and an effort", () => {
  assert.deepEqual(parseModelSpec("neon:high"), { model: "neon", effort: "high" });
  assert.deepEqual(parseModelSpec("helium:high"), { model: "helium", effort: "high" });
  assert.deepEqual(parseModelSpec("gemini-4-neon:XHIGH"), { model: "gemini-4-neon", effort: "xhigh" });
  assert.deepEqual(parseModelSpec("gemini-helium:XHIGH"), { model: "gemini-helium", effort: "xhigh" });
  assert.deepEqual(parseModelSpec(":low"), { model: null, effort: "low" });
  assert.deepEqual(parseModelSpec("neon"), { model: "neon", effort: null });
  assert.deepEqual(parseModelSpec(undefined), { model: null, effort: null });
  assert.deepEqual(parseModelSpec("vendor:custom"), { model: "vendor:custom", effort: null });
  assert.throws(() => parseModelSpec("neon:hgih"), /Unsupported reasoning effort "hgih" in "neon:hgih"/);
  assert.throws(() => parseModelSpec("helium:hgih"), /Unsupported reasoning effort "hgih" in "helium:hgih"/);
  assert.throws(() => parseModelSpec("neon:"), /Unsupported reasoning effort/);
});

test("only a leading model shorthand is taken off free text", () => {
  for (const [first, spec] of [
    ["neon:high", { model: "neon", effort: "high" }],
    ["helium:high", { model: "helium", effort: "high" }],
    ["Flash:Low", { model: "Flash", effort: "low" }],
    [":xhigh", { model: null, effort: "xhigh" }],
    ["claude-opus-5-5:low", { model: "claude-opus-5-5", effort: "low" }]
  ]) {
    assert.deepEqual(takeModelShorthand([first, "fix", "it"]), { spec, rest: ["fix", "it"] });
  }
  for (const words of [["flash", "the", "firmware"], ["flash:", "the", "LED"], ["src:high", "priority"], [":q", "fails"], ["fix", "neon:high"], ["neon:high is broken"], []]) {
    assert.deepEqual(takeModelShorthand(words), { spec: null, rest: words });
  }
  assert.throws(() => takeModelShorthand(["neon:hgih", "fix"]), /Unsupported reasoning effort "hgih"/);
  assert.throws(() => takeModelShorthand(["helium:hgih", "fix"]), /Unsupported reasoning effort "hgih"/);
});
