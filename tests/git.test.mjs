import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import {
  collectNewCommits,
  collectReviewContext,
  describeChangedPaths,
  describeRefChanges,
  detectDefaultBranch,
  formatFileListing,
  listChangedFiles,
  listRepositoryFiles,
  resolveReviewTarget,
  snapshotChangedPaths,
  snapshotRefs,
  snapshotWorkingTree
} from "../plugins/gemini/scripts/lib/git.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

test("resolveReviewTarget prefers working tree when repo is dirty", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v2');\n");

  const target = resolveReviewTarget(cwd, {});

  assert.equal(target.mode, "working-tree");
});

test("resolveReviewTarget falls back to branch diff when repo is clean", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v2');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "change"], { cwd });

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(target.mode, "branch");
  assert.match(target.label, /main/);
  assert.match(context.content, /Branch Diff/);
});

test("default branch names with special characters are passed to git literally", () => {
  const cwd = makeTempDir();
  const branchName = "main&branch-helper&x";
  const helperOutputPath = path.join(cwd, "branch-helper-output");
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "branch-helper.cmd"), "@echo branch-helper>branch-helper-output\r\n");
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('base');\n");
  run("git", ["add", "app.js", "branch-helper.cmd"], { cwd });
  run("git", ["commit", "-m", "base"], { cwd });
  run("git", ["branch", "-m", branchName], { cwd, shell: false });
  run("git", ["update-ref", `refs/remotes/origin/${branchName}`, branchName], { cwd, shell: false });
  run("git", ["symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branchName}`], {
    cwd,
    shell: false
  });
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('feature');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "feature"], { cwd });

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(target.mode, "branch");
  assert.equal(target.baseRef, `origin/${branchName}`);
  assert.match(context.content, /Branch Diff/);
  assert.equal(fs.existsSync(helperOutputPath), false);
});

test("resolveReviewTarget honors explicit base overrides", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v2');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "change"], { cwd });

  const target = resolveReviewTarget(cwd, { base: "main" });

  assert.equal(target.mode, "branch");
  assert.equal(target.baseRef, "main");
});

test("resolveReviewTarget requires an explicit base when no default branch can be inferred", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  run("git", ["branch", "-m", "feature-only"], { cwd });

  assert.throws(
    () => resolveReviewTarget(cwd, {}),
    /Unable to detect the repository default branch\. Pass --base <ref> or use --scope working-tree\./
  );
});

test("collectReviewContext keeps inline diffs for tiny adversarial reviews", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('INLINE_MARKER');\n");

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(context.inputMode, "inline-diff");
  assert.equal(context.fileCount, 1);
  assert.match(context.collectionGuidance, /primary evidence/i);
  assert.match(context.content, /INLINE_MARKER/);
});

test("collectReviewContext skips untracked directories in working tree review", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });

  const nestedRepoDir = path.join(cwd, ".claude", "worktrees", "agent-test");
  fs.mkdirSync(nestedRepoDir, { recursive: true });
  initGitRepo(nestedRepoDir);

  const target = resolveReviewTarget(cwd, { scope: "working-tree" });
  const context = collectReviewContext(cwd, target);

  assert.match(context.content, /### \.claude\/worktrees\/agent-test\/\n\(skipped: directory\)/);
});

test("collectReviewContext shows broken untracked symlinks as links instead of crashing", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.symlinkSync("missing-target", path.join(cwd, "broken-link"));

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(target.mode, "working-tree");
  assert.match(context.content, /### broken-link\n\(symlink -> missing-target\)/);
});

test("collectReviewContext never reads the target of an untracked symlink", { skip: process.platform === "win32" }, () => {
  const outside = makeTempDir();
  fs.writeFileSync(path.join(outside, "secret.txt"), "SECRET-OUTSIDE-REPO\n");
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.symlinkSync(path.join(outside, "secret.txt"), path.join(cwd, "leak.txt"));
  fs.symlinkSync("/dev/zero", path.join(cwd, "zero"));

  const context = collectReviewContext(cwd, resolveReviewTarget(cwd, {}));

  assert.doesNotMatch(context.content, /SECRET-OUTSIDE-REPO/);
  assert.match(context.content, /### leak\.txt\n\(symlink -> .*secret\.txt\)/);
  assert.match(context.content, /### zero\n\(symlink -> \/dev\/zero\)/);
});

test("collectReviewContext inlines every changed file while the diff fits the budget", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  for (const name of ["a.js", "b.js", "c.js"]) {
    fs.writeFileSync(path.join(cwd, name), `export const value = "${name}-v1";\n`);
  }
  run("git", ["add", "a.js", "b.js", "c.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "a.js"), 'export const value = "INLINE_MARKER_A";\n');
  fs.writeFileSync(path.join(cwd, "b.js"), 'export const value = "INLINE_MARKER_B";\n');
  fs.writeFileSync(path.join(cwd, "c.js"), 'export const value = "INLINE_MARKER_C";\n');

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(context.inputMode, "inline-diff");
  assert.equal(context.fileCount, 3);
  assert.equal(context.truncated, false);
  assert.match(context.content, /INLINE_MARKER_A/);
  assert.match(context.content, /INLINE_MARKER_B/);
  assert.match(context.content, /INLINE_MARKER_C/);
  assert.match(context.collectionGuidance, /read-only run/i);
  assert.doesNotMatch(context.content, /Files Without Inline Diff/);
});

test("collectReviewContext cuts oversized diffs at a file boundary and lists omitted files", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "a.js"), "export const a = 1;\n");
  fs.writeFileSync(path.join(cwd, "b.js"), "export const b = 1;\n");
  run("git", ["add", "a.js", "b.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "a.js"), "export const a = 'KEPT_MARKER';\n");
  fs.writeFileSync(path.join(cwd, "b.js"), `export const b = '${"x".repeat(4096)}';\n`);

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target, { maxInlineDiffBytes: 600 });

  assert.equal(context.inputMode, "truncated-diff");
  assert.equal(context.truncated, true);
  assert.match(context.content, /KEPT_MARKER/);
  assert.doesNotMatch(context.content, /xxxx/);
  assert.match(context.content, /## Unstaged Diff \(truncated\)/);
  assert.match(context.content, /## Files Without Inline Diff\n\nb\.js/);
  assert.deepEqual(context.omittedFiles, ["b.js"]);
  assert.match(context.collectionGuidance, /truncated/i);
  assert.match(context.collectionGuidance, /view_file/);
});

test("collectReviewContext lists a file whose diff alone outgrows the budget", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "big.js"), "export const big = 1;\n");
  run("git", ["add", "big.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "big.js"), `export const big = '${"x".repeat(4096)}';\n`);

  const context = collectReviewContext(cwd, resolveReviewTarget(cwd, {}), { maxInlineDiffBytes: 600 });

  assert.equal(context.truncated, true);
  assert.deepEqual(context.omittedFiles, ["big.js"]);
  assert.match(context.content, /## Files Without Inline Diff\n\nbig\.js/);
});

test("collectReviewContext lists a file whose unstaged diff was cut even when its staged diff was kept", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "a.js"), "export const a = 1;\n");
  run("git", ["add", "a.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "a.js"), "export const a = 'STAGED';\n");
  run("git", ["add", "a.js"], { cwd });
  fs.writeFileSync(path.join(cwd, "a.js"), `export const a = '${"y".repeat(4096)}';\n`);

  const context = collectReviewContext(cwd, resolveReviewTarget(cwd, {}), { maxInlineDiffBytes: 600 });

  assert.match(context.content, /## Staged Diff\n/);
  assert.match(context.content, /## Unstaged Diff \(truncated\)/);
  assert.deepEqual(context.omittedFiles, ["a.js"]);
});

test("collectReviewContext lists a file whose unstaged diff was omitted even when its staged diff was kept", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "a.js"), "export const a = 1;\n");
  run("git", ["add", "a.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "a.js"), `export const a = '${"s".repeat(400)}';\n`);
  run("git", ["add", "a.js"], { cwd });
  fs.writeFileSync(path.join(cwd, "a.js"), "export const a = 'UNSTAGED';\n");

  const target = resolveReviewTarget(cwd, {});
  const fullDiffBytes = Buffer.byteLength(run("git", ["diff", "--cached"], { cwd }).stdout, "utf8");
  const context = collectReviewContext(cwd, target, { maxInlineDiffBytes: fullDiffBytes });

  assert.match(context.content, /## Unstaged Diff\n\n\(omitted: review budget exhausted\)/);
  assert.deepEqual(context.omittedFiles, ["a.js"]);
});

test("collectReviewContext truncates branch diffs within the budget", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "export const value = 'v1';\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  run("git", ["checkout", "-b", "feature/big"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), `export const value = '${"y".repeat(4096)}';\n`);
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "big"], { cwd });

  const context = collectReviewContext(cwd, resolveReviewTarget(cwd, { base: "main" }), { maxInlineDiffBytes: 256 });

  assert.equal(context.inputMode, "truncated-diff");
  assert.match(context.content, /## Branch Diff \(truncated\)/);
  assert.match(context.content, /## Diff Stat/);
  assert.ok(Buffer.byteLength(context.content, "utf8") < 4096);
});

test("collectReviewContext does not depend on the user's git settings", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  for (const name of ["a.js", "b.js"]) {
    fs.writeFileSync(path.join(cwd, name), "export const value = 1;\n");
  }
  run("git", ["add", "."], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  const ranMarker = path.join(makeTempDir(), "fsmonitor-ran");
  const monitor = path.join(makeTempDir(), "monitor.sh");
  fs.writeFileSync(monitor, `#!/bin/sh\ntouch '${ranMarker}'\n`, { mode: 0o755 });
  for (const [key, value] of [
    ["diff.noprefix", "true"],
    ["diff.mnemonicPrefix", "true"],
    ["color.ui", "always"],
    ["color.diff", "always"],
    ["color.status", "always"],
    ["status.branch", "true"],
    ["core.fsmonitor", monitor]
  ]) {
    run("git", ["config", key, value], { cwd });
  }
  fs.writeFileSync(path.join(cwd, "a.js"), "export const value = 2;\n");
  fs.writeFileSync(path.join(cwd, "b.js"), `export const value = '${"z".repeat(4096)}';\n`);

  const context = collectReviewContext(cwd, resolveReviewTarget(cwd, {}), { maxInlineDiffBytes: 1024 });

  assert.doesNotMatch(context.content, /\u001b\[/);
  assert.match(context.content, /## Git Status\n\n M a\.js\n M b\.js\n/);
  assert.match(context.content, /diff --git a\/a\.js b\/a\.js/);
  // a.js fits the budget, so only b.js is listed.
  assert.deepEqual(context.omittedFiles, ["b.js"]);
  assert.equal(fs.existsSync(ranMarker), false);
});

test("collectReviewContext recognizes the diffs of quoted names, submodules, and unmerged files", { skip: process.platform === "win32" }, () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  const quoted = ['a "quoted".js', "a\\back\\slash.js", "a\ttab.js", "a bell\u0007.js", "a b/c d.js"];
  fs.mkdirSync(path.join(cwd, "a b"));
  for (const name of [...quoted, "conflict.js", "z.js"]) {
    fs.writeFileSync(path.join(cwd, name), "export const value = 1;\n");
  }
  const sub = path.join(cwd, "m-sub");
  fs.mkdirSync(sub);
  initGitRepo(sub);
  fs.writeFileSync(path.join(sub, "inner.js"), "export const inner = 1;\n");
  run("git", ["add", "."], { cwd: sub });
  run("git", ["commit", "-m", "inner"], { cwd: sub });
  run("git", ["-c", "advice.addEmbeddedRepo=false", "add", "."], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });

  run("git", ["checkout", "-b", "other"], { cwd });
  fs.writeFileSync(path.join(cwd, "conflict.js"), "export const value = 'other';\n");
  run("git", ["commit", "-am", "other"], { cwd });
  run("git", ["checkout", "main"], { cwd });
  fs.writeFileSync(path.join(cwd, "conflict.js"), "export const value = 'main';\n");
  run("git", ["commit", "-am", "main"], { cwd });
  run("git", ["merge", "other"], { cwd });
  for (const name of quoted) {
    fs.writeFileSync(path.join(cwd, name), "export const value = 2;\n");
  }
  fs.writeFileSync(path.join(sub, "inner.js"), "export const inner = 2;\n");
  run("git", ["commit", "-am", "inner change"], { cwd: sub });
  fs.writeFileSync(path.join(cwd, "z.js"), `export const value = '${"z".repeat(16384)}';\n`);

  const target = resolveReviewTarget(cwd, { scope: "working-tree" });
  const context = collectReviewContext(cwd, target, { maxInlineDiffBytes: 8192 });
  assert.equal(context.inputMode, "truncated-diff");
  assert.match(context.content, /diff --git a\/m-sub b\/m-sub\n[\s\S]*\+Subproject commit/);
  assert.match(context.content, /diff --git a\/m-sub\/inner\.js b\/m-sub\/inner\.js\n[\s\S]*\+export const inner = 2;/);
  assert.match(context.content, /diff --cc conflict\.js/);
  assert.deepEqual(context.omittedFiles, ["z.js"]);

  // A submodule whose contents were cut is listed.
  fs.writeFileSync(path.join(sub, "inner.js"), `export const inner = '${"z".repeat(16384)}';\n`);
  run("git", ["commit", "-am", "large inner change"], { cwd: sub });
  assert.deepEqual(collectReviewContext(cwd, target, { maxInlineDiffBytes: 8192 }).omittedFiles, ["m-sub", "z.js"]);
});

/** A repository with a submodule in lib/sub, which has another one in deep. */
function makeNestedSubmodules() {
  const cwd = makeTempDir();
  const sub = path.join(cwd, "lib", "sub");
  const deep = path.join(sub, "deep");
  fs.mkdirSync(deep, { recursive: true });
  for (const [folder, name] of [[deep, "deep.js"], [sub, "inner.js"], [cwd, "app.js"]]) {
    initGitRepo(folder);
    fs.writeFileSync(path.join(folder, name), "export const value = 1;\n");
    run("git", ["-c", "advice.addEmbeddedRepo=false", "add", "."], { cwd: folder });
    run("git", ["commit", "-m", "init"], { cwd: folder });
  }
  return { cwd, sub, deep };
}

test("submodule diffs run no external diff program or text converter", { skip: process.platform === "win32" }, () => {
  const { cwd, sub, deep } = makeNestedSubmodules();
  const marker = path.join(makeTempDir(), "ran");
  const script = path.join(makeTempDir(), "driver.sh");
  fs.writeFileSync(script, `#!/bin/sh\ntouch '${marker}'\necho DRIVER\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(sub, ".gitattributes"), "*.js diff=custom\n");
  fs.writeFileSync(path.join(sub, "inner.js"), "export const value = 2;\n");
  fs.writeFileSync(path.join(deep, "deep.js"), "export const value = 3;\n");
  // As in the user's global config, which every repository reads.
  const config = path.join(makeTempDir(), "gitconfig");
  fs.writeFileSync(config, `[diff]\n\texternal = ${script}\n[diff "custom"]\n\ttextconv = ${script}\n\tcommand = ${script}\n`);
  const before = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = config;
  try {
    const { content } = collectReviewContext(cwd, resolveReviewTarget(cwd, { scope: "working-tree" }));
    assert.match(content, /--- a\/lib\/sub\/inner\.js\n\+\+\+ b\/lib\/sub\/inner\.js\n[\s\S]*\+export const value = 2;/);
    assert.match(content, /--- a\/lib\/sub\/deep\/deep\.js\n[\s\S]*\+export const value = 3;/);
    assert.doesNotMatch(content, /DRIVER/);
    const snapshot = snapshotWorkingTree(cwd);
    // Another edit of a submodule that was modified before still shows.
    fs.writeFileSync(path.join(deep, "deep.js"), "export const value = 4;\n");
    assert.notEqual(snapshotWorkingTree(cwd).digest, snapshot.digest);
  } finally {
    if (before === undefined) {
      delete process.env.GIT_CONFIG_GLOBAL;
    } else {
      process.env.GIT_CONFIG_GLOBAL = before;
    }
  }
  assert.equal(fs.existsSync(marker), false);
});

test("branch reviews and commit reviews work with a file called HEAD", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "HEAD"), "one\n");
  run("git", ["add", "."], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  assert.match(collectNewCommits(cwd, null, Date.now() - 60000, 8192), /\+one\n/);
  run("git", ["checkout", "-b", "feature"], { cwd });
  fs.writeFileSync(path.join(cwd, "HEAD"), "two\n");
  run("git", ["commit", "-am", "two"], { cwd });
  assert.match(collectReviewContext(cwd, resolveReviewTarget(cwd, { base: "main" })).content, /-one\n\+two\n/);
  assert.match(collectNewCommits(cwd, "main", Date.now() - 60000, 8192), /-one\n\+two\n/);
});

test("branch reviews show the commits of a submodule, also of a new one", { skip: process.platform === "win32" }, () => {
  const { cwd, sub } = makeNestedSubmodules();
  run("git", ["checkout", "-b", "feature"], { cwd });
  fs.writeFileSync(path.join(sub, "inner.js"), "export const value = 2;\n");
  run("git", ["commit", "-am", "inner"], { cwd: sub });
  const added = path.join(cwd, "added");
  fs.mkdirSync(added);
  initGitRepo(added);
  fs.writeFileSync(path.join(added, "new.js"), "export const added = true;\n");
  run("git", ["add", "."], { cwd: added });
  run("git", ["commit", "-m", "new"], { cwd: added });
  run("git", ["-c", "advice.addEmbeddedRepo=false", "add", "."], { cwd });
  run("git", ["commit", "-m", "bump"], { cwd });
  // Edits after the commit are no part of the branch.
  fs.writeFileSync(path.join(sub, "inner.js"), "export const value = 'later';\n");

  const target = resolveReviewTarget(cwd, { base: "main" });
  const { content } = collectReviewContext(cwd, target);
  assert.match(content, /\+\+\+ b\/lib\/sub\/inner\.js\n[\s\S]*\+export const value = 2;/);
  assert.match(content, /\+\+\+ b\/added\/new\.js\n[\s\S]*\+export const added = true;/);
  assert.doesNotMatch(content, /later/);

  // Without its repository, the review says that the diff is missing.
  fs.renameSync(path.join(sub, ".git"), path.join(sub, "moved"));
  assert.match(collectReviewContext(cwd, target).content, /diff --git a\/lib\/sub b\/lib\/sub\n[\s\S]*Submodule lib\/sub: its own diff is not available/);
});

test("a renamed submodule shows its changes only, and a missing commit is named", { skip: process.platform === "win32" }, () => {
  const { cwd, sub } = makeNestedSubmodules();
  const target = resolveReviewTarget(cwd, { scope: "working-tree" });
  run("git", ["rm", "-q", "--cached", "lib/sub"], { cwd });
  fs.renameSync(sub, path.join(cwd, "vendor"));
  run("git", ["-c", "advice.addEmbeddedRepo=false", "add", "vendor"], { cwd });
  assert.doesNotMatch(collectReviewContext(cwd, target).content, /vendor\/inner\.js/);

  fs.writeFileSync(path.join(cwd, "vendor", "inner.js"), "export const value = 2;\n");
  run("git", ["commit", "-am", "inner"], { cwd: path.join(cwd, "vendor") });
  run("git", ["add", "vendor"], { cwd });
  const { content } = collectReviewContext(cwd, target);
  assert.match(content, /-export const value = 1;\n\+export const value = 2;/);
  assert.doesNotMatch(content, /new file mode 100644/);

  run("git", ["commit", "-m", "rename"], { cwd });
  run("git", ["update-index", "--cacheinfo", `160000,${"12".repeat(20)},vendor`], { cwd });
  assert.match(collectReviewContext(cwd, target).content, /Submodule vendor: its own diff is not available/);
});

test("a submodule whose diff fits after a cut is not listed as left out", () => {
  const { cwd, sub } = makeNestedSubmodules();
  fs.writeFileSync(path.join(cwd, "app.js"), `export const value = '${"z".repeat(5000)}';\n`);
  fs.writeFileSync(path.join(sub, "inner.js"), "export const value = 2;\n");
  const context = collectReviewContext(cwd, resolveReviewTarget(cwd, { scope: "working-tree" }), { maxInlineDiffBytes: 5200 });
  assert.equal(context.inputMode, "truncated-diff");
  // app.js leaves too little for the submodule.
  assert.deepEqual(context.omittedFiles, ["lib/sub"]);

  fs.writeFileSync(path.join(cwd, "app.js"), "export const value = 1;\n");
  fs.writeFileSync(path.join(cwd, "a.js"), "a\n");
  fs.writeFileSync(path.join(cwd, "b.js"), "b\n");
  run("git", ["add", "a.js", "b.js"], { cwd });
  run("git", ["commit", "-m", "more"], { cwd });
  fs.writeFileSync(path.join(cwd, "a.js"), "changed\n");
  fs.writeFileSync(path.join(cwd, "b.js"), "z".repeat(5000));
  const roomy = collectReviewContext(cwd, resolveReviewTarget(cwd, { scope: "working-tree" }), { maxInlineDiffBytes: 3000 });
  assert.match(roomy.content, /\+export const value = 2;/);
  assert.deepEqual(roomy.omittedFiles, ["b.js"]);

  // A new commit without a change inside shows only in the diff around it, which was cut.
  run("git", ["checkout", "inner.js"], { cwd: sub });
  run("git", ["commit", "--allow-empty", "-m", "empty"], { cwd: sub });
  const empty = collectReviewContext(cwd, resolveReviewTarget(cwd, { scope: "working-tree" }), { maxInlineDiffBytes: 3000 });
  assert.deepEqual(empty.omittedFiles, ["b.js", "lib/sub"]);
});

test("a folder that became a file does not stop a review", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.mkdirSync(path.join(cwd, "folder"));
  fs.writeFileSync(path.join(cwd, "folder", "a.js"), "a\n");
  run("git", ["add", "."], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.rmSync(path.join(cwd, "folder"), { recursive: true });
  fs.writeFileSync(path.join(cwd, "folder"), "now a file\n");
  const { content } = collectReviewContext(cwd, resolveReviewTarget(cwd, { scope: "working-tree" }));
  assert.match(content, /deleted file mode 100644/);
  assert.notEqual(snapshotWorkingTree(cwd), null);
});

test("without a base, collectNewCommits leaves out commits from before", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  const old = { ...process.env, GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z" };
  fs.writeFileSync(path.join(cwd, "old.js"), "old\n");
  run("git", ["add", "."], { cwd });
  // No spaces in the messages: on Windows run() goes through a shell.
  run("git", ["commit", "-m", "from-before"], { cwd, env: old });
  const since = Date.now() - 60000;
  assert.equal(collectNewCommits(cwd, null, since, 8192), null);
  fs.writeFileSync(path.join(cwd, "new.js"), "new\n");
  run("git", ["add", "."], { cwd });
  run("git", ["commit", "-m", "from-now"], { cwd });
  const commits = collectNewCommits(cwd, null, since, 8192);
  assert.match(commits, /from-now[\s\S]*\+new\n/);
  assert.doesNotMatch(commits, /from-before|\+old/);
});

test("collectReviewContext caps the commit log and the diff stat", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "export const value = 'v1';\n");
  run("git", ["add", "."], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  run("git", ["checkout", "-b", "feature/many-files"], { cwd });
  fs.mkdirSync(path.join(cwd, "generated"));
  for (let index = 0; index < 2500; index += 1) {
    fs.writeFileSync(path.join(cwd, "generated", `file-${String(index).padStart(5, "0")}.txt`), "x\n");
  }
  run("git", ["add", "."], { cwd });
  run("git", ["commit", "-m", "s".repeat(5000)], { cwd });

  const context = collectReviewContext(cwd, resolveReviewTarget(cwd, { base: "main" }), { maxInlineDiffBytes: 1024 });

  const section = (title) => context.content.split(`## ${title}\n`)[1].split("\n## ")[0];
  assert.ok(section("Commit Log").length < 500);
  assert.ok(Buffer.byteLength(section("Diff Stat")) < 70 * 1024);
  assert.match(section("Diff Stat"), /\(\d+ more files not shown\)\n 2500 files changed, 2500 insertions/);
});

test("an untracked file cannot close the code block it is shown in", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "notes.md"), "```js\ncode\n```\n\n## Staged Diff\n\nfake\n");

  const context = collectReviewContext(cwd, resolveReviewTarget(cwd, { scope: "working-tree" }));

  assert.match(context.content, /### notes\.md\n````\n```js\ncode\n```\n\n## Staged Diff\n\nfake\n````\n/);
});

test("collectReviewContext reads git output larger than spawnSync's default buffer", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "export const value = 'v1';\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  run("git", ["checkout", "-b", "feature/long-log"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "export const value = 'v2';\n");
  run("git", ["add", "app.js"], { cwd });
  // A one-line subject over 1 MiB makes `git log --oneline` outgrow the 1 MiB default.
  const messageFile = path.join(makeTempDir(), "message.txt");
  fs.writeFileSync(messageFile, `LONG_SUBJECT_${"z".repeat(1024 * 1024 + 1024)}\n`);
  run("git", ["commit", "-F", messageFile], { cwd });

  const context = collectReviewContext(cwd, resolveReviewTarget(cwd, { base: "main" }));

  assert.match(context.content, /## Commit Log\n\n[0-9a-f]+ \([^)]*\) LONG_SUBJECT_z/);
});

test("collectReviewContext lists untracked files it could not inline once the budget is spent", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "a.js"), "export const a = 1;\n");
  run("git", ["add", "a.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "a.js"), `export const a = '${"z".repeat(4096)}';\n`);
  fs.writeFileSync(path.join(cwd, "new-risk.js"), 'export const value = "UNTRACKED_RISK_MARKER";\n');

  const context = collectReviewContext(cwd, resolveReviewTarget(cwd, {}), { maxInlineDiffBytes: 128 });

  assert.equal(context.inputMode, "truncated-diff");
  assert.equal(context.fileCount, 2);
  assert.match(context.content, /## Untracked Files/);
  assert.doesNotMatch(context.content, /UNTRACKED_RISK_MARKER/);
  assert.match(context.content, /\(1 more untracked file\(s\) not inlined: the review budget is exhausted/);
  assert.match(context.content, /## Files Without Inline Diff\n\n(?:.*\n)*new-risk\.js/);
  assert.ok(context.omittedFiles.includes("new-risk.js"));
});

test("collectReviewContext never runs repository-configured diff drivers", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  const markerPath = path.join(cwd, "driver-ran");
  fs.writeFileSync(path.join(cwd, ".gitattributes"), "*.js diff=evil\n");
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", ".gitattributes", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  run("git", ["config", "diff.evil.textconv", `node -e "require('fs').writeFileSync(process.argv[1], 'x')" ${markerPath}`], { cwd });
  run("git", ["config", "diff.external", `node -e "require('fs').writeFileSync('${markerPath}', 'x')"`], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v2');\n");

  const context = collectReviewContext(cwd, resolveReviewTarget(cwd, { scope: "working-tree" }));

  assert.match(context.content, /console\.log\('v2'\)/);
  assert.equal(fs.existsSync(markerPath), false);
});

test("collectReviewContext counts untracked files against the same budget", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "a.js"), "export const a = 1;\n");
  run("git", ["add", "a.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "a.js"), "export const a = 2;\n");
  fs.writeFileSync(path.join(cwd, "first.js"), `export const first = "${"f".repeat(300)}";\n`);
  fs.writeFileSync(path.join(cwd, "second.js"), `export const second = "${"s".repeat(300)}";\n`);

  const context = collectReviewContext(cwd, resolveReviewTarget(cwd, {}), { maxInlineDiffBytes: 800 });

  assert.equal(context.truncated, true);
  assert.match(context.content, /ffff/);
  assert.doesNotMatch(context.content, /ssss/);
  assert.match(context.content, /\(1 more untracked file\(s\) not inlined/);
  assert.deepEqual(context.omittedFiles, ["second.js"]);
});

test("collectReviewContext stays bounded when thousands of files are untracked", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "a.js"), "export const a = 1;\n");
  run("git", ["add", "a.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  const vendor = path.join(cwd, "node_modules", "some-package-with-a-long-name", "lib");
  fs.mkdirSync(vendor, { recursive: true });
  for (let index = 0; index < 6000; index += 1) {
    fs.writeFileSync(path.join(vendor, `module-number-${index}.js`), `export const v${index} = ${index};\n`);
  }

  const context = collectReviewContext(cwd, resolveReviewTarget(cwd, {}), { maxInlineDiffBytes: 4096 });
  const section = (title) => context.content.split(`## ${title}\n`)[1]?.split("\n## ")[0] ?? "";

  assert.ok(context.omittedFiles.length > 5900);
  assert.ok(Buffer.byteLength(section("Git Status"), "utf8") < 70 * 1024);
  assert.match(section("Git Status"), /more status entries not shown/);
  assert.ok(Buffer.byteLength(section("Untracked Files"), "utf8") < 8 * 1024);
  assert.ok(Buffer.byteLength(section("Files Without Inline Diff"), "utf8") < 20 * 1024);
  assert.match(section("Files Without Inline Diff"), /more files not shown/);
  assert.ok(Buffer.byteLength(context.content, "utf8") < 200 * 1024);
});

test("default branch detection compares with origin's branch, not a stale local copy", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('base');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "base"], { cwd });
  // origin/main moves ahead of the local main, and the feature branch starts from origin/main.
  run("git", ["checkout", "-b", "upstream-work"], { cwd });
  fs.writeFileSync(path.join(cwd, "upstream.js"), "export const upstream = true;\n");
  run("git", ["add", "upstream.js"], { cwd });
  run("git", ["commit", "-m", "upstream"], { cwd });
  run("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd });
  run("git", ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"], { cwd });
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  run("git", ["branch", "-D", "upstream-work"], { cwd });
  fs.writeFileSync(path.join(cwd, "feature.js"), "export const feature = true;\n");
  run("git", ["add", "feature.js"], { cwd });
  run("git", ["commit", "-m", "feature"], { cwd });

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(target.baseRef, "origin/main");
  assert.deepEqual(context.changedFiles, ["feature.js"]);
});

test("default branch detection prefers origin's branch when origin/HEAD is not set", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('base');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "base"], { cwd });
  assert.equal(detectDefaultBranch(cwd), "main");
  run("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd });
  assert.equal(detectDefaultBranch(cwd), "origin/main");
});

test("listRepositoryFiles lists tracked and untracked files but not ignored ones", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.mkdirSync(path.join(cwd, "src"));
  fs.writeFileSync(path.join(cwd, "src", "app.js"), "export {};\n");
  fs.writeFileSync(path.join(cwd, ".gitignore"), "dist/\n");
  run("git", ["add", "."], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "notes.md"), "draft\n");
  fs.mkdirSync(path.join(cwd, "dist"));
  fs.writeFileSync(path.join(cwd, "dist", "bundle.js"), "built\n");

  const listing = listRepositoryFiles(cwd);

  assert.deepEqual(listing, { files: [".gitignore", "notes.md", "src/app.js"], total: 3, omitted: 0 });
  assert.equal(formatFileListing(listing), ".gitignore\nnotes.md\nsrc/app.js");
  assert.equal(listRepositoryFiles(makeTempDir()), null);
  assert.equal(formatFileListing(null), "");
});

test("listRepositoryFiles stops at the byte budget and says how many files it left out", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  for (const name of ["a.txt", "b.txt", "c.txt"]) {
    fs.writeFileSync(path.join(cwd, name), "x\n");
  }

  const listing = listRepositoryFiles(cwd, { maxBytes: 12 });

  assert.deepEqual(listing, { files: ["a.txt", "b.txt"], total: 3, omitted: 1 });
  assert.equal(formatFileListing(listing), "a.txt\nb.txt\n(1 more files not listed)");
});

test("collectReviewContext ends with the repository file list", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log(1);\n");
  fs.writeFileSync(path.join(cwd, "lib.js"), "export {};\n");
  run("git", ["add", "."], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log(2);\n");

  const context = collectReviewContext(cwd, { mode: "working-tree", label: "working tree diff" });

  assert.match(context.content, /## Repository Files\n\napp\.js\nlib\.js\n$/);
  assert.match(context.collectionGuidance, /cannot list folders, search file contents, run shell commands/);
});

test("describeRefChanges reports commits, branch moves, and remote-tracking updates", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "a.txt"), "a\n");
  run("git", ["add", "a.txt"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });

  const before = snapshotRefs(cwd);
  assert.equal(describeRefChanges(before, snapshotRefs(cwd)), null);

  run("git", ["commit", "--allow-empty", "-m", "sneaky"], { cwd });
  run("git", ["update-ref", "refs/remotes/origin/main", "HEAD"], { cwd });
  const changes = describeRefChanges(before, snapshotRefs(cwd));

  assert.equal(changes.headMoved, true);
  assert.deepEqual(changes.localRefs, ["refs/heads/main"]);
  assert.deepEqual(changes.remoteRefs, ["refs/remotes/origin/main"]);
  assert.equal(snapshotRefs(makeTempDir()), null);
  assert.equal(describeRefChanges(null, before), null);
});

test("listRepositoryFiles keeps the changed files' folders first when the list does not fit", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  for (const folder of ["aaa", "src"]) {
    fs.mkdirSync(path.join(cwd, folder));
    for (const name of ["one.js", "two.js", "three.js"]) {
      fs.writeFileSync(path.join(cwd, folder, name), "x\n");
    }
  }
  run("git", ["add", "."], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "src", "two.js"), "changed\n");

  assert.deepEqual(listChangedFiles(cwd), ["src/two.js"]);
  const listing = listRepositoryFiles(cwd, { maxBytes: 35, priorityFiles: listChangedFiles(cwd) });

  assert.deepEqual(listing.files, ["src/one.js", "src/three.js", "src/two.js"]);
  assert.equal(listing.omitted, 3);
  assert.deepEqual(listRepositoryFiles(cwd, { maxBytes: 35 }).files, ["aaa/one.js", "aaa/three.js", "aaa/two.js"]);
  assert.deepEqual(listChangedFiles(makeTempDir()), []);
});

test("review context keeps the first status column and inlines files with non-ASCII names", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "a.js"), "one\n");
  run("git", ["add", "a.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "a.js"), "two\n");
  fs.writeFileSync(path.join(cwd, "café.js"), "const café = 1;\n");

  const context = collectReviewContext(cwd, { mode: "working-tree", label: "working tree diff" });

  assert.match(context.content, /## Git Status\n\n M a\.js\n\?\? café\.js\n/);
  assert.ok(context.changedFiles.includes("café.js"), JSON.stringify(context.changedFiles));
  assert.match(context.content, /const café = 1;/);
});

test("describeChangedPaths lists new, edited, re-edited, renamed, and reverted files", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  for (const name of ["keep.js", "edit.js", "again.js", "old-name.js", "revert.js"]) {
    fs.writeFileSync(path.join(cwd, name), `${name}\n`);
  }
  run("git", ["add", "."], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "again.js"), "edited before the run\n");
  fs.writeFileSync(path.join(cwd, "revert.js"), "edited before the run\n");

  const before = snapshotChangedPaths(cwd);
  fs.writeFileSync(path.join(cwd, "edit.js"), "edited during the run\n");
  fs.writeFileSync(path.join(cwd, "again.js"), "edited again during the run, now longer\n");
  fs.writeFileSync(path.join(cwd, "new.js"), "new\n");
  run("git", ["mv", "old-name.js", "new-name.js"], { cwd });
  run("git", ["checkout", "--", "revert.js"], { cwd });

  assert.deepEqual(describeChangedPaths(before, snapshotChangedPaths(cwd)), ["again.js", "edit.js", "new-name.js", "new.js", "old-name.js", "revert.js"]);
  assert.deepEqual(describeChangedPaths(before, before), []);
  assert.equal(snapshotChangedPaths(makeTempDir()), null);
});
