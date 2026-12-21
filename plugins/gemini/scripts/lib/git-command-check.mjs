// Finds git commands that create, move, or publish commits in a shell command line, for the tool
// guard (agy-guard.mjs). It approximates the shell and never runs anything.
import path from "node:path";

// Subcommands that create commits, move branches to them, or publish them. Plain `git commit` and
// `git push` are the common ones; the others reach the same result.
const GUARDED_GIT_SUBCOMMANDS = new Set([
  "commit",
  "commit-tree",
  "merge",
  "cherry-pick",
  "revert",
  "rebase",
  "am",
  "pull",
  "update-ref",
  "filter-branch",
  "filter-repo",
  "fast-import",
  "push",
  "send-pack",
  "http-push",
  "send-email"
]);
// Subcommands of which only some actions do the same.
const GUARDED_GIT_ACTIONS = Object.freeze({
  subtree: new Set(["add", "merge", "pull", "push"]),
  svn: new Set(["dcommit", "commit-diff", "set-tree", "branch", "tag"]),
  p4: new Set(["submit"])
});
// A word that defines a git alias, as in `-c alias.c=commit` or `git config alias.c commit`: the
// alias could then run any of the subcommands above.
const GIT_ALIAS_DEFINITION = /(?:^|=)alias\./i;
// The same through the environment, which may be set in an earlier command.
const GIT_ALIAS_ENVIRONMENT = /^GIT_CONFIG_(?:KEY_\d+|PARAMETERS)=.*alias\./i;
// Global git options that take their value as the next argument.
const GIT_OPTIONS_WITH_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env", "--super-prefix", "--attr-source"]);
const ENVIRONMENT_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
// A quoted word can hold a whole command line, as in `sh -c "git push"`.
const NESTED_COMMAND = /[\s;|&()<>`"'\\]/;
const MAX_NESTING = 8;

const ANSI_C_ESCAPES = { a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };

/** Reads the `$'...'` string whose content starts at `start`. */
function readAnsiCString(text, start) {
  let value = "";
  let index = start;
  while (index < text.length && text[index] !== "'") {
    if (text[index] !== "\\") {
      value += text[index];
      index += 1;
      continue;
    }
    const numeric = /^(?:x([0-9a-f]{1,2})|u([0-9a-f]{1,4})|U([0-9a-f]{1,8})|([0-7]{1,3}))/i.exec(text.slice(index + 1, index + 10));
    if (numeric) {
      const code = numeric[4] !== undefined ? Number.parseInt(numeric[4], 8) : Number.parseInt(numeric[1] ?? numeric[2] ?? numeric[3], 16);
      value += code <= 0x10ffff ? String.fromCodePoint(code) : "";
      index += 1 + numeric[0].length;
      continue;
    }
    const escaped = text[index + 1] ?? "";
    value += ANSI_C_ESCAPES[escaped] ?? escaped;
    index += 2;
  }
  return { value, end: index + 1 };
}

/**
 * Splits a command line into commands and each command into words, with quotes and backslashes
 * removed as the shell removes them. The targets of redirections come back in `redirected`, apart
 * from the words, because `git >log push` still runs `git push`.
 * @returns {{ words: string[], redirected: string[] }[]}
 */
export function splitShellCommands(commandLine) {
  // `$IFS` is a common stand-in for a space.
  const text = String(commandLine ?? "").replace(/\$(?:\{IFS\}|IFS\b)/g, " ");
  const commands = [];
  let current = { words: [], redirected: [] };
  let word = "";
  let inWord = false;
  let nextIsRedirected = false;

  const endWord = () => {
    if (inWord) {
      (nextIsRedirected ? current.redirected : current.words).push(word);
      nextIsRedirected = false;
    }
    word = "";
    inWord = false;
  };
  const endCommand = () => {
    endWord();
    nextIsRedirected = false;
    if (current.words.length > 0 || current.redirected.length > 0) {
      commands.push(current);
    }
    current = { words: [], redirected: [] };
  };

  let index = 0;
  while (index < text.length) {
    const char = text[index];
    const next = text[index + 1];
    if (char === "\\") {
      // A backslash before a line break joins the lines.
      if (next !== "\n") {
        word += next ?? "";
        inWord = true;
      }
      index += 2;
    } else if (char === "'") {
      const end = text.indexOf("'", index + 1);
      word += text.slice(index + 1, end < 0 ? text.length : end);
      inWord = true;
      index = end < 0 ? text.length : end + 1;
    } else if (char === "$" && next === "'") {
      const { value, end } = readAnsiCString(text, index + 2);
      word += value;
      inWord = true;
      index = end;
    } else if (char === '"' || (char === "$" && next === '"')) {
      index += char === "$" ? 2 : 1;
      inWord = true;
      while (index < text.length && text[index] !== '"') {
        if (text[index] === "\\" && /["\\$`\n]/.test(text[index + 1] ?? "")) {
          word += text[index + 1] === "\n" ? "" : text[index + 1];
          index += 2;
        } else {
          word += text[index];
          index += 1;
        }
      }
      index += 1;
    } else if ((char === "<" || char === ">") && next !== "(") {
      // The digits of `2>file` belong to the redirection.
      if (/^\d+$/.test(word)) {
        word = "";
        inWord = false;
      }
      endWord();
      while (/[<>&|]/.test(text[index] ?? "")) {
        index += 1;
      }
      nextIsRedirected = true;
    } else if (char === "&" && next === ">") {
      endWord();
      index += 1;
    } else if (/[;|&\n()`]/.test(char) || ((char === "$" || char === "<" || char === ">") && next === "(")) {
      endCommand();
      index += 1;
    } else if (/\s/.test(char)) {
      endWord();
      index += 1;
    } else {
      word += char;
      inWord = true;
      index += 1;
    }
  }
  endCommand();
  return commands;
}

function commandName(word, ignoreCase) {
  const name = path.basename(word).replace(/\.exe$/i, "");
  return ignoreCase ? name.toLowerCase() : name;
}

function guardedSubcommand(subcommand, rest) {
  if (GUARDED_GIT_SUBCOMMANDS.has(subcommand)) {
    return `git ${subcommand}`;
  }
  const actions = Object.hasOwn(GUARDED_GIT_ACTIONS, subcommand) ? GUARDED_GIT_ACTIONS[subcommand] : null;
  const action = actions ? rest.find((word) => actions.has(word)) : null;
  return action ? `git ${subcommand} ${action}` : null;
}

function findInWords(words, ignoreCase) {
  const names = words.map((word) => commandName(word, ignoreCase));
  if (words.some((word) => GIT_ALIAS_ENVIRONMENT.test(word)) || (names.includes("git") && words.some((word) => GIT_ALIAS_DEFINITION.test(word)))) {
    return "git config alias.*";
  }
  const first = words.findIndex((word) => !ENVIRONMENT_ASSIGNMENT.test(word));
  for (let index = 0; index < words.length; index += 1) {
    // `git push` also exists as the program git-push in git's own folder.
    if (names[index].startsWith("git-") && (index === first || path.basename(path.dirname(words[index])) === "git-core")) {
      const guarded = guardedSubcommand(names[index].slice("git-".length), words.slice(index + 1));
      if (guarded) {
        return guarded;
      }
    }
    if (names[index] !== "git") {
      continue;
    }
    let cursor = index + 1;
    while (cursor < words.length && words[cursor].startsWith("-")) {
      cursor += GIT_OPTIONS_WITH_VALUE.has(words[cursor]) ? 2 : 1;
    }
    if (cursor >= words.length) {
      // `echo push | xargs git`: the subcommand comes from the input.
      if (names.slice(0, index).includes("xargs")) {
        return "xargs git";
      }
      continue;
    }
    const subcommand = ignoreCase ? words[cursor].toLowerCase() : words[cursor];
    const guarded = guardedSubcommand(subcommand, words.slice(cursor + 1));
    if (guarded) {
      return guarded;
    }
  }
  return null;
}

/**
 * Returns the guarded git command (`git commit`, `git push`, `git merge`, ...) that the command line
 * runs, or `git config alias.*` when it defines a git alias, else null. Words that hold a command
 * line themselves, as in `sh -c "git push"`, are checked too. Existing aliases, scripts, and
 * commands built at run time (`eval`, variables, globs, braces) are not, so this is a guardrail.
 */
export function findGuardedGitCommand(commandLine, platform = process.platform, depth = 0) {
  // On macOS and Windows, `GIT push` runs git as well.
  const ignoreCase = platform === "darwin" || platform === "win32";
  const text = String(commandLine ?? "");
  for (const { words, redirected } of splitShellCommands(text)) {
    const guarded = findInWords(words, ignoreCase);
    if (guarded) {
      return guarded;
    }
    if (depth >= MAX_NESTING) {
      continue;
    }
    for (const word of [...words, ...redirected]) {
      const nested = word !== text && NESTED_COMMAND.test(word) ? findGuardedGitCommand(word, platform, depth + 1) : null;
      if (nested) {
        return nested;
      }
    }
  }
  return null;
}
