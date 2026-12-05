/**
 * Tests for hard-wrapped Markdown paragraphs: what they contain, and that
 * deno fmt leaves them unchanged whatever its prose wrapping settings.
 */

import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  denoExecutable,
  makeTempDir,
  removeDir,
  runProgram,
} from '../../tests/e2e/test_helpers.ts';
import { HARD_WRAP_WIDTH, hardWrappedParagraph } from './markdown.ts';

test('hardWrappedParagraph', async (t) => {
  await t.test('keeps the line breaks of the text, as hard breaks', () => {
    assert.equal(
      hardWrappedParagraph('`pls prep` prepares the release\nfor the remote commit.', '  '),
      '  `pls prep` prepares the release\\\n  for the remote commit.',
    );
  });

  await t.test('wraps a line longer than the width at spaces', () => {
    const text = 'word '.repeat(40).trim();
    const result = hardWrappedParagraph(text, '  ');
    const lines = result.split('\n');
    assert.equal(lines.length > 1, true);
    for (const line of lines) assert.equal(line.length <= HARD_WRAP_WIDTH, true, line);
    assert.deepEqual(result.replace(/\\\n {2}/g, ' ').trim(), text);
  });

  await t.test('gives a word longer than the width a line of its own', () => {
    const long = `https://example.com/${'a'.repeat(100)}`;
    assert.equal(
      hardWrappedParagraph(`see ${long} for details`, ''),
      `see\\\n<${long}>\\\nfor details`,
    );
  });

  await t.test('never breaks a code span, also one that crosses a line break', () => {
    const code = '`a code span with many words that must stay together on a single line`';
    const result = hardWrappedParagraph(`${'x '.repeat(30)}${code} end`, '');
    assert.equal(result.includes(code), true);
    assert.equal(hardWrappedParagraph('run `pls\nprep` now', ''), 'run `pls prep` now');
  });

  await t.test('writes links that a hard break cannot run into', () => {
    const wrap = (text: string) => hardWrappedParagraph(text, '');
    assert.equal(wrap('see https://example.com/a.'), 'see <https://example.com/a>.');
    assert.equal(wrap('(https://example.com/a)'), '(<https://example.com/a>)');
    assert.equal(wrap('see www.example.com,'), 'see [www.example.com](http://www.example.com),');
    // Not links for GitHub: no domain with a dot, inside code, already linked.
    assert.equal(wrap('http://localhost:8080'), 'http://localhost:8080');
    assert.equal(wrap('`https://example.com`'), '`https://example.com`');
    assert.equal(wrap('<https://example.com>'), '<https://example.com>');
    assert.equal(wrap('[docs](https://example.com)'), '[docs](https://example.com)');
  });

  await t.test('escapes a line that would start another block', () => {
    const wrap = (text: string) => hardWrappedParagraph(text, '');
    assert.equal(wrap('a\n- b'), 'a\\\n\\- b');
    assert.equal(wrap('a\n+ b'), 'a\\\n\\+ b');
    assert.equal(wrap('a\n* b'), 'a\\\n\\* b');
    assert.equal(wrap('a\n1. b'), 'a\\\n1\\. b');
    assert.equal(wrap('a\n2) b'), 'a\\\n2\\) b');
    assert.equal(wrap('a\n# b'), 'a\\\n\\# b');
    assert.equal(wrap('a\n> b'), 'a\\\n\\> b');
    assert.equal(wrap('a\n---'), 'a\\\n\\---');
    assert.equal(wrap('a\n==='), 'a\\\n\\===');
    assert.equal(wrap('a\n```js'), 'a\\\n\\```js');
    // Not block starts: a word, a hashtag, a code span.
    assert.equal(wrap('a\n-b #c'), 'a\\\n-b #c');
    assert.equal(wrap('a\n```x```'), 'a\\\n```x```');
  });

  await t.test('keeps a backslash at the end of a line', () => {
    assert.equal(hardWrappedParagraph('C:\\\nnext', ''), 'C:\\\\\\\nnext');
  });
});

test('hard-wrapped paragraphs are left unchanged by deno fmt', async () => {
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
      const dir = await makeTempDir('pls-markdown-');
      try {
        const config = join(dir, 'deno.json');
        const file = join(dir, 'CHANGELOG.md');
        await writeFile(config, JSON.stringify({ fmt: { proseWrap, lineWidth } }));
        await writeFile(file, changelog);
        const fmt = await runProgram(denoExecutable(), [
          'fmt',
          '--quiet',
          '--config',
          config,
          file,
        ]);
        assert.equal(fmt.code, 0, fmt.stderr);
        if (await readFile(file, 'utf8') !== changelog) {
          changed.push(`${proseWrap}/${lineWidth}`);
        }
      } finally {
        await removeDir(dir);
      }
    }
  }
  assert.deepEqual(changed, []);
});
