/**
 * Remembers that agy's quota ran out, so later runs fail at once instead of starting agy.
 *
 * agy groups its models (all Gemini models share one group) and gives each group a weekly and a
 * 5-hour limit; `agy usage --json` reports what is left and when each limit resets. When a run hits
 * a limit, the plugin records which models' group ran out and until when, in a file per agy binary
 * in the plugin data folder. Until that time, runs with those models end with a quota failure
 * without starting agy. A successful run with one of those models, or the reset time passing,
 * removes the record.
 *
 * Several processes may update the record at once. Writes are atomic, and a lost update only
 * costs one extra agy start or one extra quick failure, so there is no lock.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { PLUGIN_DATA_ENV, resolveFallbackStateRoot, writeFileAtomic } from "./state.mjs";

const QUOTA_DIR_NAME = "quota";
const RECORD_VERSION = 1;
const MAX_TEXT = 200;
const MAX_MODELS = 64;
// No agy limit lasts longer than a week; a record that says otherwise was not written by the plugin.
const MAX_BLOCK_MS = 8 * 86_400_000;
// How far ahead of this process's clock the time of a record may be.
const MAX_CLOCK_SKEW_MS = 60_000;
const EFFORT_SUFFIX = /\s*\((?:low|medium|high|xhigh|max|thinking)\)\s*$/i;
const UNIT_MS = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };

/**
 * @typedef {{ name: string, models: string[], buckets: { name: string, window: string | null, remaining: number, resetAt: string | null }[] }} UsageGroup
 * @typedef {{ group: string | null, limit: string | null, resetAt: string, recordedAt?: string | null, models: string[], includesDefault: boolean }} QuotaBlock
 * @typedef {{ version: number, blocks: QuotaBlock[] }} QuotaRecord
 */

/** Reads agy's "Resets in 3h23m1s" as milliseconds, or null. */
export function parseResetDelay(text) {
  const match = /Resets in\s+((?:\d+\s*[dhms]\s*)+)/i.exec(String(text ?? ""));
  if (!match) {
    return null;
  }
  let total = 0;
  for (const [, amount, unit] of match[1].matchAll(/(\d+)\s*([dhms])/gi)) {
    total += Number(amount) * UNIT_MS[unit.toLowerCase()];
  }
  return total > 0 ? total : null;
}

/** Drops the effort agy appends to model names: "Gemini Neon (High)" is "Gemini Neon". */
export function modelFamilyName(displayName) {
  return String(displayName ?? "").replace(EFFORT_SUFFIX, "").trim();
}

/**
 * Parses `agy usage --json` into its model groups, or returns null when the output is not a usage report.
 * Disabled buckets (agy turns off the 5-hour limit while the weekly one is used up) are left out.
 * @returns {UsageGroup[] | null}
 */
export function parseUsageReport(text) {
  let report;
  try {
    report = JSON.parse(String(text ?? ""));
  } catch {
    return null;
  }
  const groups = report?.command?.data?.groups;
  if (!Array.isArray(groups)) {
    return null;
  }
  return groups
    .filter((group) => group && typeof group.name === "string")
    .map((group) => {
      const listed = typeof group.description === "string" ? group.description.replace(/^.*?:\s*/, "") : "";
      return {
        name: group.name,
        models: listed
          .split(",")
          .map((name) => name.trim())
          .filter(Boolean),
        buckets: (Array.isArray(group.buckets) ? group.buckets : [])
          .filter((bucket) => bucket && !bucket.disabled && typeof bucket.remaining_fraction === "number")
          .map((bucket) => ({
            name: typeof bucket.name === "string" ? bucket.name.replace(/\s+Remaining$/i, "") : "usage limit",
            window: typeof bucket.window === "string" ? bucket.window : null,
            remaining: bucket.remaining_fraction,
            resetAt: typeof bucket.reset_time === "string" && Number.isFinite(Date.parse(bucket.reset_time)) ? bucket.reset_time : null
          }))
      };
    });
}

/**
 * The groups whose limit ran out, each with the limit that frees up last.
 * @param {UsageGroup[]} groups
 * @returns {{ group: string, limit: string, resetAt: string, families: string[] }[]}
 */
export function exhaustedGroups(groups) {
  const result = [];
  for (const group of groups) {
    const empty = group.buckets.filter((bucket) => bucket.remaining <= 0 && bucket.resetAt);
    if (empty.length === 0) {
      continue;
    }
    const last = empty.reduce((latest, bucket) => (Date.parse(bucket.resetAt) > Date.parse(latest.resetAt) ? bucket : latest));
    result.push({ group: group.name, limit: last.name.toLowerCase(), resetAt: last.resetAt, families: group.models });
  }
  return result;
}

/** Names the groups that still have quota in every limit. */
export function groupsWithQuota(groups) {
  return groups.filter((group) => group.buckets.length > 0 && group.buckets.every((bucket) => bucket.remaining > 0)).map((group) => group.name);
}

function quotaRoot(env) {
  return path.join(env[PLUGIN_DATA_ENV] || resolveFallbackStateRoot(), QUOTA_DIR_NAME);
}

/** One record per agy binary: each install keeps its own sign-in, and tests their own fake agy. */
export function quotaRecordFile(agyPath, env = process.env) {
  const key = createHash("sha256").update(String(agyPath)).digest("hex").slice(0, 16);
  return path.join(quotaRoot(env), `${key}.json`);
}

function cleanText(value) {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, MAX_TEXT) : null;
}

/**
 * Keeps only well-formed blocks. The file lies in a folder other programs can write to (outside a
 * Claude Code session, the temp folder, which sandboxed commands can write), so a block can end
 * runs for at most MAX_BLOCK_MS after it was recorded, and one without a believable time of
 * recording is dropped.
 */
function sanitizeBlocks(blocks, now = Date.now()) {
  if (!Array.isArray(blocks)) {
    return [];
  }
  return blocks
    .filter(
      (block) =>
        block &&
        typeof block.resetAt === "string" &&
        Number.isFinite(Date.parse(block.resetAt)) &&
        typeof block.recordedAt === "string" &&
        Date.parse(block.recordedAt) <= now + MAX_CLOCK_SKEW_MS
    )
    .map((block) => ({
      group: cleanText(block.group),
      limit: cleanText(block.limit),
      resetAt: new Date(Math.min(Date.parse(block.resetAt), Date.parse(block.recordedAt) + MAX_BLOCK_MS)).toISOString(),
      recordedAt: cleanText(block.recordedAt),
      models: (Array.isArray(block.models) ? block.models : [])
        .filter((model) => typeof model === "string" && /^[a-z0-9][a-z0-9.@_-]*$/i.test(model))
        .slice(0, MAX_MODELS),
      includesDefault: block.includesDefault === true
    }));
}

/** @returns {QuotaRecord | null} */
export function readQuotaRecord(agyPath, env = process.env, now = Date.now()) {
  try {
    const record = JSON.parse(fs.readFileSync(quotaRecordFile(agyPath, env), "utf8"));
    return { version: RECORD_VERSION, blocks: sanitizeBlocks(record?.blocks, now) };
  } catch {
    return null;
  }
}

function writeQuotaRecord(agyPath, record, env) {
  const file = quotaRecordFile(agyPath, env);
  if (record.blocks.length === 0) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, `${JSON.stringify(record, null, 2)}\n`);
}

function blockApplies(block, model) {
  return model ? block.models.includes(model) : block.includesDefault;
}

/**
 * The block that stops a run with `model` (a slug without its effort, or null for agy's default model) at `now`.
 * @returns {QuotaBlock | null}
 */
export function findQuotaBlock(agyPath, model, { env = process.env, now = Date.now() } = {}) {
  const file = quotaRecordFile(agyPath, env);
  if (!fs.existsSync(file)) {
    return null;
  }
  const record = readQuotaRecord(agyPath, env, now);
  return record?.blocks.find((entry) => Date.parse(entry.resetAt) > now && blockApplies(entry, model)) ?? null;
}

/**
 * Adds blocks to the record, dropping expired ones and older blocks for the same group.
 * @param {QuotaBlock[]} blocks
 */
export function recordQuotaBlocks(agyPath, blocks, { env = process.env, now = Date.now() } = {}) {
  const recordedAt = new Date(now).toISOString();
  const added = sanitizeBlocks(
    blocks.map((block) => ({ ...block, recordedAt })),
    now
  );
  if (added.length === 0) {
    return;
  }
  const kept = (readQuotaRecord(agyPath, env, now)?.blocks ?? []).filter(
    (block) => Date.parse(block.resetAt) > now && !added.some((entry) => entry.group && entry.group === block.group)
  );
  writeQuotaRecord(agyPath, { version: RECORD_VERSION, blocks: [...kept, ...added] }, env);
}

/**
 * Updates the record after a successful run with `model`. A model's success lifts its group's block.
 * A run with agy's default model (null) only shows that the default model works, so the blocks stop
 * covering the default model but keep their models.
 */
export function releaseQuotaBlocks(agyPath, model, { env = process.env, now = Date.now() } = {}) {
  if (!fs.existsSync(quotaRecordFile(agyPath, env))) {
    return;
  }
  const record = readQuotaRecord(agyPath, env, now);
  if (!record) {
    return;
  }
  const blocks = record.blocks
    .filter((block) => Date.parse(block.resetAt) > now && !(model && block.models.includes(model)))
    .map((block) => (model ? block : { ...block, includesDefault: false }))
    .filter((block) => block.models.length > 0 || block.includesDefault);
  if (JSON.stringify(blocks) !== JSON.stringify(record.blocks)) {
    writeQuotaRecord(agyPath, { ...record, blocks }, env);
  }
}

/** Removes every block, after `/gemini:setup` saw agy answer. */
export function clearQuotaRecord(agyPath, env = process.env) {
  fs.rmSync(quotaRecordFile(agyPath, env), { force: true });
}

/** "3h 5m" for a delay in milliseconds. */
export function formatDelay(ms) {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  return [days ? `${days}d` : "", hours ? `${hours}h` : "", rest ? `${rest}m` : ""].filter(Boolean).join(" ");
}

/** "2026-12-20T05:30:28Z (in 3h 5m)" */
export function describeReset(resetAt, now = Date.now()) {
  const iso = new Date(Date.parse(resetAt)).toISOString().replace(/\.\d{3}Z$/, "Z");
  return `${iso} (in ${formatDelay(Date.parse(resetAt) - now)})`;
}
