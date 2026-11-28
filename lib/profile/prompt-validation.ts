export const PROMPT_MIN = 12;
export const PROMPT_MAX = 160;

/**
 * Why an answer is too thin to show on a card. Returns an error string, or
 * null when the answer is fine. Same function on the client (instant feedback)
 * and the server (the backstop), so the two can never drift.
 */
export function promptAnswerError(answer: string): string | null {
  const value = answer.trim();
  if (value.length < PROMPT_MIN) return "write something real…";
  if (/^\d+$/.test(value)) return "write something real…";

  const compact = value.replace(/\s/g, "");
  if (compact.length > 0) {
    const counts = new Map<string, number>();
    for (const char of compact.toLowerCase()) {
      counts.set(char, (counts.get(char) ?? 0) + 1);
    }
    const most = Math.max(...counts.values());
    if (most / compact.length > 0.6) return "write something real…";
  }

  return null;
}

export function isPromptAnswerValid(answer: string): boolean {
  return promptAnswerError(answer) === null;
}
