import fs from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";

import { makeTempDir } from "./helpers.mjs";
import {
  clearQuotaRecord,
  describeReset,
  exhaustedGroups,
  findQuotaBlock,
  formatDelay,
  groupsWithQuota,
  modelFamilyName,
  parseResetDelay,
  parseUsageReport,
  quotaRecordFile,
  recordQuotaBlocks,
  releaseQuotaBlocks
} from "../plugins/gemini/scripts/lib/quota.mjs";

delete process.env.GEMINI_COMPANION_PLUGIN_DATA;

const NOW = Date.parse("2026-12-20T02:00:00Z");
const AGY = "/opt/agy";

// What `agy usage --json` printed on agy 1.6.1 with the weekly Gemini limit used up.
const USAGE = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          description: "Models within this group: Gemini Neon, Gemini Carbon, Gemini Helium, Gemini Hydrogen, Orchestrator (Neon), Orchestrator (Carbon)",
          buckets: [
            { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0, reset_time: "2026-12-20T05:30:28Z" },
            { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", disabled: true, remaining_fraction: 0.89 }
          ]
        },
        {
          name: "Claude and GPT models",
          description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
          buckets: [
            { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.77, reset_time: "2026-12-22T03:59:00Z" },
            { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.98, reset_time: "2026-12-20T04:35:25Z" }
          ]
        }
      ]
    }
  }
});

function tempEnv() {
  return { GEMINI_COMPANION_PLUGIN_DATA: makeTempDir() };
}

test("parseResetDelay reads agy's reset delay", () => {
  assert.equal(parseResetDelay("Individual quota reached. Resets in 3h23m1s."), (3 * 3600 + 23 * 60 + 1) * 1000);
  assert.equal(parseResetDelay("Resets in 165h42m31s"), (165 * 3600 + 42 * 60 + 31) * 1000);
  assert.equal(parseResetDelay("Resets in 2d"), 2 * 86_400_000);
  assert.equal(parseResetDelay("429 RESOURCE_EXHAUSTED: quota exceeded"), null);
});

test("parseUsageReport reads the groups and leaves out disabled limits", () => {
  const groups = parseUsageReport(USAGE);
  assert.deepEqual(
    groups?.map((group) => [group.name, group.models.length, group.buckets.length]),
    [
      ["Gemini Models", 6, 1],
      ["Claude and GPT models", 2, 2]
    ]
  );
  assert.equal(parseUsageReport("not json"), null);
  assert.equal(parseUsageReport('{"status":"SUCCESS"}'), null);
});

test("exhaustedGroups and groupsWithQuota split the groups", () => {
  const groups = parseUsageReport(USAGE) ?? [];
  assert.deepEqual(exhaustedGroups(groups), [
    {
      group: "Gemini Models",
      limit: "weekly limit",
      resetAt: "2026-12-20T05:30:28Z",
      families: ["Gemini Neon", "Gemini Carbon", "Gemini Helium", "Gemini Hydrogen", "Orchestrator (Neon)", "Orchestrator (Carbon)"]
    }
  ]);
  assert.deepEqual(groupsWithQuota(groups), ["Claude and GPT models"]);
});

test("modelFamilyName drops the effort, not other parentheses", () => {
  assert.equal(modelFamilyName("Gemini Neon (High)"), "Gemini Neon");
  assert.equal(modelFamilyName("Claude Sonnet 4.6 (Thinking)"), "Claude Sonnet 4.6");
  assert.equal(modelFamilyName("Orchestrator (Neon)"), "Orchestrator (Neon)");
});

test("a recorded block stops its models until the reset, and a success releases it", () => {
  const env = tempEnv();
  const block = { group: "Gemini Models", limit: "weekly limit", resetAt: "2026-12-20T05:30:28Z", models: ["gemini-4-neon", "gemini-helium"], includesDefault: true };
  recordQuotaBlocks(AGY, [block], { env, now: NOW });

  assert.equal(findQuotaBlock(AGY, "gemini-4-neon", { env, now: NOW })?.group, "Gemini Models");
  assert.equal(findQuotaBlock(AGY, null, { env, now: NOW })?.group, "Gemini Models");
  assert.equal(findQuotaBlock(AGY, "claude-sonnet-5-5", { env, now: NOW }), null);
  assert.equal(findQuotaBlock(AGY, "gemini-4-neon", { env, now: Date.parse("2026-12-20T05:31:00Z") }), null);
  assert.equal(findQuotaBlock("/other/agy", "gemini-4-neon", { env, now: NOW }), null);

  releaseQuotaBlocks(AGY, "gemini-helium", { env, now: NOW });
  assert.equal(findQuotaBlock(AGY, "gemini-4-neon", { env, now: NOW }), null);
  assert.equal(fs.existsSync(quotaRecordFile(AGY, env)), false);
});

test("a new block replaces the group's older one and drops expired ones", () => {
  const env = tempEnv();
  recordQuotaBlocks(AGY, [{ group: "Gemini Models", limit: "5h limit", resetAt: "2026-12-20T03:00:00Z", models: ["gemini-4-neon"], includesDefault: false }], { env, now: NOW });
  recordQuotaBlocks(AGY, [{ group: null, limit: null, resetAt: "2026-12-20T02:30:00Z", models: ["gemini-x"], includesDefault: false }], { env, now: NOW });
  recordQuotaBlocks(AGY, [{ group: "Gemini Models", limit: "weekly limit", resetAt: "2026-12-20T05:30:28Z", models: ["gemini-4-neon"], includesDefault: false }], {
    env,
    now: Date.parse("2026-12-20T02:45:00Z")
  });

  const record = JSON.parse(fs.readFileSync(quotaRecordFile(AGY, env), "utf8"));
  assert.deepEqual(
    record.blocks.map((block) => block.limit),
    ["weekly limit"]
  );
});

test("a default-model success keeps the group's models blocked", () => {
  const env = tempEnv();
  recordQuotaBlocks(AGY, [{ group: "Gemini Models", limit: "weekly limit", resetAt: "2026-12-20T05:30:28Z", models: ["gemini-4-neon"], includesDefault: true }], { env, now: NOW });
  releaseQuotaBlocks(AGY, null, { env, now: NOW });
  assert.equal(findQuotaBlock(AGY, null, { env, now: NOW }), null);
  assert.equal(findQuotaBlock(AGY, "gemini-4-neon", { env, now: NOW })?.recordedAt, "2026-12-20T02:00:00.000Z");
  clearQuotaRecord(AGY, env);
  assert.equal(findQuotaBlock(AGY, "gemini-4-neon", { env, now: NOW }), null);
});

test("a block lasts at most eight days", () => {
  const env = tempEnv();
  recordQuotaBlocks(AGY, [{ group: "g", limit: "l", resetAt: "9999-01-01T00:00:00Z", models: ["gemini-4-neon"], includesDefault: false }], { env, now: NOW });
  assert.equal(findQuotaBlock(AGY, "gemini-4-neon", { env, now: NOW })?.resetAt, "2026-12-28T02:00:00.000Z");
  assert.equal(findQuotaBlock(AGY, "gemini-4-neon", { env, now: Date.parse("2026-12-28T02:00:01Z") }), null);
});

test("a record someone else wrote cannot block runs for longer", () => {
  const env = tempEnv();
  recordQuotaBlocks(AGY, [{ group: "g", limit: "l", resetAt: "2026-12-20T05:30:28Z", models: ["gemini-4-neon"], includesDefault: false }], { env, now: NOW });
  const plant = (recordedAt) =>
    fs.writeFileSync(quotaRecordFile(AGY, env), JSON.stringify({ blocks: [{ group: "g", resetAt: "9999-01-01T00:00:00Z", recordedAt, models: ["gemini-4-neon"] }] }));

  plant("2026-12-20T02:00:00Z");
  assert.ok(findQuotaBlock(AGY, "gemini-4-neon", { env, now: NOW }));
  // Reading the record does not move the limit forward.
  assert.equal(findQuotaBlock(AGY, "gemini-4-neon", { env, now: Date.parse("2026-12-28T02:00:01Z") }), null);
  for (const recordedAt of [undefined, "soon", "9998-12-30T00:00:00Z"]) {
    plant(recordedAt);
    assert.equal(findQuotaBlock(AGY, "gemini-4-neon", { env, now: NOW }), null, String(recordedAt));
  }
});

test("a malformed record is ignored", () => {
  const env = tempEnv();
  const file = quotaRecordFile(AGY, env);
  recordQuotaBlocks(AGY, [{ group: "g", limit: "l", resetAt: "2026-12-20T05:30:28Z", models: ["gemini-4-neon"], includesDefault: false }], { env, now: NOW });
  fs.writeFileSync(file, "{not json");
  assert.equal(findQuotaBlock(AGY, "gemini-4-neon", { env, now: NOW }), null);
  fs.writeFileSync(file, JSON.stringify({ blocks: [{ resetAt: "soon", models: ["gemini-4-neon"] }, { resetAt: "2026-12-20T05:30:28Z", models: ["bad model; rm -rf"] }] }));
  assert.equal(findQuotaBlock(AGY, "gemini-4-neon", { env, now: NOW }), null);
  assert.equal(findQuotaBlock(AGY, "bad model; rm -rf", { env, now: NOW }), null);
});

test("describeReset gives the time and how long until it", () => {
  assert.equal(describeReset("2026-12-20T05:30:28Z", NOW), "2026-12-20T05:30:28Z (in 3h 31m)");
  assert.equal(formatDelay(1000), "1m");
  assert.equal(formatDelay(26 * 3_600_000), "1d 2h");
});
