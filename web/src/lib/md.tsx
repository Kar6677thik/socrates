import { memo } from 'react';
import { renderMd } from './render-md';

/** Strip markdown to a single plain line (list previews). */
export function plain(src: string, max = 180): string {
  const t = src
    .replace(/```[\s\S]*?```/g, ' [code] ')
    .replace(/\$\$[\s\S]*?\$\$/g, ' [math] ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' [image] ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`#>]/g, '')
    .replace(/\{\{\s*blank\s*\}\}/g, '___')
    .replace(/\{\{c\d+::([\s\S]*?)(?:::[\s\S]*?)?\}\}/g, (_m, x: string) => `[${firstAlt(x)}]`)
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

/** One-line markdown preview: math and inline formatting render; code blocks and images become placeholders. */
export const MdLine = memo(function MdLine({ src, className = '' }: { src: string; className?: string }) {
  const line = src
    .replace(/```[\s\S]*?```/g, ' `[code]` ')
    .replace(/\$\$([\s\S]*?)\$\$/g, (_m, x: string) => `$${x.trim()}$`)
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' [image] ')
    .replace(/\{\{\s*blank\s*\}\}/g, '___')
    .replace(/\{\{c\d+::([\s\S]*?)(?:::[\s\S]*?)?\}\}/g, (_m, x: string) => `[${firstAlt(x)}]`)
    .replace(/^#+\s*/gm, '')
    .replace(/\s*\n+\s*/g, ' ')
    .trim();
  return <div className={`md md-line ${className}`} dangerouslySetInnerHTML={{ __html: renderMd(line) }} />;
});

export const Md = memo(function Md({ src, className = '', inline = false }: { src: string; className?: string; inline?: boolean }) {
  return <div className={`md ${inline ? 'md-inline' : ''} ${className}`} dangerouslySetInnerHTML={{ __html: renderMd(src) }} />;
});

/** First cloze alternative. `|` separates alternatives, except inside $...$ math or as `\|`. */
export function firstAlt(s: string): string {
  let cur = '', math = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\' && s[i + 1] === '|' && !math) { cur += '|'; i++; continue; }
    if (ch === '$') math = !math;
    if (ch === '|' && !math) break;
    cur += ch;
  }
  return cur;
}
