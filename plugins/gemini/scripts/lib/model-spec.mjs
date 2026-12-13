import { isModelShortcut, VALID_EFFORTS } from "./agy.mjs";

/**
 * Splits `<model>:<effort>`, `:<effort>`, or a plain model name. A value whose part after the colon
 * is not an effort stays a model name, unless the part before it can only mean a shortcut.
 * @returns {{ model: string | null, effort: string | null }}
 */
export function parseModelSpec(value) {
  const text = String(value ?? "").trim();
  const separator = text.lastIndexOf(":");
  if (separator === -1) {
    return { model: text || null, effort: null };
  }
  const model = text.slice(0, separator).trim();
  const effort = text.slice(separator + 1).trim().toLowerCase();
  if (VALID_EFFORTS.includes(effort)) {
    return { model: model || null, effort };
  }
  if (!model || isModelShortcut(model)) {
    throw new Error(`Unsupported reasoning effort "${effort}" in "${text}". Use one of: ${VALID_EFFORTS.join(", ")}.`);
  }
  return { model: text, effort: null };
}

/**
 * Takes a leading `neon:high` or `:high` off a command's free text. Only the first word counts, and
 * only with a colon, so review focus or a task such as "flash the firmware" stays text.
 * @param {string[]} positionals
 * @returns {{ spec: { model: string | null, effort: string | null } | null, rest: string[] }}
 */
export function takeModelShorthand(positionals) {
  const [first, ...rest] = positionals;
  const match = /^([\w.-]*):([a-z]+)$/i.exec(first ?? "");
  if (!match) {
    return { spec: null, rest: positionals };
  }
  const [, model, effort] = match;
  const known = VALID_EFFORTS.includes(effort.toLowerCase());
  // A shortcut with a mistyped effort is an error, not text: the run would use the wrong model.
  if (isModelShortcut(model) || (known && (!model || /^(gemini|claude)-/i.test(model)))) {
    return { spec: parseModelSpec(first), rest };
  }
  return { spec: null, rest: positionals };
}
