/**
 * Puts text into a code fence that the text cannot close: the fence is longer than any run of
 * backticks in it. The text comes from Gemini or the repository, and whatever follows the block
 * must not look like a part of it, nor the other way round.
 */
export function fencedBlock(text, language = "") {
  const content = String(text ?? "");
  const longestRun = Math.max(0, ...[...content.matchAll(/`{3,}/g)].map((match) => match[0].length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  return `${fence}${language}\n${content}\n${fence}`;
}
