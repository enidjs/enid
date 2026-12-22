/**
 * Where two texts differ, for change-values.ts to mark: each edit on its own, word by word, so two
 * edits far apart are two marks and what stands between them is not one.
 *
 * The shortest list of edits (Myers), with the work bounded by the texts' length: when they have too
 * little in common to be worth comparing, everything between their common start and end is one edit.
 */

/** One edit: characters [from, to) of the old text, and of the new one in their place. */
export interface Edit {
  old: readonly [number, number];
  now: readonly [number, number];
}

const WORD = /[\p{L}\p{M}\p{N}]/u;

/** A run of letters and digits is one token; any other character is one of its own. */
function tokens(chars: readonly string[], from: number, to: number): { at: number[]; words: string[] } {
  const at: number[] = [];
  const words: string[] = [];
  for (let i = from; i < to;) {
    let end = i + 1;
    if (WORD.test(chars[i] as string)) while (end < to && WORD.test(chars[end] as string)) end++;
    at.push(i);
    words.push(chars.slice(i, end).join(""));
    i = end;
  }
  at.push(to);
  return { at, words };
}

/** The edits that turn the words `a` into `b`, in order, or null when finding them takes too long. */
function compare(a: readonly string[], b: readonly string[]): Edit[] | null {
  const [n, m] = [a.length, b.length];
  let work = Math.min(20 * (n + m) + 10_000, 3_000_000);
  /** For each number of edits, how far along `a` each diagonal got: entry i is diagonal i - edits. */
  const reached: Int32Array[] = [];
  const far = (edits: number, k: number) => (k < -edits || k > edits ? -1 : (reached[edits]?.[k + edits] ?? -1));
  /** Whether diagonal k is best reached with a word of `b` added (or else with one of `a` removed). */
  const adds = (edits: number, k: number) => k === -edits || (k !== edits && far(edits - 1, k - 1) < far(edits - 1, k + 1));
  for (let d = 0; ; d++) {
    const row = new Int32Array(2 * d + 1).fill(-1);
    reached.push(row);
    for (let k = -d; k <= d; k += 2) {
      let x = d === 0 ? 0 : adds(d, k) ? far(d - 1, k + 1) : far(d - 1, k - 1) + 1;
      while (x < n && x - k < m && a[x] === b[x - k]) {
        x++;
        work--;
      }
      row[k + d] = x;
      if (x < n || x - k < m) continue;
      // Both ends reached: walk back through what got here.
      const edits: Edit[] = [];
      for (let [e, k1] = [d, n - m]; e > 0; e--) {
        const add = adds(e, k1);
        k1 += add ? 1 : -1;
        const x1 = far(e - 1, k1);
        const y1 = x1 - k1;
        const next = edits[0];
        const [toX, toY] = add ? [x1, y1 + 1] : [x1 + 1, y1];
        // Edits that touch are one.
        if (next && next.old[0] === toX && next.now[0] === toY) edits[0] = { old: [x1, next.old[1]], now: [y1, next.now[1]] };
        else edits.unshift({ old: [x1, toX], now: [y1, toY] });
      }
      return edits;
    }
    work -= 2 * d + 1;
    if (work < 0) return null;
  }
}

/** Every edit between two texts, given as their characters, in order. */
export function textEdits(a: readonly string[], b: readonly string[]): Edit[] {
  const [la, lb] = [a.length, b.length];
  /** The edit [from, toA) to [fromB, toB) without what both sides start and end with; null when nothing is left. */
  const trim = ([x0, x1]: readonly [number, number], [y0, y1]: readonly [number, number]): Edit | null => {
    while (x0 < x1 && y0 < y1 && a[x0] === b[y0]) [x0, y0] = [x0 + 1, y0 + 1];
    while (x0 < x1 && y0 < y1 && a[x1 - 1] === b[y1 - 1]) [x1, y1] = [x1 - 1, y1 - 1];
    return x0 === x1 && y0 === y1 ? null : { old: [x0, x1], now: [y0, y1] };
  };
  const whole = trim([0, la], [0, lb]);
  if (!whole) return [];
  // Back to where the words at both ends start and finish, so a word is compared whole.
  let [start, end] = [whole.old[0], la - whole.old[1]];
  while (start > 0 && WORD.test(a[start - 1] as string)) start--;
  while (end > 0 && WORD.test(a[la - end] as string)) end--;
  const [ta, tb] = [tokens(a, start, la - end), tokens(b, start, lb - end)];
  const edits = compare(ta.words, tb.words);
  if (!edits) return [whole];
  const at = (t: number[], i: number) => t[i] as number;
  return edits.flatMap((e) => trim([at(ta.at, e.old[0]), at(ta.at, e.old[1])], [at(tb.at, e.now[0]), at(tb.at, e.now[1])]) ?? []);
}
