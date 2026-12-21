// `task`: rescue runs, and the stop hook's own review.
import fs from "node:fs";
import path from "node:path";

import { describeSandbox, describeWeb, ensureAgyAvailable } from "../lib/agy.mjs";
import { readStdinIfPiped } from "../lib/fs.mjs";
import { takeModelShorthand } from "../lib/model-spec.mjs";
import { GATE_JOB_CLASS, getConfig } from "../lib/state.mjs";

import {
  isHelpRequest,
  outputCommandResult,
  parseCommandInput,
  printUsage,
  resolveCommandCwd,
  resolveCommandWorkspace,
  resolveWaitBudgetMs
} from "./cli.mjs";
import { createCompanionJob, enqueueDetachedJob, runForegroundJob } from "./job-runner.mjs";
import { resolveModelChoice } from "./model-choice.mjs";
import { buildTaskRunMetadata, executeTaskRun } from "./runs.mjs";

function resolveSandbox(workspaceRoot) {
  return describeSandbox(getConfig(workspaceRoot)).enabled;
}

function resolveWeb(workspaceRoot) {
  return describeWeb(getConfig(workspaceRoot)).enabled;
}

function renderQueuedTaskLaunch(payload) {
  return `${payload.title} started in the background as ${payload.jobId}. Check /gemini:status ${payload.jobId} for progress.\n`;
}

function buildTaskJob(workspaceRoot, taskMetadata, { write = false, stopGate = false } = {}) {
  return createCompanionJob({
    prefix: stopGate ? "gate" : "task",
    kind: stopGate ? "stop-gate" : "task",
    title: taskMetadata.title,
    workspaceRoot,
    jobClass: stopGate ? GATE_JOB_CLASS : "task",
    summary: taskMetadata.summary,
    write
  });
}

function buildTaskRequest({ cwd, model, effort, notes = [], prompt, write, sandbox, web, resumeLast, jobId }) {
  return {
    cwd,
    model,
    effort,
    notes,
    prompt,
    write,
    sandbox,
    web,
    resumeLast,
    jobId
  };
}

async function readTaskPrompt(cwd, options, positionals) {
  if (options["prompt-file"]) {
    return fs.readFileSync(path.resolve(cwd, options["prompt-file"]), "utf8");
  }

  const positionalPrompt = positionals.join(" ");
  return positionalPrompt || readStdinIfPiped();
}

function requireTaskRequest(prompt, resumeLast) {
  if (!prompt && !resumeLast) {
    throw new Error("Provide a prompt, a prompt file, piped stdin, or use --resume-last.");
  }
}

export async function handleTask(argv) {
  const parsed = parseCommandInput(argv, {
    valueOptions: ["model", "effort", "cwd", "prompt-file", "wait-budget-ms"],
    booleanOptions: ["json", "write", "resume-last", "resume", "fresh", "background", "stop-gate"]
  });
  const { options } = parsed;
  const { spec, rest: positionals } = takeModelShorthand(parsed.positionals);
  if (isHelpRequest(positionals)) {
    printUsage("task");
    return;
  }

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const { model, effort, notes } = resolveModelChoice(cwd, options, spec);
  const prompt = await readTaskPrompt(cwd, options, positionals);

  const resumeLast = Boolean(options["resume-last"] || options.resume);
  const fresh = Boolean(options.fresh);
  if (resumeLast && fresh) {
    throw new Error("Choose either --resume/--resume-last or --fresh.");
  }
  const write = Boolean(options.write);
  // The stop hook's own review: it runs in this process, and never counts as the user's rescue.
  const stopGate = Boolean(options["stop-gate"]);
  if (stopGate && (write || resumeLast || options.background)) {
    throw new Error("--stop-gate runs a new read-only review in the foreground; it takes no --write, --resume, or --background.");
  }
  const sandbox = resolveSandbox(workspaceRoot);
  const web = resolveWeb(workspaceRoot);
  const taskMetadata = buildTaskRunMetadata({
    prompt,
    resumeLast,
    stopGate
  });

  if (options.background) {
    ensureAgyAvailable(cwd);
    requireTaskRequest(prompt, resumeLast);

    const job = buildTaskJob(workspaceRoot, taskMetadata, { write });
    const request = buildTaskRequest({
      cwd,
      model,
      effort,
      notes,
      prompt,
      write,
      sandbox,
      web,
      resumeLast,
      jobId: job.id
    });
    const { payload } = await enqueueDetachedJob(cwd, job, request);
    outputCommandResult(payload, renderQueuedTaskLaunch(payload), options.json);
    return;
  }

  const waitBudgetMs = resolveWaitBudgetMs(options["wait-budget-ms"]);
  const job = buildTaskJob(workspaceRoot, taskMetadata, { write, stopGate });
  if (!stopGate) {
    ensureAgyAvailable(cwd);
    requireTaskRequest(prompt, resumeLast);
  }
  await runForegroundJob(
    cwd,
    job,
    buildTaskRequest({ cwd, model, effort, notes, prompt, write, sandbox, web, resumeLast, jobId: job.id }),
    executeTaskRun,
    { json: options.json, inProcess: stopGate, waitBudgetMs }
  );
}
