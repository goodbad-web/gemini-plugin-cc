// `review` and `adversarial-review`.
import process from "node:process";

import { ensureAgyAvailable } from "../lib/agy.mjs";
import { takeModelShorthand } from "../lib/model-spec.mjs";
import { resolveReviewTarget } from "../lib/git.mjs";

import {
  isHelpRequest,
  outputResult,
  parseCommandInput,
  printUsage,
  resolveCommandCwd,
  resolveCommandWorkspace,
  resolveWaitBudgetMs
} from "./cli.mjs";
import { createCompanionJob, runForegroundJob } from "./job-runner.mjs";
import { resolveModelChoice } from "./model-choice.mjs";
import { executeReviewRun, validateNativeReviewRequest } from "./runs.mjs";

/**
 * Quotes a value so the slash command's argument splitter (`splitRawArgumentString`) reads it back
 * unchanged. Quotes there take no escapes, so a value with both quote characters gets backslashes.
 */
function quoteCommandArgument(value) {
  if (value === "") {
    return '""';
  }
  if (!/[\s'"\\]/.test(value)) {
    return value;
  }
  if (!value.includes('"')) {
    return `"${value}"`;
  }
  if (!value.includes("'")) {
    return `'${value}'`;
  }
  return value.replace(/['"\\ \t]/g, "\\$&");
}

/**
 * The `/gemini:adversarial-review` command that repeats a `/gemini:review` with focus text, with
 * the model, target, and `--wait` the user gave, so it can be run as it stands.
 */
function buildAdversarialRetryCommand(options, shorthand, focusTokens) {
  const parts = ["/gemini:adversarial-review"];
  if (shorthand) {
    parts.push(shorthand);
  }
  for (const key of ["base", "scope", "model", "effort"]) {
    if (options[key] != null) {
      parts.push(`--${key}`, quoteCommandArgument(String(options[key])));
    }
  }
  if (options.wait) {
    parts.push("--wait");
  }
  // Quote each focus word as the user grouped it; `--` keeps a word such as "--wait now" text.
  if (focusTokens.some((token) => token.startsWith("-"))) {
    parts.push("--");
  }
  parts.push(...focusTokens.map(quoteCommandArgument));
  return parts.join(" ");
}

function buildReviewJobMetadata(reviewName, target) {
  return {
    kind: reviewName === "Adversarial Review" ? "adversarial-review" : "review",
    title: reviewName === "Review" ? "Gemini Review" : `Gemini ${reviewName}`,
    summary: `${reviewName} ${target.label}`
  };
}

export async function handleReviewCommand(argv, config) {
  const parsed = parseCommandInput(argv, {
    valueOptions: ["base", "scope", "model", "effort", "cwd", "wait-budget-ms"],
    booleanOptions: ["json", "background", "wait", "in-process"]
  });
  const { options } = parsed;
  const { spec, rest: positionals } = takeModelShorthand(parsed.positionals);
  if (isHelpRequest(positionals)) {
    printUsage(config.reviewName === "Review" ? "review" : "adversarial-review");
    return;
  }

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const focusText = positionals.join(" ").trim();
  const target = resolveReviewTarget(cwd, {
    base: options.base,
    scope: options.scope
  });

  config.validateRequest?.(
    target,
    focusText,
    buildAdversarialRetryCommand(options, spec ? parsed.positionals[0] : null, positionals)
  );
  const waitBudgetMs = resolveWaitBudgetMs(options["wait-budget-ms"]);
  let modelChoice;
  try {
    modelChoice = resolveModelChoice(cwd, options, spec);
  } catch (error) {
    // A model shortcut asks agy for its models, which fails like a run does when agy is missing or
    // signed out. Argument errors, such as two models, stay plain errors.
    if (!options.json || failureKindOf(error) == null) {
      throw error;
    }
    outputReviewError(error);
    return;
  }
  const { model, effort, notes } = modelChoice;
  const metadata = buildReviewJobMetadata(config.reviewName, target);
  const job = createCompanionJob({
    prefix: "review",
    kind: metadata.kind,
    title: metadata.title,
    workspaceRoot,
    jobClass: "review",
    summary: metadata.summary
  });
  try {
    ensureAgyAvailable(cwd);
    await runForegroundJob(
      cwd,
      job,
      {
        cwd,
        base: options.base ?? null,
        scope: options.scope ?? null,
        model,
        effort,
        notes,
        focusText,
        reviewName: config.reviewName
      },
      executeReviewRun,
      { json: options.json, inProcess: options["in-process"], waitBudgetMs }
    );
  } catch (error) {
    if (!options.json) {
      throw error;
    }
    outputReviewError(error);
  }
}

/**
 * @param {unknown} error
 * @returns {string | null}
 */
function failureKindOf(error) {
  return error instanceof Error && "failureKind" in error && typeof error.failureKind === "string" ? error.failureKind : null;
}

/**
 * With `--json`, a review that could not run still prints JSON with a `failure`, so a script reads
 * one shape for every outcome: agy missing, a cancelled job, or a worker that failed before Gemini
 * answered.
 *
 * @param {unknown} error
 */
function outputReviewError(error) {
  const message = error instanceof Error ? error.message : String(error);
  const kind = failureKindOf(error) ?? "error";
  outputResult({ failure: { kind, message } }, true);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}

export async function handleReview(argv) {
  return handleReviewCommand(argv, {
    reviewName: "Review",
    validateRequest: validateNativeReviewRequest
  });
}
