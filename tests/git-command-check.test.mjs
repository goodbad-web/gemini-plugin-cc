import test from "node:test";
import assert from "node:assert/strict";

import { findGuardedGitCommand, splitShellCommands } from "../plugins/gemini/scripts/lib/git-command-check.mjs";

test("findGuardedGitCommand catches commit and push in common shell forms", () => {
  const blocked = {
    "git commit -m x": "git commit",
    "git push": "git push",
    "npm test && git push origin main": "git push",
    "git -C repo -c user.name=x commit --amend": "git commit",
    "git --no-pager --git-dir=.git push": "git push",
    "/usr/bin/git commit": "git commit",
    'sh -c "git add . && git commit -m wip"': "git commit",
    "FOO=1 git push --force": "git push",
    "echo start; git commit": "git commit",
    "(cd sub && git push)": "git push"
  };
  for (const [command, expected] of Object.entries(blocked)) {
    assert.equal(findGuardedGitCommand(command), expected, command);
  }
  for (const command of ["git status", "git log --grep commit", "git diff HEAD~1", "git show --stat", "echo committed", "npm run push-docs", "", null]) {
    assert.equal(findGuardedGitCommand(command), null, String(command));
  }
});

test("the commit check covers commands that make, move, or publish commits, and git aliases", () => {
  for (const [command, expected] of [
    ["git commit-tree HEAD^{tree} -m x", "git commit-tree"],
    ["git merge feature", "git merge"],
    ["git cherry-pick abc123", "git cherry-pick"],
    ["git revert HEAD", "git revert"],
    ["git rebase -i main", "git rebase"],
    ["git am < fix.patch", "git am"],
    ["git pull origin main", "git pull"],
    ["git update-ref refs/heads/main abc123", "git update-ref"],
    ["git send-pack origin main", "git send-pack"],
    // The shell drops quotes and backslashes.
    ["g\\it commit -m x", "git commit"],
    ["git com''mit -m x", "git commit"],
    ["\"git\" \"push\"", "git push"],
    // Aliases defined on the command line, in git config, or through the environment.
    ["git -c alias.c=commit c -m x", "git config alias.*"],
    ["git config --global alias.ci commit", "git config alias.*"],
    ["GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.c GIT_CONFIG_VALUE_0=commit git c", "git config alias.*"]
  ]) {
    assert.equal(findGuardedGitCommand(command), expected, command);
  }
  for (const command of ["git log --oneline", "git merge-base HEAD main", "git status", "git diff --stat", "echo alias.x", "git stash"]) {
    assert.equal(findGuardedGitCommand(command), null, command);
  }
});

test("the commit check reads words as the shell does", () => {
  for (const [command, expected] of [
    // Quoted values with spaces are one word.
    ['git -c "user.name=A B" commit -m x', "git commit"],
    ['git -C "my dir" push', "git push"],
    ["git -C my\\ dir push", "git push"],
    ["sh -c 'git -C \"my dir\" push'", "git push"],
    ['bash -lc "cd sub && git commit -am \\"wip\\""', "git commit"],
    ["git $'push'", "git push"],
    ["git $'\\x70ush'", "git push"],
    ['git $"push"', "git push"],
    ["git${IFS}push", "git push"],
    ["git \\\n  push origin main", "git push"],
    // Redirections are no words of the command.
    ["git push>/dev/null 2>&1", "git push"],
    ["git >log push", "git push"],
    ["git 2>/dev/null push", "git push"],
    ["bash <<< 'git push'", "git push"],
    ["echo \"$(git push)\"", "git push"],
    ["cat <(git push)", "git push"],
    // Input that closes the quote of a running shell.
    ["' ; git push\n", "git push"],
    // The subcommand comes from the input.
    ["echo push | xargs git", "xargs git"],
    ["echo origin | xargs git push", "git push"],
    ["/usr/lib/git-core/git-push origin", "git push"],
    ["FOO=1 git-commit -m x", "git commit"],
    ["git subtree push --prefix=dist origin gh-pages", "git subtree push"],
    ["git svn dcommit", "git svn dcommit"],
    ["git send-email *.patch", "git send-email"],
    ["export GIT_CONFIG_KEY_0=alias.c; git c", "git config alias.*"]
  ]) {
    assert.equal(findGuardedGitCommand(command), expected, command);
  }
  for (const command of [
    'git -c "user.name=A B" status',
    'git -C "push" log',
    "git ls-files | xargs git add",
    "git stash push -m wip",
    "git subtree split --prefix=dist",
    "git log > commit",
    "cat docs/git-push.md",
    "npm run git-push",
    "find . -name '*.js' | xargs grep -l commit"
  ]) {
    assert.equal(findGuardedGitCommand(command), null, command);
  }
});

test("the commit check reads command substitutions as parts of a word", () => {
  for (const [command, expected] of [
    ["git -C $(pwd) push", "git push"],
    ["git -C `pwd` push origin main", "git push"],
    ["git -C $(git rev-parse --show-toplevel) commit -am wip", "git commit"],
    ["git -c user.name=$(whoami) commit -m x", "git commit"],
    ['git -C "$(pwd)" push', "git push"],
    ["$(brew --prefix)/bin/git push", "git push"],
    ["git -C $(dirname $(pwd)) push", "git push"],
    // Quotes inside `"$(...)"` do not end the outer ones.
    ['out="$(git -C "my dir" push 2>&1)"', "git push"],
    ['out="$(git -c "user.name=A B" commit -m x)"', "git commit"],
    ['out="`git -C \\"my dir\\" push`"', "git push"],
    ["sh -c 'git -C \"$(pwd)\" push'", "git push"],
    // The commands inside, and those after it.
    ["echo $(cd sub && git push) done", "git push"],
    ["echo `git push`", "git push"],
    ["echo $(date) && git push", "git push"],
    ["(cd $(pwd); ls) && git push", "git push"],
    ["tar c . > >(git push)", "git push"],
    ["echo $((1 + 2)); git push", "git push"],
    // A substitution without output leaves the rest of the command as it is.
    ["git push$(true)", "git push"],
    ["g$(true)it push", "git push"],
    ["git $(true) push", "git push"],
    ["echo push | xargs git $(true)", "xargs git"],
    ["echo push | xargs $(true) git", "xargs git"],
    // Never closed.
    ["echo $(git push", "git push"],
    ["echo `git push", "git push"]
  ]) {
    assert.equal(findGuardedGitCommand(command), expected, command);
  }
  for (const command of ["git -C $(pwd) status", 'echo "$(git log -1)" push', "git diff <(git show a) <(git show b)", "git add $(git ls-files -m)"]) {
    assert.equal(findGuardedGitCommand(command), null, command);
  }
});

test("quotes in here-documents and comments do not hide the commands after them", () => {
  for (const [command, expected] of [
    ["printf '%s' \"$(cat <<'EOF'\nDon't\nEOF\n)\" > n.md; git -C \"my dir\" push", "git push"],
    ["gh pr create --body \"$(cat <<'EOF'\n- it's \"done\"\nEOF\n)\" && git -c \"user.name=A B\" commit -m x", "git commit"],
    ["cat > n.md <<-\"EOF\"\n\tuse ` and \"\n\tEOF\ngit -C \"my dir\" push", "git push"],
    ["cat <<A <<B\nit's\nA\nit's\nB\ngit -C \"my dir\" push", "git push"],
    ["echo \"$(git status # don't care\n)\"; git -C \"my dir\" push", "git push"],
    ["ls # it's\ngit -C \"my dir\" push", "git push"],
    // bash takes the parenthesis on the delimiter's line, and a body after the one that closes.
    ['x="$(cat <<EOF\nfoo\nEOF)"; git -C "my dir" push', "git push"],
    ["(cat <<'EOF') > /dev/null\na lone \"\nEOF\ngit -C \"my dir\" push", "git push"],
    // A shell may read the text itself.
    ["bash <<EOF\ngit push\nEOF", "git push"],
    ["bash <<EOF\nit's\ngit push", "git push"],
    ["echo $((1 << 2))\ngit push", "git push"],
    // A shift starts no here-document.
    ['out="$(\n  n=$((1 << 3))\n  echo "$n"\n)"; git -C "my dir" push', "git push"],
    ['out="$(\n  ((n = 1 << 3))\n  cat <<EOF\nit\'s\nEOF\n)"; git -C "my dir" push', "git push"],
    ["ls # ; git push", "git push"],
    ["git <#log push", "git push"]
  ]) {
    assert.equal(findGuardedGitCommand(command), expected, command);
  }
  for (const command of ["cat > n.md <<'EOF'\nDon't\nEOF\ngit -C \"my dir\" status", "echo a#b $# # done", `ls ${"#".repeat(50000)}`, `ls${" # a".repeat(20000)}`]) {
    assert.equal(findGuardedGitCommand(command), null, command.slice(0, 80));
  }
});

test("the commit check tells git from an argument and an alias from a file name", () => {
  for (const [command, expected] of [
    ["echo push | xargs -n 1 git", "xargs git"],
    ["echo push | xargs -I {} -P4 /usr/bin/git --no-pager", "xargs git"],
    ["echo push | xargs env GIT_TRACE=1 git", "xargs git"],
    ["echo push | xargs env -i git", "xargs git"],
    ["echo push | xargs -n1 timeout 60 git", "xargs git"],
    ["git clone -c alias.p=push . x", "git config alias.*"],
    ["git clone --config alias.p=push . x", "git config alias.*"],
    ["git clone --config=alias.p=push . x", "git config alias.*"],
    ["git clone -qc alias.p=push . x", "git config alias.*"],
    ["git --config-env=alias.c=NAME c", "git config alias.*"],
    ["git --config-env alias.c=NAME c", "git config alias.*"],
    ["git config set alias.c commit", "git config alias.*"],
    ["git $'\\U00000070ush'", "git push"],
    ["git $'\\u0070ush'", "git push"]
  ]) {
    assert.equal(findGuardedGitCommand(command), expected, command);
  }
  for (const command of [
    "find . -name '*.md' | xargs grep -n git",
    "git ls-files | xargs grep -l git",
    "ls | xargs which git",
    "git add alias.ts",
    "git log -- alias.mjs",
    "git -C alias.d status",
    "git clone . alias.d"
  ]) {
    assert.equal(findGuardedGitCommand(command), null, command);
  }
});

test("the commit check ignores the case of the command where the file system does", () => {
  for (const platform of ["darwin", "win32"]) {
    assert.equal(findGuardedGitCommand("GIT push", platform), "git push", platform);
    assert.equal(findGuardedGitCommand("/usr/bin/Git commit -m x", platform), "git commit", platform);
  }
  assert.equal(findGuardedGitCommand("GIT push", "linux"), null);
  assert.equal(findGuardedGitCommand('"C:/Program Files/Git/cmd/git.exe" push', "win32"), "git push");
});

test("splitShellCommands keeps redirections apart from the words", () => {
  assert.deepEqual(splitShellCommands("a 'b c' 2>&1 >out d; e|f &>all"), [
    { words: ["a", "b c", "d"], redirected: ["1", "out"] },
    { words: ["e"], redirected: [] },
    { words: ["f"], redirected: ["all"] }
  ]);
  assert.deepEqual(
    splitShellCommands('a "x$(b "c d")y" e').map(({ words }) => words),
    [["b", "c d"], ["a", "x\ufffdy", "e"]]
  );
  // Unterminated quotes end with the text.
  assert.deepEqual(splitShellCommands("a 'b"), [{ words: ["a", "b"], redirected: [] }]);
});
