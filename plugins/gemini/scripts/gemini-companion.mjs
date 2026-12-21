#!/usr/bin/env node

// The plugin's command line: one subcommand per slash command, and internal ones for the hooks
// and the detached worker. The subcommands live in companion/.
import process from "node:process";

import { normalizeArgv, printUsage } from "./companion/cli.mjs";
import { handleCancel, handleResult, handleStatus, handleTaskResumeCandidate } from "./companion/jobs.mjs";
import { handleReview, handleReviewCommand } from "./companion/review.mjs";
import { handleSetup } from "./companion/setup.mjs";
import { handleTask } from "./companion/task.mjs";
import { handleTaskWorker } from "./companion/worker.mjs";

async function main() {
  const [subcommand, ...argv] = process.argv.slice(2);
  if (!subcommand || subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
    printUsage();
    return;
  }
  // These commands take no free text, so `--help` anywhere is a help request. It must never reach
  // the handler: `cancel "<id> --help"` would otherwise cancel the job.
  if (["setup", "status", "result", "cancel", "task-resume-candidate"].includes(subcommand)) {
    if (normalizeArgv(argv).some((token) => token === "--help" || token === "-h")) {
      printUsage(subcommand);
      return;
    }
  }

  switch (subcommand) {
    case "setup":
      await handleSetup(argv);
      break;
    case "review":
      await handleReview(argv);
      break;
    case "adversarial-review":
      await handleReviewCommand(argv, {
        reviewName: "Adversarial Review"
      });
      break;
    case "task":
      await handleTask(argv);
      break;
    case "task-worker":
      await handleTaskWorker(argv);
      break;
    case "status":
      await handleStatus(argv);
      break;
    case "result":
      await handleResult(argv);
      break;
    case "task-resume-candidate":
      handleTaskResumeCandidate(argv);
      break;
    case "cancel":
      await handleCancel(argv);
      break;
    default:
      throw new Error(`Unknown subcommand: ${subcommand}`);
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
