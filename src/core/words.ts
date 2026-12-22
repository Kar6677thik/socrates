/** Word-by-word comparison for dictation and speech. */

const SMALL = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve'];

/** Lower-case words without punctuation; small numbers as words, since speech services write "5" for "five". */
export function words(s: string): string[] {
  return s.normalize('NFKC').toLowerCase().replace(/[‘’`]/g, "'").replace(/[-–—/]/g, ' ').replace(/[^\p{L}\p{N}\p{M}'\s]/gu, '')
    .split(/\s+/).map((w) => w.replace(/^'+|'+$/g, '')).filter(Boolean).map((w) => (/^\d+$/.test(w) && Number(w) <= 12 ? SMALL[Number(w)] : w));
}

export interface WordDiff { w: string; s: 'ok' | 'wrong' | 'missing' | 'extra'; said?: string }

/** Minimal edits from what was meant to what was given. accuracy = 1 - edits / words meant, never below 0. */
export function compareWords(meant: string, given: string): { accuracy: number; diff: WordDiff[] } {
  const a = words(meant).slice(0, 600), b = words(given).slice(0, 900);
  const d = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = 0; i <= a.length; i++) d[i][0] = i;
  for (let j = 0; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1), d[i - 1][j] + 1, d[i][j - 1] + 1);
  const diff: WordDiff[] = [];
  let i = a.length, j = b.length;
  while (i || j) {
    if (i && j && d[i][j] === d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)) {
      i--; j--;
      diff.push(a[i] === b[j] ? { w: a[i], s: 'ok' } : { w: a[i], s: 'wrong', said: b[j] });
    } else if (i && d[i][j] === d[i - 1][j] + 1) diff.push({ w: a[--i], s: 'missing' });
    else diff.push({ w: b[--j], s: 'extra' });
  }
  return { accuracy: a.length ? Math.max(0, 1 - d[a.length][b.length] / a.length) : 0, diff: diff.reverse() };
}

const FILLERS = /\b(?:um+|uh+|erm+|er|hmm+|you know|i mean|basically|actually)\b/gi;
export function speechStats(transcript: string, seconds: number) {
  const n = words(transcript).length;
  return { words: n, seconds: Math.round(seconds), wpm: seconds >= 1 ? Math.round((n / seconds) * 60) : null, fillers: (transcript.match(FILLERS) ?? []).length };
}
