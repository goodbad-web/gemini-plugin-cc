/**
 * What the stop-time review gate remembers for each Claude session: how many stops in a row it
 * blocked, and where HEAD was when the last stop went through (`head`, `headAt`), so that commits
 * made since then are reviewed too. `head` is null when there was no commit yet.
 */
import { getHeadCommit } from "./git.mjs";
import { readStateFile, updateStateFile } from "./state.mjs";

const GATE_STATE_FILE = "review-gate.json";
const GATE_STATE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function sessionsOf(data) {
  return data.sessions && typeof data.sessions === "object" ? data.sessions : {};
}

/** @returns {{ consecutiveBlocks?: number, head?: string | null, headAt?: number } | null} */
export function readGateSession(workspaceRoot, sessionKey) {
  return sessionsOf(readStateFile(workspaceRoot, GATE_STATE_FILE))[sessionKey] ?? null;
}

/** Changes a session's entry and drops the entries of sessions that have not stopped for a week. */
export function updateGateSession(workspaceRoot, sessionKey, patch) {
  updateStateFile(workspaceRoot, GATE_STATE_FILE, (data) => {
    const now = Date.now();
    const recent = Object.entries(sessionsOf(data)).filter(([, entry]) => entry && now - Number(entry.updatedAt ?? 0) <= GATE_STATE_MAX_AGE_MS);
    data.sessions = Object.fromEntries(recent);
    data.sessions[sessionKey] = { ...data.sessions[sessionKey], ...patch, updatedAt: now };
  });
}

/** Gives the gate a commit to compare with at the end of the session's current turn. */
export function recordReviewBaseline(cwd, workspaceRoot, sessionKey) {
  updateGateSession(workspaceRoot, sessionKey, { head: getHeadCommit(cwd), headAt: Date.now() });
}
