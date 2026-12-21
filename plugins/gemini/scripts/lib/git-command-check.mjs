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
// A setting that defines a git alias, as in `-c alias.c=commit` or `git config alias.c commit`: the
// alias could then run any of the subcommands above.
const GIT_ALIAS_SETTING = /^alias\./i;
const GIT_ALIAS_DEFINED = "git config alias.*";
// Two words of a `git clone` that define one, as in `-c alias.c=commit` or `--config=alias.c=commit`.
const GIT_CLONE_ALIAS = /(?:^(?:-[a-z]*c|--conf[a-z]*) | -[a-z]*c| --conf[a-z]*=)alias\./i;
// The same through the environment, which may be set in an earlier command.
const GIT_ALIAS_ENVIRONMENT = /^GIT_CONFIG_(?:KEY_\d+|PARAMETERS)=.*alias\./i;
// Global git options that take their value as the next argument.
const GIT_OPTIONS_WITH_VALUE = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env", "--super-prefix", "--attr-source"]);
// The same for xargs, and programs that run the command that follows them.
const XARGS_OPTION_WITH_VALUE = /^(?:-[0oprtx]*[adEIJLnPRsS]|--(?:arg-file|delimiter|max-args|max-chars|max-procs|process-slot-var))$/;
const COMMAND_WRAPPERS = new Set(["caffeinate", "command", "doas", "env", "exec", "ionice", "nice", "nohup", "setsid", "stdbuf", "sudo", "time", "timeout"]);
const ENVIRONMENT_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
// A quoted word can hold a whole command line, as in `sh -c "git push"`.
const NESTED_COMMAND = /[\s;|&()<>`"'\\]/;
const MAX_NESTING = 8;
// Stands in a word for the output of `$(...)`, backticks, or `<(...)`, known only at run time.
const SUBSTITUTED = "\ufffd";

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
    const numeric = /^(?:x([0-9a-fA-F]{1,2})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8})|([0-7]{1,3}))/.exec(text.slice(index + 1, index + 10));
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

/** Reads the backtick substitution whose content starts at `start`. */
function readBackticks(text, start, inDoubleQuotes) {
  let end = start;
  while (end < text.length && text[end] !== "`") {
    end += text[end] === "\\" ? 2 : 1;
  }
  return { value: text.slice(start, end).replace(inDoubleQuotes ? /\\([\\`$"])/g : /\\([\\`$])/g, "$1"), end: end + 1 };
}

/**
 * Reads the here-document that starts at `start`, up to the line with its delimiter. In a
 * substitution, bash also ends it at a delimiter right before the closing parenthesis.
 */
function readHeredoc(text, start, { delimiter, stripTabs }, inParentheses) {
  let line = start;
  while (line < text.length) {
    const newline = text.indexOf("\n", line);
    const end = newline < 0 ? text.length : newline;
    const content = stripTabs ? text.slice(line, end).replace(/^\t+/, "") : text.slice(line, end);
    if (content === delimiter) {
      return { value: text.slice(start, line), end: Math.min(end + 1, text.length) };
    }
    if (inParentheses && content.startsWith(delimiter) && /^[ \t]*\)/.test(content.slice(delimiter.length))) {
      return { value: text.slice(start, line), end: text.indexOf(")", end - content.length + delimiter.length) };
    }
    line = end + 1;
  }
  // Without its delimiter it is none, as in `$((1 << 3))`, or its text runs on to the end. Either way
  // it is read with what follows.
  return { value: "", end: start };
}

/**
 * Splits a command line into commands and each command into words, with quotes and backslashes
 * removed as the shell removes them. The targets of redirections come back in `redirected`, apart
 * from the words, because `git >log push` still runs `git push`. The commands inside a substitution
 * are listed on their own, and the word that holds it continues: `git -C $(pwd) push` is one command.
 * Here-documents and comments are read as commands too, because `bash <<EOF` runs them, but on their
 * own: an apostrophe in them opens no quote in the commands that follow.
 * @returns {{ words: string[], redirected: string[] }[]}
 */
export function splitShellCommands(commandLine) {
  /** @type {{ words: string[], redirected: string[] }[]} */
  const commands = [];
  // `$IFS` is a common stand-in for a space.
  readCommands(String(commandLine ?? "").replace(/\$(?:\{IFS\}|IFS\b)/g, " "), 0, commands);
  return commands;
}

/**
 * Adds the commands from `start` on to `commands` and returns where they end: after the closing
 * parenthesis when `inParentheses`, else at the end of the text. `heredocs` are the here-documents
 * that start at the next line, which may come after the parenthesis.
 * @param {{ inParentheses?: boolean, inComment?: boolean, heredocs?: { delimiter: string, stripTabs: boolean }[] }} [options]
 */
function readCommands(text, start, commands, options = {}) {
  const { inParentheses = false, inComment = false, heredocs = [] } = options;
  let current = { words: [], redirected: [] };
  let word = "";
  let inWord = false;
  let nextIsRedirected = false;
  /** The here-document whose delimiter is the next word. */
  let openHeredoc = null;

  const endWord = () => {
    if (inWord) {
      (nextIsRedirected ? current.redirected : current.words).push(word);
      if (openHeredoc) {
        heredocs.push({ ...openHeredoc, delimiter: word });
      }
      nextIsRedirected = false;
      openHeredoc = null;
    }
    word = "";
    inWord = false;
  };
  const endCommand = () => {
    endWord();
    nextIsRedirected = false;
    openHeredoc = null;
    if (current.words.length > 0 || current.redirected.length > 0) {
      commands.push(current);
    }
    current = { words: [], redirected: [] };
  };
  let index = start;
  /** Reads the substitution at `index`, if there is one, in place of a part of the word. */
  const readSubstitution = (inDoubleQuotes) => {
    if (text[index] === "`") {
      const { value, end } = readBackticks(text, index + 1, inDoubleQuotes);
      readCommands(value, 0, commands);
      index = end;
    } else if (text[index + 1] === "(" && (text[index] === "$" || (!inDoubleQuotes && /[<>]/.test(text[index])))) {
      index = readCommands(text, index + 2, commands, { inParentheses: true, inComment, heredocs });
    } else {
      return false;
    }
    word += SUBSTITUTED;
    inWord = true;
    return true;
  };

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
        } else if (!readSubstitution(true)) {
          word += text[index];
          index += 1;
        }
      }
      index += 1;
    } else if (readSubstitution(false)) {
      continue;
    } else if (char === "<" || char === ">") {
      // The digits of `2>file` belong to the redirection.
      if (/^\d+$/.test(word)) {
        word = "";
        inWord = false;
      }
      endWord();
      const operator = index;
      while (/[<>&|]/.test(text[index] ?? "")) {
        index += 1;
      }
      nextIsRedirected = true;
      if (text.slice(operator, index) === "<<") {
        const stripTabs = text[index] === "-";
        openHeredoc = { stripTabs };
        index += stripTabs ? 1 : 0;
      }
    } else if (char === "#" && !inWord && !nextIsRedirected && !inComment) {
      const newline = text.indexOf("\n", index);
      const end = newline < 0 ? text.length : newline;
      readCommands(text.slice(index + 1, end), 0, commands, { inComment: true });
      index = end;
    } else if (char === "&" && next === ">") {
      endWord();
      index += 1;
    } else if (char === "(") {
      endCommand();
      index = readCommands(text, index + 1, commands, { inParentheses: true, inComment, heredocs });
    } else if (/[;|&\n)]/.test(char)) {
      endCommand();
      index += 1;
      if (char === ")" && inParentheses) {
        return index;
      }
      if (char === "\n") {
        for (const heredoc of heredocs.splice(0)) {
          const { value, end } = readHeredoc(text, index, heredoc, inParentheses);
          readCommands(value, 0, commands);
          index = end;
        }
      }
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
  return index;
}

function commandName(word, ignoreCase) {
  const name = path.basename(word).replace(/\.exe$/i, "");
  return ignoreCase ? name.toLowerCase() : name;
}

function guardedSubcommand(subcommand, rest) {
  if (subcommand === "config" && rest.some((word) => GIT_ALIAS_SETTING.test(word))) {
    return GIT_ALIAS_DEFINED;
  }
  // `git clone -c` saves the setting in the new repository.
  if (subcommand === "clone" && rest.some((word, index) => GIT_CLONE_ALIAS.test(`${rest[index - 1] ?? ""} ${word}`))) {
    return GIT_ALIAS_DEFINED;
  }
  if (GUARDED_GIT_SUBCOMMANDS.has(subcommand)) {
    return `git ${subcommand}`;
  }
  const actions = Object.hasOwn(GUARDED_GIT_ACTIONS, subcommand) ? GUARDED_GIT_ACTIONS[subcommand] : null;
  const action = actions ? rest.find((word) => actions.has(word)) : null;
  return action ? `git ${subcommand} ${action}` : null;
}

/** Whether the xargs at `start` runs the word at `index`, and does not just pass it on. */
function xargsRuns(words, names, start, index) {
  let cursor = start + 1;
  while (cursor < index && (words[cursor] === "" || words[cursor].startsWith("-"))) {
    cursor += XARGS_OPTION_WITH_VALUE.test(words[cursor]) ? 2 : 1;
  }
  // The options of `env`, `timeout`, and the like are not worth telling apart from the command.
  return cursor === index || (cursor < index && COMMAND_WRAPPERS.has(names[cursor]));
}

function findInWords(shellWords, ignoreCase) {
  // The output of a substitution may be empty: `git push$(true)` pushes, and so does `git $(true) push`.
  const words = shellWords.map((word) => word.replaceAll(SUBSTITUTED, ""));
  const names = words.map((word) => commandName(word, ignoreCase));
  if (words.some((word) => GIT_ALIAS_ENVIRONMENT.test(word))) {
    return GIT_ALIAS_DEFINED;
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
    while (cursor < words.length && (words[cursor] === "" || words[cursor].startsWith("-"))) {
      const option = words[cursor];
      const setting = option === "-c" || option === "--config-env" ? words[cursor + 1] : option.replace(/^--config-env=/, "");
      if (GIT_ALIAS_SETTING.test(setting ?? "")) {
        return GIT_ALIAS_DEFINED;
      }
      cursor += GIT_OPTIONS_WITH_VALUE.has(option) ? 2 : 1;
    }
    if (cursor >= words.length) {
      // `echo push | xargs git`: the subcommand comes from the input.
      if (names.slice(0, index).some((name, start) => name === "xargs" && xargsRuns(words, names, start, index))) {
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
 * runs, or `git config alias.*` when it defines a git alias, else null. Command substitutions and
 * words that hold a command line themselves, as in `sh -c "git push"`, are checked too. Existing
 * aliases, scripts, and commands built at run time (`eval`, variables, globs, braces) are not, so
 * this is a guardrail.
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
