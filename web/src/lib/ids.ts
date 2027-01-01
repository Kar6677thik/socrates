/** "2104-2133, 2140" -> [2104..2133, 2140] */
export function parseIds(text: string): number[] | null {
  const out: number[] = [];
  for (const part of text.split(/[\s,]+/).filter(Boolean)) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!m) return null;
    const a = Number(m[1]), b = m[2] ? Number(m[2]) : a;
    if (b < a || b - a > 500) return null;
    for (let i = a; i <= b; i++) out.push(i);
  }
  return out;
}
