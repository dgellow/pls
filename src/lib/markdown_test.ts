/**
 * Tests for hard-wrapped Markdown paragraphs: what they contain, and that
 * deno fmt leaves them unchanged whatever its prose wrapping settings.
 */

import { assertEquals } from '@std/assert';
import { HARD_WRAP_WIDTH, hardWrappedParagraph } from './markdown.ts';

Deno.test('hardWrappedParagraph', async (t) => {
  await t.step('keeps the line breaks of the text, as hard breaks', () => {
    assertEquals(
      hardWrappedParagraph('`pls prep` prepares the release\nfor the remote commit.', '  '),
      '  `pls prep` prepares the release\\\n  for the remote commit.',
    );
  });

  await t.step('wraps a line longer than the width at spaces', () => {
    const text = 'word '.repeat(40).trim();
    const result = hardWrappedParagraph(text, '  ');
    const lines = result.split('\n');
    assertEquals(lines.length > 1, true);
    for (const line of lines) assertEquals(line.length <= HARD_WRAP_WIDTH, true, line);
    assertEquals(result.replace(/\\\n {2}/g, ' ').trim(), text);
  });

  await t.step('gives a word longer than the width a line of its own', () => {
    const long = `https://example.com/${'a'.repeat(100)}`;
    assertEquals(
      hardWrappedParagraph(`see ${long} for details`, ''),
      `see\\\n<${long}>\\\nfor details`,
    );
  });

  await t.step('never breaks a code span, also one that crosses a line break', () => {
    const code = '`a code span with many words that must stay together on a single line`';
    const result = hardWrappedParagraph(`${'x '.repeat(30)}${code} end`, '');
    assertEquals(result.includes(code), true);
    assertEquals(hardWrappedParagraph('run `pls\nprep` now', ''), 'run `pls prep` now');
  });

  await t.step('writes links that a hard break cannot run into', () => {
    const wrap = (text: string) => hardWrappedParagraph(text, '');
    assertEquals(wrap('see https://example.com/a.'), 'see <https://example.com/a>.');
    assertEquals(wrap('(https://example.com/a)'), '(<https://example.com/a>)');
    assertEquals(wrap('see www.example.com,'), 'see [www.example.com](http://www.example.com),');
    // Not links for GitHub: no domain with a dot, inside code, already linked.
    assertEquals(wrap('http://localhost:8080'), 'http://localhost:8080');
    assertEquals(wrap('`https://example.com`'), '`https://example.com`');
    assertEquals(wrap('<https://example.com>'), '<https://example.com>');
    assertEquals(wrap('[docs](https://example.com)'), '[docs](https://example.com)');
  });

  await t.step('escapes a line that would start another block', () => {
    const wrap = (text: string) => hardWrappedParagraph(text, '');
    assertEquals(wrap('a\n- b'), 'a\\\n\\- b');
    assertEquals(wrap('a\n+ b'), 'a\\\n\\+ b');
    assertEquals(wrap('a\n* b'), 'a\\\n\\* b');
    assertEquals(wrap('a\n1. b'), 'a\\\n1\\. b');
    assertEquals(wrap('a\n2) b'), 'a\\\n2\\) b');
    assertEquals(wrap('a\n# b'), 'a\\\n\\# b');
    assertEquals(wrap('a\n> b'), 'a\\\n\\> b');
    assertEquals(wrap('a\n---'), 'a\\\n\\---');
    assertEquals(wrap('a\n==='), 'a\\\n\\===');
    assertEquals(wrap('a\n```js'), 'a\\\n\\```js');
    // Not block starts: a word, a hashtag, a code span.
    assertEquals(wrap('a\n-b #c'), 'a\\\n-b #c');
    assertEquals(wrap('a\n```x```'), 'a\\\n```x```');
  });

  await t.step('keeps a backslash at the end of a line', () => {
    assertEquals(hardWrappedParagraph('C:\\\nnext', ''), 'C:\\\\\\\nnext');
  });
});

Deno.test('hard-wrapped paragraphs are left unchanged by deno fmt', async () => {
  const notes = [
    "`pls prep` prepares the release for the base branch's\ncurrent commit on GitHub, not for the local checkout. A local run no\nlonger includes unpushed commits.",
    `a line that is much longer than any formatter's line width, with ${
      'many words '.repeat(12)
    }and a URL at the end https://example.com/docs/releases/notes.html`,
    'steps:\n- update the config\n1. run the migration\n# not a heading\n> not a quote',
    `see https://example.com/${'p'.repeat(90)} and \`code that stays together\``,
  ];
  const entries = notes.map((note, i) => `- change ${i}\n\n${hardWrappedParagraph(note, '  ')}`);
  const changelog = `# Changelog\n\n## 2.0.0\n\n### ⚠️ Breaking Changes\n\n${
    entries.join('\n')
  }\n- change without a note\n\n### Features\n\n- add a feature\n`;

  const changed: string[] = [];
  for (const proseWrap of ['always', 'never', 'preserve']) {
    for (const lineWidth of [80, 100, 120]) {
      const dir = await Deno.makeTempDir();
      try {
        await Deno.writeTextFile(
          `${dir}/deno.json`,
          JSON.stringify({ fmt: { proseWrap, lineWidth } }),
        );
        await Deno.writeTextFile(`${dir}/CHANGELOG.md`, changelog);
        const fmt = await new Deno.Command(Deno.execPath(), {
          args: ['fmt', '--quiet', '--config', `${dir}/deno.json`, `${dir}/CHANGELOG.md`],
        }).output();
        assertEquals(fmt.code, 0, new TextDecoder().decode(fmt.stderr));
        if (await Deno.readTextFile(`${dir}/CHANGELOG.md`) !== changelog) {
          changed.push(`${proseWrap}/${lineWidth}`);
        }
      } finally {
        await Deno.remove(dir, { recursive: true });
      }
    }
  }
  assertEquals(changed, []);
});
