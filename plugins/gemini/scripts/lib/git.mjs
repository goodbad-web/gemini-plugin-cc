import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { isProbablyText } from "./fs.mjs";
import { fencedBlock } from "./markdown.mjs";
import { formatCommandFailure, runCommand, runCommandChecked } from "./process.mjs";

const MAX_UNTRACKED_BYTES = 64 * 1024;
// Read-only Gemini runs cannot call git themselves, so review context always carries the
// diff. Above this budget the diff is cut at a file boundary and omitted files are listed.
const DEFAULT_INLINE_DIFF_MAX_BYTES = 1024 * 1024;
const SUBMODULE_MODE = "160000";
// agy's model can view files but cannot list folders or search, so read-only runs get a file list.
const REPOSITORY_FILE_LIST_MAX_BYTES = 32 * 1024;
// Caps for review-context sections that grow with the number of files, such as a repository with
// an unignored node_modules: without them the prompt can exceed the model's input limit.
const GIT_STATUS_MAX_BYTES = 64 * 1024;
const OMITTED_FILE_LIST_MAX_BYTES = 16 * 1024;
const COMMIT_LOG_MAX_BYTES = 64 * 1024;
const COMMIT_SUBJECT_MAX_CHARS = 300;
const DIFF_STAT_MAX_BYTES = 64 * 1024;

// Settings of the user or the repository that would change what these commands print or run.
const GIT_CONFIG_ARGS = [
  // Print non-ASCII paths as they are, so Gemini can open them; git would show "caf\303\251.js".
  "-c",
  "core.quotePath=false",
  // "always" would put color codes into the output that is parsed and sent to Gemini.
  "-c",
  "color.ui=false",
  "-c",
  "color.diff=false",
  "-c",
  "color.status=false",
  // May name a command that git runs on every status and diff.
  "-c",
  "core.fsmonitor=false"
];

// Status, file lists, logs and stats of a large tree can outgrow spawnSync's documented 1 MiB
// default. Set the limit here rather than rely on runCommand passing `maxBuffer: undefined`, which
// Node happens to treat as unlimited.
const GIT_MAX_BUFFER_BYTES = 256 * 1024 * 1024;

// Git is directly executable on Windows. Repository-derived arguments must never pass through a shell.
function git(cwd, args, options = {}) {
  return runCommand("git", [...GIT_CONFIG_ARGS, ...args], { cwd, maxBuffer: GIT_MAX_BUFFER_BYTES, ...options, shell: false });
}

function gitChecked(cwd, args, options = {}) {
  return runCommandChecked("git", [...GIT_CONFIG_ARGS, ...args], { cwd, maxBuffer: GIT_MAX_BUFFER_BYTES, ...options, shell: false });
}

// NUL-separated output keeps file names raw; without -z git quotes names such as "caf\303\251.js".
function listFilesZ(cwd, args) {
  return String(gitChecked(cwd, [...args, "-z"]).stdout).split("\0").filter(Boolean);
}

function listUniqueFiles(...groups) {
  return [...new Set(groups.flat().filter(Boolean))].sort();
}

function normalizeMaxInlineDiffBytes(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_INLINE_DIFF_MAX_BYTES;
  }
  return Math.floor(parsed);
}

function readGitOutputWithinBudget(cwd, args, budgetBytes) {
  const result = git(cwd, args, { maxBuffer: budgetBytes + 1 });
  const errorCode = result.error && "code" in result.error ? result.error.code : null;
  if (result.error && errorCode !== "ENOBUFS") {
    throw result.error;
  }
  if (!result.error && result.status !== 0) {
    throw new Error(formatCommandFailure(result));
  }
  const text = result.stdout ?? "";
  return {
    text,
    overflowed: errorCode === "ENOBUFS" || Buffer.byteLength(text, "utf8") > budgetBytes
  };
}

function truncateUtf8(text, maxBytes) {
  const buffer = Buffer.from(text, "utf8");
  if (buffer.length <= maxBytes) {
    return text;
  }
  // Drop a trailing partial multi-byte sequence.
  return buffer.subarray(0, maxBytes).toString("utf8").replace(/�$/, "");
}

/** The options of every diff the plugin reads, for a repository at `folder` ("" or "path/"). */
function diffOptions(folder = "") {
  // The prefixes are named because diff.noprefix and diff.mnemonicPrefix would change the headers
  // that isHeaderOf reads. For --submodule, see readSubmoduleDiffs.
  return ["--no-ext-diff", "--no-textconv", "--submodule=short", `--src-prefix=a/${folder}`, `--dst-prefix=b/${folder}`];
}

/** The id of the tree without files, to compare with where there is no commit. */
function emptyTree(cwd) {
  return gitChecked(cwd, ["hash-object", "-t", "tree", "--stdin"], { input: "" }).stdout.trim();
}

function isFolder(file) {
  try {
    return fs.lstatSync(file).isDirectory();
  } catch {
    return false;
  }
}

/** Whether a submodule has its repository, and no symlink on its path, which could lead elsewhere. */
function isCheckedOut(directory) {
  try {
    return fs.realpathSync(directory) === directory && fs.existsSync(path.join(directory, ".git"));
  } catch {
    return false;
  }
}

function hasCommit(cwd, id) {
  const result = git(cwd, ["cat-file", "-e", `${id}^{commit}`]);
  return !result.error && result.status === 0;
}

/**
 * The submodules among `files` that `git diff <revisions>` reports, each with its folder and the
 * revisions of its own diff, or null for one that is not checked out.
 * @returns {{ file: string, directory: string, revisions: string[] | null }[]}
 */
function listChangedSubmodules(cwd, revisions, files) {
  const root = fs.realpathSync(cwd);
  // Only a submodule is a folder. Without any, the diff below is not needed.
  const folders = new Set(files.filter((file) => isFolder(path.join(root, file))));
  if (folders.size === 0) {
    return [];
  }
  const fields = String(gitChecked(cwd, ["diff", "--raw", "-z", "--no-abbrev", "--no-renames", ...revisions, "--"]).stdout).split("\0");
  // Each entry is ":<old mode> <new mode> <old id> <new id> <status>", then the path.
  const entries = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const [oldMode, newMode, oldId, newId, status] = fields[index].slice(1).split(" ");
    entries.push({ file: fields[index + 1], oldId: oldMode === SUBMODULE_MODE ? oldId : null, newId: newMode === SUBMODULE_MODE ? newId : null, status });
  }
  const removedIds = entries.filter(({ oldId, newId }) => oldId && !newId).map(({ oldId }) => oldId);
  // With one revision or none, git compares with the working tree.
  const withWorkingTree = revisions.length < 2 && !revisions.includes("--cached");

  return entries
    .filter(({ file, newId, status }) => folders.has(file) && newId && status !== "U")
    .map(({ file, oldId, newId }) => {
      const directory = path.join(root, file);
      if (!isCheckedOut(directory)) {
        return { file, directory, revisions: null };
      }
      // A renamed submodule shows up as a new one next to a removed one with the same commits.
      const from = oldId ?? removedIds.find((id) => id === newId) ?? removedIds.find((id) => hasCommit(directory, id)) ?? emptyTree(cwd);
      return { file, directory, revisions: withWorkingTree ? [from] : [from, newId] };
    });
}

/**
 * Reads the diffs inside the changed submodules among `files`, within a budget. `--submodule=diff`
 * would do the same, but it starts a `git diff` of its own in each submodule, which runs external
 * diff programs and text converters whatever the options say. Returns the text, the submodules whose
 * diff is missing or cut short for the budget (`omitted`), and those that are there in full (`shown`).
 */
function readSubmoduleDiffs(cwd, revisions, files, budgetBytes, options = {}) {
  const { folder = "", extraOptions = [] } = options;
  const omitted = [];
  const shown = [];
  let text = "";
  for (const { file, directory, revisions: own } of listChangedSubmodules(cwd, revisions, files)) {
    const budget = budgetBytes - Buffer.byteLength(text, "utf8");
    if (budget <= 0) {
      omitted.push(file);
      continue;
    }
    const inner = `${folder}${file}/`;
    try {
      if (!own) {
        throw new Error("The submodule is not checked out.");
      }
      const diff = readGitOutputWithinBudget(directory, ["diff", ...diffOptions(inner), ...extraOptions, ...own], budget);
      text += diff.overflowed ? `${truncateUtf8(diff.text, budget)}\n` : diff.text;
      const nestedFiles = listFilesZ(directory, ["diff", "--name-only", ...own]);
      const nested = readSubmoduleDiffs(directory, own, nestedFiles, budgetBytes - Buffer.byteLength(text, "utf8"), { folder: inner, extraOptions });
      text += nested.text;
      if (diff.overflowed || nested.omitted.length > 0) {
        omitted.push(file);
      } else if (diff.text || nested.text) {
        shown.push(file);
      }
    } catch {
      text += `Submodule ${folder}${file}: its own diff is not available, for example because it is not checked out or its commits were not fetched.\n`;
    }
  }
  return { text, omitted, shown };
}

const DIFF_FILE_START = /^diff --(?:git|cc|combined) /gm;
const C_ESCAPES = { "\x07": "\\a", "\b": "\\b", "\t": "\\t", "\n": "\\n", "\v": "\\v", "\f": "\\f", "\r": "\\r", '"': '\\"', "\\": "\\\\" };

/** How git prints a path in a diff header: with quotes and escapes when it has special characters. */
function quoteDiffPath(file) {
  const escaped = file.replace(/["\\\x00-\x1f\x7f]/g, (char) => C_ESCAPES[char] ?? `\\${char.charCodeAt(0).toString(8).padStart(3, "0")}`);
  return escaped === file ? file : `"${escaped}"`;
}

/** The header lines in a diff, one for each file, with where they start. */
function listDiffHeaders(text) {
  return [...text.matchAll(DIFF_FILE_START)].map(({ index }) => {
    const end = text.indexOf("\n", index);
    return { at: index, line: text.slice(index, end < 0 ? text.length : end) };
  });
}

/** Whether a header line from listDiffHeaders starts the diff of `file`. */
function isHeaderOf(line, file) {
  // Unmerged files have a combined diff, whose header names the file without a prefix.
  const name = line.startsWith("diff --git ") ? `b/${file}` : file;
  return line.endsWith(` ${quoteDiffPath(name)}`);
}

/**
 * Reads several diffs into one budget. Each section names the files it covers. Returns the kept
 * text, whether anything was cut, and the files whose diff in some section is missing or cut short.
 */
function collectDiffsWithinBudget(cwd, sections, budgetBytes) {
  const kept = [];
  const omitted = new Set();
  let remaining = budgetBytes;
  let truncated = false;

  for (const section of sections) {
    if (remaining <= 0) {
      truncated = true;
      kept.push({ title: section.title, body: "(omitted: review budget exhausted)" });
      section.files.forEach((file) => omitted.add(file));
      continue;
    }
    const { text, overflowed } = readGitOutputWithinBudget(cwd, ["diff", ...diffOptions(), ...section.revisions], remaining);
    if (!overflowed) {
      const submodules = readSubmoduleDiffs(cwd, section.revisions, section.files, remaining - Buffer.byteLength(text, "utf8"));
      const isCut = submodules.omitted.length > 0;
      kept.push({ title: isCut ? `${section.title} (truncated)` : section.title, body: text + submodules.text });
      remaining = isCut ? 0 : remaining - Buffer.byteLength(text + submodules.text, "utf8");
      truncated ||= isCut;
      submodules.omitted.forEach((file) => omitted.add(file));
      continue;
    }

    truncated = true;
    const clipped = truncateUtf8(text, remaining);
    const headers = listDiffHeaders(clipped);
    const last = headers.at(-1);
    // The last file is the one that was cut. When even the first one did not fit, it is shown cut
    // short.
    const body = last && last.at > 0 ? clipped.slice(0, last.at) : clipped;
    // Submodules come after the files, in what the cut left of the budget.
    const submodules = readSubmoduleDiffs(cwd, section.revisions, section.files, remaining - Buffer.byteLength(body, "utf8"));
    submodules.omitted.forEach((file) => omitted.add(file));
    kept.push({ title: `${section.title} (truncated)`, body: body + submodules.text });
    remaining = 0;

    const complete = headers.slice(0, -1).map(({ line }) => line);
    for (const file of section.files) {
      if (submodules.shown.includes(file)) {
        continue;
      }
      const isCut = Boolean(last) && isHeaderOf(last.line, file);
      if (isCut || !complete.some((line) => isHeaderOf(line, file))) {
        omitted.add(file);
      }
    }
  }

  return { sections: kept, truncated, omittedFiles: listUniqueFiles([...omitted]), remaining: Math.max(remaining, 0) };
}

function buildBranchComparison(cwd, baseRef) {
  const mergeBase = gitChecked(cwd, ["merge-base", "HEAD", baseRef]).stdout.trim();
  return {
    mergeBase,
    commitRange: `${mergeBase}..HEAD`,
    // Ids only: git refuses the name HEAD next to another revision when a file is called that.
    diffRevisions: [mergeBase, gitChecked(cwd, ["rev-parse", "--verify", "HEAD"]).stdout.trim()],
    reviewRange: `${baseRef}...HEAD`
  };
}

export function ensureGitRepository(cwd) {
  const result = git(cwd, ["rev-parse", "--show-toplevel"]);
  const errorCode = result.error && "code" in result.error ? result.error.code : null;
  if (errorCode === "ENOENT") {
    throw new Error("git is not installed. Install Git and retry.");
  }
  if (result.status !== 0) {
    throw new Error("This command must run inside a Git repository.");
  }
  return result.stdout.trim();
}

export function getRepoRoot(cwd) {
  return gitChecked(cwd, ["rev-parse", "--show-toplevel"]).stdout.trim();
}

export function detectDefaultBranch(cwd) {
  const symbolic = git(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD"]);
  if (symbolic.status === 0) {
    const remoteHead = symbolic.stdout.trim();
    // Compare with the remote branch itself: a local branch of the same name may be missing or
    // behind, and then upstream commits would be reviewed as changes of this branch.
    const exists = git(cwd, ["show-ref", "--verify", "--quiet", remoteHead]);
    if (remoteHead.startsWith("refs/remotes/origin/") && exists.status === 0) {
      return remoteHead.replace("refs/remotes/", "");
    }
  }

  const candidates = ["main", "master", "trunk"];
  for (const candidate of candidates) {
    // The remote branch first, for the reason above. Remotes added by hand have no origin/HEAD.
    const remote = git(cwd, ["show-ref", "--verify", "--quiet", `refs/remotes/origin/${candidate}`]);
    if (remote.status === 0) {
      return `origin/${candidate}`;
    }
    const local = git(cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${candidate}`]);
    if (local.status === 0) {
      return candidate;
    }
  }

  throw new Error("Unable to detect the repository default branch. Pass --base <ref> or use --scope working-tree.");
}

export function getCurrentBranch(cwd) {
  return gitChecked(cwd, ["branch", "--show-current"]).stdout.trim() || "HEAD";
}

export function getWorkingTreeState(cwd) {
  const staged = listFilesZ(cwd, ["diff", "--cached", "--name-only"]);
  const unstaged = listFilesZ(cwd, ["diff", "--name-only"]);
  const untracked = listFilesZ(cwd, ["ls-files", "--others", "--exclude-standard"]);

  return {
    staged,
    unstaged,
    untracked,
    isDirty: staged.length > 0 || unstaged.length > 0 || untracked.length > 0
  };
}

export function resolveReviewTarget(cwd, options = {}) {
  ensureGitRepository(cwd);

  const requestedScope = options.scope ?? "auto";
  const baseRef = options.base ?? null;
  const state = getWorkingTreeState(cwd);
  const supportedScopes = new Set(["auto", "working-tree", "branch"]);

  if (baseRef) {
    return {
      mode: "branch",
      label: `branch diff against ${baseRef}`,
      baseRef,
      explicit: true
    };
  }

  if (requestedScope === "working-tree") {
    return {
      mode: "working-tree",
      label: "working tree diff",
      explicit: true
    };
  }

  if (!supportedScopes.has(requestedScope)) {
    throw new Error(
      `Unsupported review scope "${requestedScope}". Use one of: auto, working-tree, branch, or pass --base <ref>.`
    );
  }

  if (requestedScope === "branch") {
    const detectedBase = detectDefaultBranch(cwd);
    return {
      mode: "branch",
      label: `branch diff against ${detectedBase}`,
      baseRef: detectedBase,
      explicit: true
    };
  }

  if (state.isDirty) {
    return {
      mode: "working-tree",
      label: "working tree diff",
      explicit: false
    };
  }

  const detectedBase = detectDefaultBranch(cwd);
  return {
    mode: "branch",
    label: `branch diff against ${detectedBase}`,
    baseRef: detectedBase,
    explicit: false
  };
}


function formatSection(title, body) {
  // Keep leading spaces: `git status --short` puts the index column first, and it is often blank.
  const text = String(body ?? "").replace(/^(?:[ \t]*\n)+/, "").trimEnd();
  return [`## ${title}`, "", text.trim() ? text : "(none)", ""].join("\n");
}

/**
 * Reads an untracked file for the review context. Symlinks are never followed: their target may
 * be outside the repository, which the read-only guard would refuse to read, or a device such as
 * /dev/zero. The context shows the link text instead, which is what git would commit.
 */
function formatUntrackedFile(cwd, relativePath) {
  const absolutePath = path.join(cwd, relativePath);
  let stat;
  try {
    stat = fs.lstatSync(absolutePath);
  } catch {
    return `### ${relativePath}\n(skipped: unreadable file)`;
  }
  if (stat.isSymbolicLink()) {
    let target = "";
    try {
      target = fs.readlinkSync(absolutePath);
    } catch {
      return `### ${relativePath}\n(symlink; target unreadable)`;
    }
    return `### ${relativePath}\n(symlink -> ${target})`;
  }
  if (stat.isDirectory()) {
    return `### ${relativePath}\n(skipped: directory)`;
  }
  if (!stat.isFile()) {
    return `### ${relativePath}\n(skipped: not a regular file)`;
  }
  if (stat.size > MAX_UNTRACKED_BYTES) {
    return `### ${relativePath}\n(skipped: ${stat.size} bytes exceeds ${MAX_UNTRACKED_BYTES} byte limit; read it with read_file or view_file if needed)`;
  }

  let buffer;
  let fd = null;
  try {
    // O_NOFOLLOW closes the gap between lstat and open in which the file could become a symlink.
    fd = fs.openSync(absolutePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.size > MAX_UNTRACKED_BYTES) {
      return `### ${relativePath}\n(skipped: changed while it was read)`;
    }
    buffer = fs.readFileSync(fd);
  } catch {
    return `### ${relativePath}\n(skipped: unreadable file)`;
  } finally {
    if (fd !== null) {
      fs.closeSync(fd);
    }
  }
  if (!isProbablyText(buffer)) {
    return `### ${relativePath}\n(skipped: binary file)`;
  }

  return `### ${relativePath}\n${fencedBlock(buffer.toString("utf8").trimEnd())}`;
}

/**
 * Inlines untracked files until the budget left over from the diffs runs out. The files after
 * that are not read and get one line together, so thousands of them cannot flood the prompt.
 */
function formatUntrackedFilesWithinBudget(cwd, files, budgetBytes) {
  const blocks = [];
  const omittedFiles = [];
  let remaining = budgetBytes;
  for (const file of files) {
    if (omittedFiles.length > 0) {
      omittedFiles.push(file);
      continue;
    }
    const block = formatUntrackedFile(cwd, file);
    const size = Buffer.byteLength(block, "utf8") + 2;
    if (size > remaining) {
      omittedFiles.push(file);
      continue;
    }
    blocks.push(block);
    remaining -= size;
  }
  if (omittedFiles.length > 0) {
    blocks.push(
      `(${omittedFiles.length} more untracked file(s) not inlined: the review budget is exhausted. They are listed under "Files Without Inline Diff"; read them with read_file or view_file.)`
    );
  }
  return { body: blocks.join("\n\n"), omittedFiles };
}

/** Keeps whole lines of `text` up to `maxBytes` and notes how many lines were left out. */
function capLines(text, maxBytes, noun) {
  const lines = String(text ?? "").split("\n");
  const kept = [];
  let used = 0;
  for (const line of lines) {
    const size = Buffer.byteLength(line, "utf8") + 1;
    if (used + size > maxBytes) {
      break;
    }
    kept.push(line);
    used += size;
  }
  const dropped = lines.length - kept.length;
  return dropped > 0 ? `${kept.join("\n")}\n(${dropped} more ${noun} not shown)` : kept.join("\n");
}

/**
 * Lists tracked and untracked, non-ignored files, sorted, within a byte budget. When the list does
 * not fit, files in the folders of `priorityFiles` (usually the changed files) are kept first.
 * Returns null outside a git repository.
 */
export function listRepositoryFiles(cwd, options = {}) {
  const maxBytes = options.maxBytes ?? REPOSITORY_FILE_LIST_MAX_BYTES;
  const result = git(cwd, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { maxBuffer: 64 * 1024 * 1024 });
  if (result.error || result.status !== 0) {
    return null;
  }
  const files = [...new Set(String(result.stdout).split("\0").filter(Boolean))].sort();
  const priorityFolders = new Set((options.priorityFiles ?? []).map((file) => path.posix.dirname(String(file))));
  const inPriorityFolder = (file) => priorityFolders.has(path.posix.dirname(file));
  const ordered = priorityFolders.size > 0 ? [...files.filter(inPriorityFolder), ...files.filter((file) => !inPriorityFolder(file))] : files;
  const kept = [];
  let used = 0;
  for (const file of ordered) {
    const size = Buffer.byteLength(file, "utf8") + 1;
    if (used + size > maxBytes) {
      if (priorityFolders.size > 0) {
        continue;
      }
      break;
    }
    kept.push(file);
    used += size;
  }
  return { files: kept.sort(), total: files.length, omitted: files.length - kept.length };
}

/** Returns the staged, unstaged, and untracked files of the working tree, or [] outside git. */
export function listChangedFiles(cwd) {
  try {
    const state = getWorkingTreeState(cwd);
    return listUniqueFiles(state.staged, state.unstaged, state.untracked);
  } catch {
    return [];
  }
}

/** Formats a file listing as plain lines, noting how many files did not fit. */
export function formatFileListing(listing) {
  if (!listing || listing.total === 0) {
    return "";
  }
  return `${listing.files.join("\n")}${listing.omitted > 0 ? `\n(${listing.omitted} more files not listed)` : ""}`;
}

function formatOmittedFiles(omittedFiles) {
  return omittedFiles.length > 0
    ? formatSection("Files Without Inline Diff", capLines(omittedFiles.join("\n"), OMITTED_FILE_LIST_MAX_BYTES, "files"))
    : "";
}

function collectWorkingTreeContext(cwd, state, budgetBytes) {
  const status = gitChecked(cwd, ["status", "--short", "--no-branch", "--untracked-files=all"]).stdout.trimEnd();
  const changedFiles = listUniqueFiles(state.staged, state.unstaged, state.untracked);
  const diffs = collectDiffsWithinBudget(
    cwd,
    [
      { title: "Staged Diff", revisions: ["--cached"], files: state.staged },
      { title: "Unstaged Diff", revisions: [], files: state.unstaged }
    ],
    budgetBytes
  );
  const untracked = formatUntrackedFilesWithinBudget(cwd, state.untracked, diffs.remaining);
  const omittedFiles = [...diffs.omittedFiles, ...untracked.omittedFiles];
  const parts = [
    formatSection("Git Status", capLines(status, GIT_STATUS_MAX_BYTES, "status entries")),
    ...diffs.sections.map((section) => formatSection(section.title, section.body)),
    formatSection("Untracked Files", untracked.body),
    formatOmittedFiles(omittedFiles)
  ].filter(Boolean);

  return {
    mode: "working-tree",
    summary: `Reviewing ${state.staged.length} staged, ${state.unstaged.length} unstaged, and ${state.untracked.length} untracked file(s).`,
    content: parts.join("\n"),
    changedFiles,
    truncated: diffs.truncated || untracked.omittedFiles.length > 0,
    omittedFiles
  };
}

function collectBranchContext(cwd, baseRef, budgetBytes, comparison = buildBranchComparison(cwd, baseRef)) {
  const currentBranch = getCurrentBranch(cwd);
  const changedFiles = listFilesZ(cwd, ["diff", "--name-only", ...comparison.diffRevisions]);
  const logOutput = gitChecked(cwd, ["log", "--oneline", "--decorate", "--no-show-signature", comparison.commitRange])
    .stdout.trim()
    .split("\n")
    .map((line) => (line.length > COMMIT_SUBJECT_MAX_CHARS ? `${line.slice(0, COMMIT_SUBJECT_MAX_CHARS)}...` : line))
    .join("\n");
  // The last line has the totals, so it stays when files are left out.
  const statLines = gitChecked(cwd, ["diff", "--stat", ...comparison.diffRevisions]).stdout.trim().split("\n");
  const statTotals = statLines.pop() ?? "";
  const diffStat = [...(statLines.length > 0 ? [capLines(statLines.join("\n"), DIFF_STAT_MAX_BYTES, "files")] : []), statTotals].join("\n");
  const diffs = collectDiffsWithinBudget(
    cwd,
    [{ title: "Branch Diff", revisions: comparison.diffRevisions, files: changedFiles }],
    budgetBytes
  );

  return {
    mode: "branch",
    summary: `Reviewing branch ${currentBranch} against ${baseRef} from merge-base ${comparison.mergeBase}.`,
    content: [
      formatSection("Commit Log", capLines(logOutput, COMMIT_LOG_MAX_BYTES, "commits")),
      formatSection("Diff Stat", diffStat),
      ...diffs.sections.map((section) => formatSection(section.title, section.body)),
      formatOmittedFiles(diffs.omittedFiles)
    ]
      .filter(Boolean)
      .join("\n"),
    changedFiles,
    comparison,
    truncated: diffs.truncated,
    omittedFiles: diffs.omittedFiles
  };
}

/** The commit HEAD points to, or null outside a repository and before the first commit. */
export function getHeadCommit(cwd) {
  const head = git(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  return !head.error && head.status === 0 ? head.stdout.trim() : null;
}

/**
 * The log and diff of the commits since `baseCommit` (null: since before the first one), or null
 * when none of them was made after `since` (milliseconds): switching to another branch also moves
 * HEAD, but adds no work.
 */
export function collectNewCommits(cwd, baseCommit, since, maxBytes) {
  const repoRoot = getRepoRoot(cwd);
  const head = getHeadCommit(repoRoot);
  if (!head) {
    return null;
  }
  // git compares whole seconds.
  const args = ["rev-list", `--since=${Math.floor(since / 1000)}`, baseCommit ? `${baseCommit}..${head}` : head];
  const commits = git(repoRoot, args);
  if (commits.error || commits.status !== 0 || !commits.stdout.trim()) {
    return null;
  }
  // Without a base, the commits can still follow older ones, which were pulled in or are on a branch
  // that was checked out since.
  const oldest = commits.stdout.trim().split("\n").at(-1);
  const parent = baseCommit ? null : git(repoRoot, ["rev-parse", "--verify", "--quiet", `${oldest}^`]);
  const base = parent?.status === 0 ? parent.stdout.trim() : baseCommit;
  if (base) {
    return collectBranchContext(repoRoot, base, maxBytes).content;
  }
  const tree = emptyTree(repoRoot);
  const wholeHistory = { mergeBase: tree, commitRange: head, diffRevisions: [tree, head], reviewRange: head };
  return collectBranchContext(repoRoot, tree, maxBytes, wholeHistory).content;
}

function buildCollectionGuidance(details) {
  const base =
    'This is a read-only run: you can read files inside the repository with read_file or view_file, but you cannot list folders, search file contents, run shell commands, edit files, or use the web. "Repository Files" in the repository context lists the files that exist.';
  if (!details.truncated) {
    return `Use the repository context as primary evidence. ${base}`;
  }
  return `The diff in the repository context was truncated to fit the review budget. Files listed under "Files Without Inline Diff" changed but their diffs are omitted; read their current contents with read_file or view_file before drawing conclusions about them. ${base}`;
}

export function collectReviewContext(cwd, target, options = {}) {
  const repoRoot = getRepoRoot(cwd);
  const currentBranch = getCurrentBranch(repoRoot);
  const budgetBytes = normalizeMaxInlineDiffBytes(options.maxInlineDiffBytes);
  const details =
    target.mode === "working-tree"
      ? collectWorkingTreeContext(repoRoot, getWorkingTreeState(repoRoot), budgetBytes)
      : collectBranchContext(repoRoot, target.baseRef, budgetBytes);
  const fileListing = formatFileListing(listRepositoryFiles(repoRoot, { priorityFiles: details.changedFiles }));
  if (fileListing) {
    details.content = [details.content, formatSection("Repository Files", fileListing)].filter(Boolean).join("\n");
  }

  return {
    cwd: repoRoot,
    repoRoot,
    branch: currentBranch,
    target,
    fileCount: details.changedFiles.length,
    inputMode: details.truncated ? "truncated-diff" : "inline-diff",
    collectionGuidance: buildCollectionGuidance(details),
    ...details
  };
}

/**
 * Records HEAD and every ref, so a write run can report commits, branch moves, or pushes that
 * the guard's command check missed, for example through a git alias or a script. Returns null
 * outside a git repository.
 */
export function snapshotRefs(cwd) {
  const refs = git(cwd, ["for-each-ref", "--format=%(refname) %(objectname)"]);
  if (refs.error || refs.status !== 0) {
    return null;
  }
  const map = new Map();
  for (const line of String(refs.stdout).split("\n")) {
    const [name, objectName] = line.trim().split(" ");
    if (name && objectName) {
      map.set(name, objectName);
    }
  }
  return { head: getHeadCommit(cwd), refs: map };
}

export function describeRefChanges(before, after) {
  if (!before || !after) {
    return null;
  }
  const changed = [...new Set([...before.refs.keys(), ...after.refs.keys()])]
    .filter((name) => before.refs.get(name) !== after.refs.get(name))
    .sort();
  const headMoved = before.head !== after.head;
  if (!headMoved && changed.length === 0) {
    return null;
  }
  return {
    headMoved,
    localRefs: changed.filter((name) => !name.startsWith("refs/remotes/")),
    remoteRefs: changed.filter((name) => name.startsWith("refs/remotes/"))
  };
}

const SNAPSHOT_MAX_BYTES = 64 * 1024 * 1024;

function hashText(hash, text) {
  hash.update(String(text ?? ""));
  hash.update("\u0000");
}

/** The diffs inside the submodules that `git status -z` lists, or null when they are too large. */
function snapshotSubmodules(root, status) {
  const files = String(status).split("\0").filter(Boolean).map((entry) => entry.slice(3));
  try {
    const diffs = [[], ["--cached"]].map((revisions) => readSubmoduleDiffs(root, revisions, files, SNAPSHOT_MAX_BYTES, { extraOptions: ["--binary"] }));
    return diffs.some((diff) => diff.omitted.length > 0) ? null : diffs.map((diff) => diff.text).join("\0");
  } catch {
    return null;
  }
}

/**
 * Captures enough of the working tree to tell whether a read-only run changed anything:
 * HEAD, status, staged and unstaged diffs, and the size and mtime of untracked files.
 * Returns null outside a Git repository or when the diff is too large to hash.
 */
export function snapshotWorkingTree(cwd) {
  const top = git(cwd, ["rev-parse", "--show-toplevel"]);
  if (top.error || top.status !== 0) {
    return null;
  }
  const root = top.stdout.trim();
  const status = git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"], { maxBuffer: SNAPSHOT_MAX_BYTES });
  const unstaged = git(root, ["diff", ...diffOptions(), "--binary"], { maxBuffer: SNAPSHOT_MAX_BYTES });
  const staged = git(root, ["diff", "--cached", ...diffOptions(), "--binary"], { maxBuffer: SNAPSHOT_MAX_BYTES });
  if ([status, unstaged, staged].some((result) => result.error)) {
    return null;
  }
  const submodules = snapshotSubmodules(root, status.stdout);
  if (submodules === null) {
    return null;
  }
  const head = git(root, ["rev-parse", "--verify", "--quiet", "HEAD"]).stdout.trim();
  const entries = status.stdout.split("\u0000").filter(Boolean);
  const hash = createHash("sha256");
  hashText(hash, head);
  hashText(hash, status.stdout);
  hashText(hash, unstaged.stdout);
  hashText(hash, staged.stdout);
  hashText(hash, submodules);
  for (const entry of entries) {
    if (!entry.startsWith("?? ")) {
      continue;
    }
    try {
      const stat = fs.statSync(path.join(root, entry.slice(3)));
      hashText(hash, `${entry}:${stat.size}:${stat.mtimeMs}`);
    } catch {
      hashText(hash, `${entry}:missing`);
    }
  }
  return { root, head, entries, digest: hash.digest("hex") };
}

/**
 * Fingerprints every path that `git status` reports (status code, size, and mtime), so a write
 * run can list the files it actually changed, including files that were already modified.
 * Returns null outside a git repository.
 */
export function snapshotChangedPaths(cwd) {
  const top = git(cwd, ["rev-parse", "--show-toplevel"]);
  if (top.error || top.status !== 0) {
    return null;
  }
  const root = top.stdout.trim();
  const status = git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"], { maxBuffer: SNAPSHOT_MAX_BYTES });
  if (status.error || status.status !== 0) {
    return null;
  }
  const fields = String(status.stdout).split("\u0000");
  const paths = new Map();
  for (let index = 0; index < fields.length; index += 1) {
    const entry = fields[index];
    if (entry.length < 4) {
      continue;
    }
    const code = entry.slice(0, 2);
    const file = entry.slice(3);
    // --no-renames reports a rename as a deletion and an addition, whatever the
    // user's status.renames setting; copies still carry their source in the next field.
    if (code.includes("R") || code.includes("C")) {
      index += 1;
    }
    let fingerprint = `${code}:missing`;
    try {
      const stat = fs.statSync(path.join(root, file));
      fingerprint = `${code}:${stat.size}:${stat.mtimeMs}`;
    } catch {
      // Deleted in the working tree.
    }
    paths.set(file, fingerprint);
  }
  return { root, paths };
}

/** Lists the paths whose git status or contents differ between two snapshots. */
export function describeChangedPaths(before, after) {
  if (!before || !after) {
    return [];
  }
  return [...new Set([...before.paths.keys(), ...after.paths.keys()])]
    .filter((file) => before.paths.get(file) !== after.paths.get(file))
    .sort();
}

/** Lists paths whose status changed between two snapshots, or null when nothing changed. */
export function describeWorkingTreeChanges(before, after) {
  if (!before || !after || before.digest === after.digest) {
    return null;
  }
  const beforeSet = new Set(before.entries);
  const afterSet = new Set(after.entries);
  const changed = new Set();
  for (const entry of [...before.entries, ...after.entries]) {
    if (!beforeSet.has(entry) || !afterSet.has(entry)) {
      changed.add(entry.slice(3));
    }
  }
  return {
    headMoved: before.head !== after.head,
    paths: changed.size > 0 ? [...changed].sort() : ["(contents of already-modified files)"]
  };
}
