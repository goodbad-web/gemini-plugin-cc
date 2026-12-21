// `setup`: checks agy, the sign-in, and the tool guard, and changes the plugin's settings.
import process from "node:process";

import {
  AGY_INSTALL_HINT,
  AGY_LOGIN_HINT,
  agySettingsPath,
  baseModelName,
  describeSandbox,
  describeWeb,
  findRiskyAllowRules,
  getAgyAuthStatus,
  getAgyAvailability,
  isModelShortcut,
  listAgyModels,
  resolveModelAlias,
  VERIFIED_AGY_VERSIONS
} from "../lib/agy.mjs";
import { describeGuard } from "../lib/agy-guard.mjs";
import { parseModelSpec } from "../lib/model-spec.mjs";
import { getCurrentSessionId } from "../lib/job-control.mjs";
import { binaryAvailable } from "../lib/process.mjs";
import { recordReviewBaseline } from "../lib/review-gate-state.mjs";
import { getConfig, getDefaultModel, setConfig, setDefaultModel } from "../lib/state.mjs";
import { resolveWorkspaceRoot } from "../lib/workspace.mjs";
import { renderSetupReport } from "../lib/render.mjs";

import { outputResult, parseCommandInput, resolveCommandCwd, resolveCommandWorkspace } from "./cli.mjs";
import { normalizeReasoningEffort } from "./model-choice.mjs";

/**
 * @param {{ verify?: boolean }} [options] `verify: false` skips the sign-in check, which sends
 * Gemini a prompt; setup skips it when a call only changes settings.
 */
async function buildSetupReport(cwd, actionsTaken = [], options = {}) {
  const verify = options.verify !== false;
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const nodeStatus = binaryAvailable("node", ["--version"], { cwd });
  const agyStatus = getAgyAvailability(cwd, { refresh: true });
  const config = getConfig(workspaceRoot);
  const sandbox = describeSandbox(config);
  const web = describeWeb(config);
  const authStatus = await getAgyAuthStatus(cwd, { verify });
  if (!verify && authStatus.available) {
    authStatus.detail = "not checked, because this call only changed settings; run `/gemini:setup` without options to check it";
  }
  // The sign-in check is a guarded run, so it also shows whether agy loaded the tool guard.
  const guard = { ...describeGuard(), loaded: authStatus.guardLoaded ?? null };

  const warnings = [];
  if (process.platform === "win32") {
    warnings.push(
      "Windows is not supported: the plugin's tool guard is off there, so read-only runs rely on agy's own permission checks and write runs have no commit or push guard."
    );
  }
  if (agyStatus.available && !VERIFIED_AGY_VERSIONS.includes(agyStatus.version)) {
    warnings.push(
      `agy ${agyStatus.version} has not been verified with this plugin version (verified: ${VERIFIED_AGY_VERSIONS.join(", ")}). It will probably work; if a command misbehaves, report it at https://github.com/azixxxxx/gemini-plugin-cc/issues.`
    );
  }
  if (guard.enabled && guard.loaded === false) {
    warnings.push(
      "agy did not load the plugin's tool guard during the sign-in check, so Gemini runs will stop at their first tool call. Update the plugin, or report your agy version at https://github.com/azixxxxx/gemini-plugin-cc/issues."
    );
  }
  const riskyRules = guard.enabled ? [] : findRiskyAllowRules();
  if (riskyRules.length > 0) {
    warnings.push(
      `${agySettingsPath()} allows ${riskyRules.join(", ")} without asking. Without the plugin's tool guard, headless agy applies these rules to read-only runs too, so reviews may edit files or run commands they cover; the plugin reports any file it sees changing.`
    );
  }

  let listedModels = [];
  // Listing models sends no prompt, so it also runs when the sign-in check was skipped.
  if (agyStatus.available && (authStatus.loggedIn || authStatus.verified === false)) {
    try {
      listedModels = listAgyModels(cwd);
    } catch {
      listedModels = [];
    }
  }
  const models = listedModels.map((model) => model.slug);

  const defaults = getDefaultModel();
  if (defaults.model && models.length > 0 && !isListedModel(defaults.model, listedModels)) {
    warnings.push(
      `agy does not list the default model "${defaults.model}" for this account, so runs that name no model will fail. Change it with \`/gemini:setup --default-model <model|default>\`.`
    );
  }

  if (models.length > 0 && !models.some((slug) => /^gemini-(?:4|helium)-/i.test(slug))) {
    warnings.push(
      "agy lists no Gemini 4 model (such as Neon, Helium, or Hydrogen) for this account, so `--model pro` and `--model flash` use older Pro and Flash models. Gemini 4 and Helium need a recent agy (`agy update`) and an account or plan that offers them."
    );
  }

  const nextSteps = [];
  if (!agyStatus.available) {
    nextSteps.push(agyStatus.tooOld ? "Update the Antigravity CLI with `agy update`." : AGY_INSTALL_HINT);
  } else if (!authStatus.loggedIn && authStatus.verified !== false) {
    nextSteps.push(authStatus.hint ?? AGY_LOGIN_HINT);
  }
  if (!config.stopReviewGate) {
    nextSteps.push("Optional: run `/gemini:setup --enable-review-gate` to require a fresh Gemini review before stop.");
  }

  return {
    ready: nodeStatus.available && agyStatus.available && authStatus.loggedIn && guard.loaded !== false,
    node: nodeStatus,
    agy: agyStatus,
    auth: authStatus,
    sandbox,
    web,
    guard,
    models,
    defaultModel: defaults.model,
    defaultEffort: defaults.effort,
    reviewGateEnabled: Boolean(config.stopReviewGate),
    reviewGateModel: config.reviewGateModel ?? null,
    reviewGateEffort: config.reviewGateEffort ?? null,
    warnings,
    actionsTaken,
    nextSteps
  };
}

/** True when a shortcut resolves, or when agy lists the name with or without its effort. */
function isListedModel(model, listedModels) {
  if (!isModelShortcut(model)) {
    return listedModels.some(({ slug }) => [slug, baseModelName(slug)].some((name) => name.toLowerCase() === model.toLowerCase()));
  }
  try {
    return Boolean(resolveModelAlias(model, listedModels));
  } catch {
    return false;
  }
}

export async function handleSetup(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd", "default-model", "review-gate-model", "review-gate-effort"],
    booleanOptions: ["json", "skip-check-on-change", "enable-review-gate", "disable-review-gate", "enable-sandbox", "disable-sandbox", "enable-web", "disable-web"]
  });

  if (options["enable-review-gate"] && options["disable-review-gate"]) {
    throw new Error("Choose either --enable-review-gate or --disable-review-gate.");
  }
  if (options["enable-sandbox"] && options["disable-sandbox"]) {
    throw new Error("Choose either --enable-sandbox or --disable-sandbox.");
  }
  if (options["enable-web"] && options["disable-web"]) {
    throw new Error("Choose either --enable-web or --disable-web.");
  }

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const actionsTaken = [];

  if (options["default-model"] !== undefined) {
    const raw = String(options["default-model"]).trim();
    const value = parseModelSpec(raw === "default" ? "" : raw);
    setDefaultModel(value);
    const flags = [...(value.model ? [`--model ${value.model}`] : []), ...(value.effort ? [`--effort ${value.effort}`] : [])];
    actionsTaken.push(
      flags.length > 0
        ? `Runs that name no model now use ${flags.join(" ")} in every repository.`
        : "Runs that name no model use agy's own default model in every repository."
    );
  }

  if (options["enable-review-gate"]) {
    const sessionId = getCurrentSessionId();
    if (sessionId && !getConfig(workspaceRoot).stopReviewGate) {
      recordReviewBaseline(cwd, workspaceRoot, sessionId);
    }
    setConfig(workspaceRoot, "stopReviewGate", true);
    actionsTaken.push(`Enabled the stop-time review gate for ${workspaceRoot}.`);
  } else if (options["disable-review-gate"]) {
    setConfig(workspaceRoot, "stopReviewGate", false);
    actionsTaken.push(`Disabled the stop-time review gate for ${workspaceRoot}.`);
  }

  if (options["enable-sandbox"]) {
    setConfig(workspaceRoot, "sandbox", true);
    actionsTaken.push(`Enabled the Gemini sandbox for ${workspaceRoot}.`);
  } else if (options["disable-sandbox"]) {
    setConfig(workspaceRoot, "sandbox", false);
    actionsTaken.push(`Disabled the Gemini sandbox for ${workspaceRoot}.`);
  }

  if (options["review-gate-model"] !== undefined) {
    const raw = String(options["review-gate-model"]).trim();
    const { model, effort } = parseModelSpec(raw === "default" ? "" : raw);
    setConfig(workspaceRoot, "reviewGateModel", model);
    actionsTaken.push(model ? `The review gate now uses --model ${model} in ${workspaceRoot}.` : `The review gate uses the default model in ${workspaceRoot}.`);
    // `flash:low` sets both, and a new model drops the old one's effort, which it may not accept. A
    // separate --review-gate-effort still wins.
    if (effort || getConfig(workspaceRoot).reviewGateEffort) {
      options["review-gate-effort"] ??= effort ?? "default";
    }
  }
  if (options["review-gate-effort"] !== undefined) {
    const raw = String(options["review-gate-effort"]).trim();
    const value = !raw || raw === "default" ? null : normalizeReasoningEffort(raw);
    setConfig(workspaceRoot, "reviewGateEffort", value);
    actionsTaken.push(value ? `The review gate now uses --effort ${value} in ${workspaceRoot}.` : `The review gate uses the default effort in ${workspaceRoot}.`);
  }

  if (options["enable-web"]) {
    setConfig(workspaceRoot, "web", true);
    actionsTaken.push(`Turned on web, browser, and MCP tools for write runs in ${workspaceRoot}.`);
  } else if (options["disable-web"]) {
    setConfig(workspaceRoot, "web", false);
    actionsTaken.push(`Turned off web, browser, and MCP tools for write runs in ${workspaceRoot}.`);
  }

  // `/gemini:setup` passes --skip-check-on-change. Without it the check always runs, so `ready` in
  // the --json output keeps its meaning for scripts.
  const verify = !(options["skip-check-on-change"] && actionsTaken.length > 0);
  const finalReport = await buildSetupReport(cwd, actionsTaken, { verify });
  outputResult(options.json ? finalReport : renderSetupReport(finalReport), options.json);
}
