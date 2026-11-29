/**
 * Markdown paragraphs that formatters leave as they are.
 *
 * pls writes into CHANGELOG.md, and projects format that file with their own
 * tools afterwards: deno fmt, dprint, Prettier. Those reflow a paragraph to
 * their line width, which pls does not know, so prose written by pls would
 * show up as a change on the next format run, or fail `deno fmt --check`.
 *
 * A paragraph whose lines end in hard breaks (a backslash before the line
 * end) is not reflowed: formatters keep every hard break, and only split a
 * line that is longer than their width. hardWrappedParagraph writes such a
 * paragraph with lines of at most HARD_WRAP_WIDTH columns. It renders as the
 * lines it was written in, which for commit message text is how its author
 * wrapped it.
 *
 * Checked against deno 2.9.8 (dprint-plugin-markdown) with proseWrap always,
 * never and preserve at widths 80 to 120, Prettier 3.3 with all three prose
 * wrap modes, and cmark-gfm, which GitHub renders with
 * (src/lib/markdown_test.ts runs the deno fmt part).
 */

/**
 * No line of a hard-wrapped paragraph, indentation included, is longer than
 * this. It is the default width of deno fmt, dprint's Markdown plugin and
 * Prettier; formatters set to it or more leave the paragraph unchanged. Text
 * wrapped at 72 columns, as git's conventions have commit messages, keeps
 * its own line breaks.
 */
export const HARD_WRAP_WIDTH = 80;

/**
 * `text` as a hard-wrapped Markdown paragraph, each line prefixed with
 * `indent`. The line breaks of `text` are kept; a line too long for
 * HARD_WRAP_WIDTH is wrapped at spaces, never inside a code span. A single
 * word longer than the width gets a line of its own.
 *
 * For a list item, pass the indentation of its content and put the marker
 * over the first line's indentation.
 */
export function hardWrappedParagraph(text: string, indent: string): string {
  // The width of a line as written, with the hard break's backslash (one too
  // many for the last line) and what escaping adds.
  const written = (line: string): number =>
    indent.length + escapeBlockStart(line).length + (endsWithBackslash(line) ? 1 : 0) + 1;
  const lines: string[] = [];

  let line = '';
  for (const unit of splitUnits(text.trim())) {
    if (unit === LINE_BREAK) {
      if (line) lines.push(line);
      line = '';
      continue;
    }
    const word = autolinkToMarkdownLink(unit);
    if (line && written(`${line} ${word}`) > HARD_WRAP_WIDTH) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) lines.push(line);

  return lines
    .map(escapeBlockStart)
    .map((line, i) => {
      if (i === lines.length - 1) return `${indent}${line}`;
      // A line that already ends in an unescaped backslash would turn the
      // hard break into an escaped backslash; escape it first.
      return `${indent}${line}${endsWithBackslash(line) ? '\\' : ''}\\`;
    })
    .join('\n');
}

/** Whether `line` ends in a backslash that escapes nothing yet. */
function endsWithBackslash(line: string): boolean {
  return /(?:^|[^\\])(?:\\\\)*\\$/.test(line);
}

/** Marks a line break of the source text in the units of splitUnits. */
const LINE_BREAK = '\n';

/**
 * The words of a text, split at spaces, with LINE_BREAK where the text has a
 * line break. A code span stays one unit, spaces included, even across a line
 * break of the source (which Markdown reads as a space): a break inside it
 * would end up as a backslash in the code.
 */
function splitUnits(text: string): string[] {
  const units: string[] = [];
  let current = '';
  const flush = () => {
    if (current) units.push(current);
    current = '';
  };
  let i = 0;

  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length && text[i + 1] !== '\n') {
      current += text.slice(i, i + 2);
      i += 2;
    } else if (ch === '`') {
      const run = backtickRunLength(text, i);
      const close = closingBacktickRun(text, i + run, run);
      const end = close === -1 ? i + run : close + run;
      current += text.slice(i, end).replace(/\s*\n\s*/g, ' ');
      i = end;
    } else if (ch === '\n') {
      flush();
      units.push(LINE_BREAK);
      i++;
    } else if (ch === ' ' || ch === '\t') {
      flush();
      i++;
    } else {
      current += ch;
      i++;
    }
  }
  flush();
  return units;
}

function backtickRunLength(line: string, start: number): number {
  let end = start;
  while (line[end] === '`') end++;
  return end - start;
}

/** Start of the next run of exactly `length` backticks from `from`, or -1. */
function closingBacktickRun(line: string, from: number, length: number): number {
  for (let i = line.indexOf('`', from); i !== -1; i = line.indexOf('`', i)) {
    const run = backtickRunLength(line, i);
    if (run === length) return i;
    i += run;
  }
  return -1;
}

// An extended autolink of GitHub Flavored Markdown: at the start of a word or
// after one of ( * _ ~, "http://", "https://" or "www." followed by a valid
// domain, up to a space or "<". GitHub (cmark-gfm) takes a backslash right
// after it into the link, which loses a hard break; deno fmt moves a
// backslash written after a space back against the link. In <angle brackets>,
// or as [text](url) for "www.", the link ends where it should.
const AUTOLINK_REGEX = /^([(*_~]*)(https?:\/\/|www\.)([^<]*)(.*)$/;

/**
 * Whether `text` starts with a domain as GFM requires for an extended
 * autolink: segments of letters, digits, "_" and "-" separated by ".", at
 * least one ".", and no "_" in the last two segments.
 */
function startsWithValidDomain(text: string): boolean {
  const domain = /^[A-Za-z0-9_.-]*/.exec(text)![0].replace(/\.+$/, '');
  const segments = domain.split('.');
  return segments.length >= 2 && segments.every((segment) => segment.length > 0) &&
    segments.slice(-2).every((segment) => !segment.includes('_'));
}

// Characters GFM leaves out of the end of an extended autolink.
const AUTOLINK_TRAILING = '?!.,:*_~';

function autolinkToMarkdownLink(unit: string): string {
  if (unit.startsWith('`')) return unit;
  const match = AUTOLINK_REGEX.exec(unit);
  if (!match) return unit;
  const [, before, prefix, rest, after] = match;
  if (!startsWithValidDomain(prefix === 'www.' ? `www.${rest}` : rest)) return unit;

  let link = prefix + rest;
  for (;;) {
    const last = link[link.length - 1];
    if (AUTOLINK_TRAILING.includes(last)) {
      link = link.slice(0, -1);
    } else if (last === ')' && count(link, ')') > count(link, '(')) {
      link = link.slice(0, -1);
    } else {
      break;
    }
  }

  // An angle-bracket link cannot hold ">"; such a rare link stays as written.
  if (link.includes('>')) return unit;

  const trailing = (prefix + rest).slice(link.length) + after;
  const rendered = prefix === 'www.' ? `[${link}](http://${link})` : `<${link}>`;
  return `${before}${rendered}${trailing}`;
}

function count(text: string, char: string): number {
  return text.split(char).length - 1;
}

/**
 * A line of a paragraph that would start another block (a list item, a
 * heading, a quote, a rule, a heading underline, a code fence) with its first
 * marker escaped, so that it stays text.
 */
function escapeBlockStart(line: string): string {
  if (/^\d{1,9}[.)](\s|$)/.test(line)) return line.replace(/^(\d+)([.)])/, '$1\\$2');
  const opensBlock = /^([-+*>]|#{1,6})(\s|$)/.test(line) ||
    /^(=+|-{2,}|\*{3,}|_{3,})\s*$/.test(line) ||
    /^`{3,}[^`]*$/.test(line) || /^~{3,}/.test(line);
  return opensBlock ? `\\${line}` : line;
}
