import { fencedBlock } from "./markdown.mjs";

function severityRank(severity) {
  switch (severity.toLowerCase()) {
    case "critical":
      return 0;
    case "high":
      return 1;
    case "medium":
      return 2;
    default:
      return 3;
  }
}

function formatLineRange(finding) {
  if (!finding.line_start) {
    return "";
  }
  if (!finding.line_end || finding.line_end === finding.line_start) {
    return `:${finding.line_start}`;
  }
  return `:${finding.line_start}-${finding.line_end}`;
}

function validateReviewResultShape(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return "Expected a top-level JSON object.";
  }
  if (typeof data.verdict !== "string" || !data.verdict.trim()) {
    return "Missing string `verdict`.";
  }
  if (typeof data.summary !== "string" || !data.summary.trim()) {
    return "Missing string `summary`.";
  }
  if (!Array.isArray(data.findings)) {
    return "Missing array `findings`.";
  }
  if (!Array.isArray(data.next_steps)) {
    return "Missing array `next_steps`.";
  }
  return null;
}

function normalizeReviewFinding(finding, index) {
  const source = finding && typeof finding === "object" && !Array.isArray(finding) ? finding : {};
  const lineStart = Number.isInteger(source.line_start) && source.line_start > 0 ? source.line_start : null;
  const lineEnd =
    Number.isInteger(source.line_end) && source.line_end > 0 && (!lineStart || source.line_end >= lineStart)
      ? source.line_end
      : lineStart;

  return {
    severity: typeof source.severity === "string" && source.severity.trim() ? source.severity.trim() : "low",
    title: typeof source.title === "string" && source.title.trim() ? source.title.trim() : `Finding ${index + 1}`,
    body: typeof source.body === "string" && source.body.trim() ? source.body.trim() : "No details provided.",
    file: typeof source.file === "string" && source.file.trim() ? source.file.trim() : "unknown",
    line_start: lineStart,
    line_end: lineEnd,
    recommendation: typeof source.recommendation === "string" ? source.recommendation.trim() : ""
  };
}

/** Indents the lines after the first, so text with several lines stays inside its list item. */
function indentContinuation(text) {
  return text.replace(/\r?\n(?=[^\r\n])/g, "\n  ");
}

/** Titles, file names, and steps share their line with other text. */
function singleLine(text) {
  return text.replace(/\s*[\r\n]+\s*/g, " ");
}

function normalizeReviewResultData(data) {
  return {
    verdict: data.verdict.trim(),
    summary: data.summary.trim(),
    findings: data.findings.map((finding, index) => normalizeReviewFinding(finding, index)),
    next_steps: data.next_steps
      .filter((step) => typeof step === "string" && step.trim())
      .map((step) => step.trim())
  };
}

function isStructuredReviewStoredResult(storedJob) {
  const result = storedJob?.result;
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return false;
  }
  return (
    Object.prototype.hasOwnProperty.call(result, "result") ||
    Object.prototype.hasOwnProperty.call(result, "parseError")
  );
}

function formatJobLine(job) {
  const parts = [job.id, `${job.status || "unknown"}`];
  if (job.kindLabel) {
    parts.push(job.kindLabel);
  }
  if (job.title) {
    parts.push(job.title);
  }
  return parts.join(" | ");
}

function escapeMarkdownCell(value) {
  return String(value ?? "")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ")
    .trim();
}

export function formatResumeCommand(threadId) {
  if (!threadId) {
    return null;
  }
  return `agy --conversation ${threadId}`;
}

function formatJobResumeCommand(job) {
  return formatResumeCommand(job?.threadId);
}

function appendActiveJobsTable(lines, jobs) {
  lines.push("Active jobs:");
  lines.push("| Job | Kind | Status | Phase | Elapsed | Conversation ID | Summary | Actions |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const job of jobs) {
    const actions = [`/gemini:status ${job.id}`];
    if (job.status === "queued" || job.status === "running") {
      actions.push(`/gemini:cancel ${job.id}`);
    }
    lines.push(
      `| ${escapeMarkdownCell(job.id)} | ${escapeMarkdownCell(job.kindLabel)} | ${escapeMarkdownCell(job.status)} | ${escapeMarkdownCell(job.phase ?? "")} | ${escapeMarkdownCell(job.elapsed ?? "")} | ${escapeMarkdownCell(job.threadId ?? "")} | ${escapeMarkdownCell(job.summary ?? "")} | ${actions.map((action) => `\`${action}\``).join("<br>")} |`
    );
  }
}

function pushJobDetails(lines, job, options = {}) {
  lines.push(`- ${formatJobLine(job)}`);
  if (job.summary) {
    lines.push(`  Summary: ${job.summary}`);
  }
  if (job.phase) {
    lines.push(`  Phase: ${job.phase}`);
  }
  if (options.showElapsed && job.elapsed) {
    lines.push(`  Elapsed: ${job.elapsed}`);
  }
  if (options.showDuration && job.duration) {
    lines.push(`  Duration: ${job.duration}`);
  }
  if (job.threadId) {
    lines.push(`  Conversation ID: ${job.threadId}`);
  }
  const resumeCommand = formatJobResumeCommand(job);
  if (resumeCommand) {
    lines.push(`  Resume in Antigravity CLI: ${resumeCommand}`);
  }
  if (job.logFile && options.showLog) {
    lines.push(`  Log: ${job.logFile}`);
  }
  if ((job.status === "queued" || job.status === "running") && options.showResultHint) {
    lines.push(`  Wait for the result: /gemini:result ${job.id} --wait`);
  }
  if ((job.status === "queued" || job.status === "running") && options.showCancelHint) {
    lines.push(`  Cancel: /gemini:cancel ${job.id}`);
  }
  if (job.status !== "queued" && job.status !== "running" && options.showResultHint) {
    lines.push(`  Result: /gemini:result ${job.id}`);
  }
  if (job.status !== "queued" && job.status !== "running" && job.jobClass === "task" && job.write && options.showReviewHint) {
    lines.push("  Review changes: /gemini:review --wait");
    lines.push("  Stricter review: /gemini:adversarial-review --wait");
  }
  if (job.progressPreview?.length) {
    lines.push("  Progress:");
    for (const line of job.progressPreview) {
      lines.push(`    ${line}`);
    }
  }
}


function appendWarningsSection(lines, warnings) {
  if (!Array.isArray(warnings) || warnings.length === 0) {
    return;
  }

  lines.push("", "Gemini warnings:");
  for (const warning of warnings) {
    lines.push(`- ${warning}`);
  }
}

const MAX_BLOCKED_LINES = 10;

function firstSentence(text) {
  const normalized = String(text ?? "").trim().replace(/\s+/g, " ");
  const match = normalized.match(/^.*?[.!?](?=\s|$)/);
  const sentence = match ? match[0] : normalized;
  return sentence.length > 160 ? `${sentence.slice(0, 157)}...` : sentence;
}

/** Lists the tool calls the plugin's guard blocked, one line per distinct tool and reason. */
export function formatBlockedToolCalls(blockedToolCalls) {
  if (!Array.isArray(blockedToolCalls) || blockedToolCalls.length === 0) {
    return [];
  }
  const counts = new Map();
  for (const call of blockedToolCalls) {
    const line = `${call.toolName}: ${firstSentence(call.reason)}`;
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  const lines = [...counts].slice(0, MAX_BLOCKED_LINES).map(([line, count]) => `- ${line}${count > 1 ? ` (${count} times)` : ""}`);
  if (counts.size > MAX_BLOCKED_LINES) {
    lines.push(`- ...and ${counts.size - MAX_BLOCKED_LINES} more`);
  }
  return ["Blocked by the plugin's tool guard:", ...lines];
}

/** Formats agy's token usage, for example "45,251 tokens (43,680 input, 1,571 output)". */
export function formatUsage(usage) {
  if (!usage || typeof usage !== "object" || !Number.isFinite(usage.total_tokens)) {
    return null;
  }
  const number = (value) => Number(value).toLocaleString("en-US");
  const parts = [`${number(usage.input_tokens ?? 0)} input`, `${number(usage.output_tokens ?? 0)} output`];
  if (usage.thinking_tokens > 0) {
    parts.push(`${number(usage.thinking_tokens)} thinking`);
  }
  if (usage.cache_read_tokens > 0) {
    parts.push(`${number(usage.cache_read_tokens)} cached`);
  }
  return `${number(usage.total_tokens)} tokens (${parts.join(", ")})`;
}

const MAX_CHANGED_FILE_LINES = 30;

/** Lists the files git saw change during a write run. */
export function formatChangedFiles(changedFiles) {
  if (!Array.isArray(changedFiles) || changedFiles.length === 0) {
    return [];
  }
  const lines = changedFiles.slice(0, MAX_CHANGED_FILE_LINES).map((file) => `- ${file}`);
  if (changedFiles.length > MAX_CHANGED_FILE_LINES) {
    lines.push(`- ...and ${changedFiles.length - MAX_CHANGED_FILE_LINES} more`);
  }
  return ["Changed in the working tree during this run (from git):", ...lines];
}

function appendRunDetails(lines, meta = {}) {
  const changed = formatChangedFiles(meta.changedFiles);
  if (changed.length > 0) {
    lines.push("", ...changed);
  }
  const blocked = formatBlockedToolCalls(meta.blockedToolCalls);
  if (blocked.length > 0) {
    lines.push("", ...blocked);
  }
  const usage = formatUsage(meta.usage);
  if (usage) {
    lines.push("", `Usage: ${usage}`);
  }
}

function describeDefaultModel(report) {
  if (!report.defaultModel && !report.defaultEffort) {
    return "agy's own default";
  }
  return `${report.defaultModel ?? "agy's own default"}${report.defaultEffort ? `, effort ${report.defaultEffort}` : ""}`;
}

function describeReviewGate(report) {
  if (!report.reviewGateEnabled) {
    return "disabled";
  }
  const settings = [
    ...(report.reviewGateModel ? [`model ${report.reviewGateModel}`] : []),
    ...(report.reviewGateEffort ? [`effort ${report.reviewGateEffort}`] : [])
  ];
  return settings.length > 0 ? `enabled (${settings.join(", ")})` : "enabled";
}

function describeGuardStatus(guard) {
  if (!guard.enabled) {
    return guard.label;
  }
  if (guard.loaded === true) {
    return "on (verified)";
  }
  return guard.loaded === false ? "NOT LOADED by agy" : guard.label;
}

export function renderSetupReport(report) {
  const lines = [
    "# Gemini Setup",
    "",
    `Status: ${report.ready ? "ready" : report.agy.available && report.auth.verified === false ? "settings saved; sign-in not checked" : "needs attention"}`,
    "",
    "Checks:",
    `- node: ${report.node.detail}`,
    `- agy: ${report.agy.detail}`,
    `- auth: ${report.auth.detail}`,
    `- sandbox: ${report.sandbox.label}`,
    ...(report.web ? [`- web: ${report.web.label}`] : []),
    ...(report.guard ? [`- tool guard: ${describeGuardStatus(report.guard)}`] : []),
    ...(report.models?.length > 0 ? [`- models: ${report.models.join(", ")}`] : []),
    `- default model: ${describeDefaultModel(report)}`,
    `- review gate: ${describeReviewGate(report)}`,
    ""
  ];

  if (report.warnings?.length > 0) {
    lines.push("Warnings:");
    for (const warning of report.warnings) {
      lines.push(`- ${warning}`);
    }
    lines.push("");
  }

  if (report.actionsTaken.length > 0) {
    lines.push("Actions taken:");
    for (const action of report.actionsTaken) {
      lines.push(`- ${action}`);
    }
    lines.push("");
  }

  if (report.nextSteps.length > 0) {
    lines.push("Next steps:");
    for (const step of report.nextSteps) {
      lines.push(`- ${step}`);
    }
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderReviewResult(parsedResult, meta) {
  if (!parsedResult.parsed && meta.failureMessage) {
    const lines = [`# Gemini ${meta.reviewLabel}`, "", `Target: ${meta.targetLabel}`, "Gemini run failed.", "", meta.failureMessage];
    if (parsedResult.rawOutput) {
      lines.push("", "Partial output:", "", fencedBlock(parsedResult.rawOutput, "text"));
    }
    appendWarningsSection(lines, meta.warnings);
    appendRunDetails(lines, meta);
    return `${lines.join("\n").trimEnd()}\n`;
  }

  // A broken guard can also block agy's "finish" tool, and the answer then often fails to parse.
  const incompleteLines = meta.incomplete ? ["Verdict: incomplete", "", `WARNING: Do not rely on this review. ${meta.incomplete}`, ""] : [];

  if (!parsedResult.parsed) {
    const lines = [
      `# Gemini ${meta.reviewLabel}`,
      "",
      `Target: ${meta.targetLabel}`,
      ...incompleteLines,
      "Gemini did not return valid structured JSON.",
      "",
      `- Parse error: ${parsedResult.parseError}`
    ];

    if (parsedResult.rawOutput) {
      lines.push("", "Raw final message:", "", fencedBlock(parsedResult.rawOutput, "text"));
    }

    appendWarningsSection(lines, meta.warnings);
    appendRunDetails(lines, meta);

    return `${lines.join("\n").trimEnd()}\n`;
  }

  const validationError = validateReviewResultShape(parsedResult.parsed);
  if (validationError) {
    const lines = [
      `# Gemini ${meta.reviewLabel}`,
      "",
      `Target: ${meta.targetLabel}`,
      ...incompleteLines,
      "Gemini returned JSON with an unexpected review shape.",
      "",
      `- Validation error: ${validationError}`
    ];

    if (parsedResult.rawOutput) {
      lines.push("", "Raw final message:", "", fencedBlock(parsedResult.rawOutput, "text"));
    }

    appendWarningsSection(lines, meta.warnings);
    appendRunDetails(lines, meta);

    return `${lines.join("\n").trimEnd()}\n`;
  }

  const data = normalizeReviewResultData(parsedResult.parsed);
  const findings = [...data.findings].sort((left, right) => severityRank(left.severity) - severityRank(right.severity));
  const lines = [
    `# Gemini ${meta.reviewLabel}`,
    "",
    `Target: ${meta.targetLabel}`,
    `Verdict: ${meta.incomplete ? `incomplete (Gemini answered "${data.verdict}")` : data.verdict}`,
    ...(meta.incomplete ? ["", `WARNING: Do not rely on this verdict. ${meta.incomplete}`] : []),
    "",
    data.summary,
    ""
  ];

  if (findings.length === 0) {
    lines.push(meta.incomplete ? "No findings, but the review is incomplete." : "No material findings.");
  } else {
    lines.push("Findings:");
    for (const finding of findings) {
      const lineSuffix = formatLineRange(finding);
      lines.push(`- [${singleLine(finding.severity)}] ${singleLine(finding.title)} (${singleLine(finding.file)}${lineSuffix})`);
      lines.push(`  ${indentContinuation(finding.body)}`);
      if (finding.recommendation) {
        lines.push(`  Recommendation: ${indentContinuation(finding.recommendation)}`);
      }
    }
  }

  if (data.next_steps.length > 0) {
    lines.push("", "Next steps:");
    for (const step of data.next_steps) {
      lines.push(`- ${indentContinuation(step)}`);
    }
  }

  appendWarningsSection(lines, meta.warnings);
  appendRunDetails(lines, meta);

  return `${lines.join("\n").trimEnd()}\n`;
}

/** Goes first in a task's output, because readers may stop at the answer. */
function formatIncompleteNotice(incomplete) {
  return incomplete ? `WARNING: This run is incomplete. ${incomplete}\n\n` : "";
}

export function renderTaskResult(parsedResult, meta = {}) {
  const rawOutput = typeof parsedResult?.rawOutput === "string" ? parsedResult.rawOutput : "";
  const failureMessage = String(parsedResult?.failureMessage ?? "").trim();
  const warnings = Array.isArray(meta.warnings) && meta.warnings.length > 0 ? `\nWarnings:\n${meta.warnings.map((warning) => `- ${warning}`).join("\n")}\n` : "";
  const detailLines = [];
  appendRunDetails(detailLines, meta);
  const details = detailLines.length > 0 ? `${detailLines.join("\n")}\n` : "";
  const notice = formatIncompleteNotice(meta.incomplete);
  if (rawOutput) {
    const output = rawOutput.endsWith("\n") ? rawOutput : `${rawOutput}\n`;
    return `${notice}${failureMessage ? `${output}\nGemini run failed: ${failureMessage}\n` : output}${warnings}${details}`;
  }

  return `${notice}${failureMessage || "Gemini did not return a final message."}\n${warnings}${details}`;
}

export function renderStatusReport(report) {
  const lines = [
    "# Gemini Status",
    "",
    `Sandbox: ${report.sandbox.label}`,
    `Review gate: ${report.config.stopReviewGate ? "enabled" : "disabled"}`,
    ""
  ];

  if (report.running.length > 0) {
    appendActiveJobsTable(lines, report.running);
    lines.push("");
    lines.push("Live details:");
    for (const job of report.running) {
      pushJobDetails(lines, job, {
        showElapsed: true,
        showLog: true
      });
    }
    lines.push("");
  }

  if (report.latestFinished) {
    lines.push("Latest finished:");
    pushJobDetails(lines, report.latestFinished, {
      showDuration: true,
      showLog: report.latestFinished.status === "failed"
    });
    lines.push("");
  }

  if (report.recent.length > 0) {
    lines.push("Recent jobs:");
    for (const job of report.recent) {
      pushJobDetails(lines, job, {
        showDuration: true,
        showLog: job.status === "failed"
      });
    }
    lines.push("");
  } else if (report.running.length === 0 && !report.latestFinished) {
    lines.push("No jobs recorded yet.", "");
  }

  if (report.needsReview) {
    lines.push("The stop-time review gate is enabled.");
    lines.push("Ending the session will trigger a fresh Gemini review of the last turn and block if it finds issues.");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderJobStatusReport(job) {
  const lines = ["# Gemini Job Status", ""];
  pushJobDetails(lines, job, {
    showElapsed: job.status === "queued" || job.status === "running",
    showDuration: job.status !== "queued" && job.status !== "running",
    showLog: true,
    showCancelHint: true,
    showResultHint: true,
    showReviewHint: true
  });
  return `${lines.join("\n").trimEnd()}\n`;
}

function appendSessionFooter(output, threadId) {
  if (!threadId) {
    return output;
  }
  return `${output}\nConversation ID: ${threadId}\nResume in Antigravity CLI: ${formatResumeCommand(threadId)}\n`;
}

export function renderStoredJobResult(job, storedJob) {
  const threadId = storedJob?.threadId ?? job.threadId ?? null;
  if (isStructuredReviewStoredResult(storedJob) && storedJob?.rendered) {
    const output = storedJob.rendered.endsWith("\n") ? storedJob.rendered : `${storedJob.rendered}\n`;
    return appendSessionFooter(output, threadId);
  }

  const rawOutput =
    (typeof storedJob?.result?.rawOutput === "string" && storedJob.result.rawOutput) ||
    (typeof storedJob?.result?.gemini?.stdout === "string" && storedJob.result.gemini.stdout) ||
    "";
  if (rawOutput) {
    const output = rawOutput.endsWith("\n") ? rawOutput : `${rawOutput}\n`;
    return appendSessionFooter(`${formatIncompleteNotice(storedJob?.result?.incomplete)}${output}`, threadId);
  }

  if (storedJob?.rendered) {
    const output = storedJob.rendered.endsWith("\n") ? storedJob.rendered : `${storedJob.rendered}\n`;
    return appendSessionFooter(output, threadId);
  }

  const lines = [
    `# ${job.title ?? "Gemini Result"}`,
    "",
    `Job: ${job.id}`,
    `Status: ${job.status}`
  ];

  if (threadId) {
    lines.push(`Conversation ID: ${threadId}`);
    lines.push(`Resume in Antigravity CLI: ${formatResumeCommand(threadId)}`);
  }

  if (job.summary) {
    lines.push(`Summary: ${job.summary}`);
  }

  if (job.errorMessage) {
    lines.push("", job.errorMessage);
  } else if (storedJob?.errorMessage) {
    lines.push("", storedJob.errorMessage);
  } else {
    lines.push("", "No captured result payload was stored for this job.");
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderCancelReport(job, stopError = null) {
  const lines = [
    "# Gemini Cancel",
    "",
    `Cancelled ${job.id}.`,
    ""
  ];

  if (job.title) {
    lines.push(`- Title: ${job.title}`);
  }
  if (job.summary) {
    lines.push(`- Summary: ${job.summary}`);
  }
  if (stopError) {
    lines.push(`- This command could not stop the job's processes (${stopError}). The job's worker stops itself when it sees the cancellation, usually within a few seconds.`);
  }
  lines.push("- Check `/gemini:status` for the updated queue.");

  return `${lines.join("\n").trimEnd()}\n`;
}
