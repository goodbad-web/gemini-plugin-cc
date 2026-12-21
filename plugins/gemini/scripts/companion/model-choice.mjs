// Picks the model and effort of a run from the command's options and the saved default.
import {
  baseModelName,
  fitEffortToModel,
  isModelShortcut,
  listAgyModels,
  resolveModelAlias,
  VALID_EFFORTS
} from "../lib/agy.mjs";
import { parseModelSpec } from "../lib/model-spec.mjs";
import { getDefaultModel } from "../lib/state.mjs";

/**
 * Picks the model and effort of a run. The command's own choice wins, as a leading `neon:high`, as
 * `--model`, or as `--effort`. The saved default is one choice: a command that names a model ignores
 * its effort too, because models differ in the efforts they accept, and a command that names only
 * an effort keeps the default model.
 */
export function resolveModelChoice(cwd, options, shorthand) {
  const named = parseModelSpec(options.model);
  const models = [shorthand?.model, named.model].filter(Boolean);
  const efforts = [shorthand?.effort, named.effort, normalizeReasoningEffort(options.effort)].filter(Boolean);
  if (models.length > 1) {
    throw new Error(`Choose one model: the command names both ${models.join(" and ")}.`);
  }
  if (efforts.length > 1) {
    throw new Error(`Choose one effort: the command names both ${efforts.join(" and ")}.`);
  }

  let model = models[0] ?? null;
  let effort = efforts[0] ?? null;
  const usesDefault = !model;
  if (usesDefault) {
    const saved = getDefaultModel();
    effort ??= saved.effort;
    model = saved.model;
  }
  if (model && effort) {
    // agy rejects an effort next to a name that already ends in one.
    model = baseModelName(model);
  }
  if (model && isModelShortcut(model)) {
    const available = listAgyModels(cwd);
    if (available.length === 0) {
      throw Object.assign(
        new Error(`agy did not list any models, so "${model}" could not be matched to one. Run \`/gemini:setup\` to check the sign-in and the connection.`),
        { failureKind: "models-unavailable" }
      );
    }
    try {
      model = resolveModelAlias(model, available);
    } catch (error) {
      throw usesDefault
        ? Object.assign(new Error(`${error.message} It is the saved default; change it with \`/gemini:setup --default-model <model|default>\`.`), { failureKind: "model" })
        : error;
    }
  }
  return { model, ...fitRequestedEffort(cwd, model, effort) };
}

/**
 * Fits `--effort` to what the chosen model offers, as `agy models` lists it, and returns a note
 * for the run's output when it had to change.
 */
function fitRequestedEffort(cwd, model, effort) {
  if (!model || !effort) {
    return { effort, notes: [] };
  }
  let models = [];
  try {
    models = listAgyModels(cwd);
  } catch {
    models = [];
  }
  const fitted = fitEffortToModel(model, effort, models);
  return { effort: fitted.effort, notes: fitted.note ? [fitted.note] : [] };
}

export function normalizeReasoningEffort(effort) {
  if (effort == null || !String(effort).trim()) {
    return null;
  }
  const normalized = String(effort).trim().toLowerCase();
  if (!VALID_EFFORTS.includes(normalized)) {
    throw new Error(`Unsupported reasoning effort "${effort}". Use one of: ${VALID_EFFORTS.join(", ")}.`);
  }
  return normalized;
}
