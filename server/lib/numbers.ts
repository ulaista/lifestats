// Guard for AI text: every number in it must come from the facts the code computed (no invented statistics).
const ROUND_MIN = new Set([10, 15, 20, 30, 40, 45, 60, 90, 120]);

/**
 * Numbers with 2+ digits (and clock times) the model may quote: only those present in the input.
 * Recommendations may also name round targets ("30 минут", "до 23:30", "8 000 шагов") — not statistics.
 */
export function numbersOk(text: string, source: string, targets = false): boolean {
  const norm = (s: string) => s.replace(/(\d)[\s\u00a0\u202f](?=\d{3}\b)/g, '$1');
  const src = norm(source);
  const nums = norm(text).match(/\d+(?::\d{2}|[.,]\d+)?/g) ?? [];
  return nums.every((n) => {
    if (n.replace(/[.,]\d+$/, '').length < 2 || src.includes(n)) return true;
    if (!targets) return false;
    if (/^\d{1,2}:(00|30)$/.test(n)) return true;
    const v = Number(n.replace(',', '.'));
    return ROUND_MIN.has(v) || (v >= 500 && v % 500 === 0);
  });
}
