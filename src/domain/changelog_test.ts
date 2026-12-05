/**
 * Tests for changelog generation.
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
import {
  changelogEntryNotes,
  extractChangelogEntry,
  generateChangelog,
  generateCommitList,
  generateReleaseNotes,
  retitleChangelogEntry,
  SECTION_ORDER,
} from './changelog.ts';
import { COMMIT_TYPES } from './commits.ts';
import { prependChangelog } from './files.ts';
import type { Commit, CommitType, VersionBump } from './types.ts';

const makeCommit = (
  type: CommitType | null,
  description: string,
  scope: string | null = null,
  breaking = false,
  body: string | null = null,
): Commit => ({
  rev: 'abc1234567890',
  type,
  scope,
  description,
  breaking,
  breakingNotes: [],
  body,
  merge: false,
});

test('generateCommitList', async (t) => {
  await t.test('generates list with commit info', () => {
    const commits = [makeCommit('feat', 'add feature')];
    const result = generateCommitList(commits);

    assert.equal(result.includes('feat:'), true);
    assert.equal(result.includes('add feature'), true);
  });

  await t.test('includes scope in output', () => {
    const commits = [makeCommit('fix', 'resolve issue', 'api')];
    const result = generateCommitList(commits);

    assert.equal(result.includes('fix(api):'), true);
  });

  await t.test('handles multiple commits', () => {
    const commits = [
      makeCommit('feat', 'feature one'),
      makeCommit('fix', 'fix one'),
      makeCommit('feat', 'feature two'),
    ];
    const result = generateCommitList(commits);

    assert.equal(result.includes('feature one'), true);
    assert.equal(result.includes('fix one'), true);
    assert.equal(result.includes('feature two'), true);
  });

  await t.test('returns empty string for no commits', () => {
    assert.equal(generateCommitList([]), '');
  });

  await t.test('marks a breaking change as its header does', () => {
    assert.equal(
      generateCommitList([
        makeCommit('feat', 'drop v1', 'api', true),
        makeCommit(null, 'Rewrite the parser', null, true),
      ]),
      '- feat(api)!: drop v1\n- Rewrite the parser (breaking)',
    );
  });

  await t.test('lists a commit without a type by its header alone', () => {
    const commits = [makeCommit(null, 'Core: keep the handler')];
    assert.equal(generateCommitList(commits), '- Core: keep the handler');
  });
});

test('generateReleaseNotes', async (t) => {
  await t.test('generates release notes from bump', () => {
    const bump: VersionBump = {
      from: '1.0.0',
      to: '1.1.0',
      type: 'minor',
      commits: [
        makeCommit('feat', 'feature one'),
        makeCommit('fix', 'fix one'),
      ],
    };
    const result = generateReleaseNotes(bump);

    assert.equal(result.includes('## 1.1.0'), true);
    assert.equal(result.includes('feature one'), true);
    assert.equal(result.includes('fix one'), true);
  });

  await t.test('includes breaking changes section', () => {
    const bump: VersionBump = {
      from: '1.0.0',
      to: '2.0.0',
      type: 'major',
      commits: [makeCommit('feat', 'breaking feature', null, true)],
    };
    const result = generateReleaseNotes(bump);

    assert.equal(result.includes('Breaking Changes'), true);
    assert.equal(result.includes('breaking feature'), true);
  });
});

test('generateChangelog', async (t) => {
  await t.test('generates changelog sections by type', () => {
    const bump: VersionBump = {
      from: '1.0.0',
      to: '1.1.0',
      type: 'minor',
      commits: [
        makeCommit('feat', 'new feature'),
        makeCommit('fix', 'bug fix'),
      ],
    };
    const result = generateChangelog(bump);

    assert.equal(result.includes('Features'), true);
    assert.equal(result.includes('Bug Fixes'), true);
    assert.equal(result.includes('new feature'), true);
    assert.equal(result.includes('bug fix'), true);
  });

  await t.test('shows breaking changes first', () => {
    const bump: VersionBump = {
      from: '1.0.0',
      to: '2.0.0',
      type: 'major',
      commits: [
        makeCommit('feat', 'normal feature'),
        makeCommit('feat', 'breaking feature', null, true),
      ],
    };
    const result = generateChangelog(bump);

    const breakingIndex = result.indexOf('Breaking Changes');
    const featuresIndex = result.indexOf('Features');

    assert.equal(breakingIndex < featuresIndex, true);
  });

  await t.test('lists commits without a type under Other Changes, by their whole header', () => {
    const bump: VersionBump = {
      from: '0.2.1',
      to: '0.2.2',
      type: 'patch',
      commits: [
        makeCommit('fix', 'keep the status code', 'axum'),
        makeCommit(null, 'Core: a handler without a response may fall off the end'),
        makeCommit(null, 'Response headers: declared, typed and checked'),
        makeCommit('chore', 'update deps'),
      ],
    };
    assert.equal(
      generateChangelog(bump),
      [
        '### Bug Fixes',
        '',
        '- **axum:** keep the status code',
        '',
        '### Other Changes',
        '',
        '- Core: a handler without a response may fall off the end',
        '- Response headers: declared, typed and checked',
        '',
        '### Chores',
        '',
        '- update deps',
      ].join('\n'),
    );
  });

  await t.test('gives every commit type a place in the section order', () => {
    for (const type of COMMIT_TYPES) {
      assert.equal(SECTION_ORDER.includes(type), true, type);
    }
    assert.equal(SECTION_ORDER.includes(null), true);
    assert.equal(SECTION_ORDER.length, COMMIT_TYPES.length + 1);
  });

  await t.test('ends each entry with the reference to its commit when given one', () => {
    const bump: VersionBump = {
      from: '1.0.0',
      to: '2.0.0',
      type: 'major',
      commits: [
        { ...makeCommit('feat', 'add export', 'cli'), rev: 'r1' },
        { ...makeCommit('fix', 'drop v1', null, true), rev: 'r2' },
      ],
    };
    assert.equal(
      generateChangelog(bump, (rev) => `<${rev}>`),
      '### ⚠️ Breaking Changes\n\n- drop v1 (<r2>)\n\n### Features\n\n- **cli:** add export (<r1>)',
    );
    assert.equal(generateChangelog(bump).includes('<r'), false);
  });

  await t.test('puts the BREAKING CHANGE description under a breaking entry', () => {
    const bump: VersionBump = {
      from: '1.0.0',
      to: '2.0.0',
      type: 'major',
      commits: [
        {
          ...makeCommit('fix', 'refuse a taken tag', null, true),
          rev: 'r1',
          breakingNotes: ['`pls release` fails when the tag exists.\n- Delete the tag.'],
        },
      ],
    };
    assert.equal(
      generateReleaseNotes(bump),
      '## 2.0.0\n\n### ⚠️ Breaking Changes\n\n- refuse a taken tag\n\n' +
        '  `pls release` fails when the tag exists.\\\n  \\- Delete the tag.',
    );
    // The release PR shows the same entry, with the commit reference.
    assert.equal(
      generateChangelog(bump, (rev) => rev).startsWith(
        '### ⚠️ Breaking Changes\n\n- refuse a taken tag (r1)\n\n  `pls release` fails',
      ),
      true,
    );
  });

  await t.test('leaves commit bodies out: the commit holds them', () => {
    const bump: VersionBump = {
      from: '1.0.0',
      to: '1.1.0',
      type: 'minor',
      commits: [
        makeCommit('feat', 'add export', null, false, 'Why and how.\n\nCo-authored-by: B <b@x>'),
      ],
    };
    assert.equal(generateChangelog(bump), '### Features\n\n- add export');
  });

  await t.test('returns empty for empty commits', () => {
    const bump: VersionBump = {
      from: '1.0.0',
      to: '1.1.0',
      type: 'minor',
      commits: [],
    };
    const result = generateChangelog(bump);
    assert.equal(result, '');
  });
});

/**
 * deno fmt leaves `content` unchanged, with each of its prose wrap modes and
 * at each line width from its default (80) up.
 */
async function assertDenoFmtCompatible(content: string, label: string): Promise<void> {
  for (const proseWrap of ['always', 'never', 'preserve']) {
    for (const lineWidth of [80, 100, 120]) {
      const dir = await makeTempDir('pls-changelog-');
      try {
        const config = join(dir, 'deno.json');
        const file = join(dir, 'CHANGELOG.md');
        await writeFile(config, JSON.stringify({ fmt: { proseWrap, lineWidth } }));
        await writeFile(file, content);
        await runProgram(denoExecutable(), ['fmt', '--quiet', '--config', config, file]);
        const formatted = await readFile(file, 'utf8');
        assert.equal(
          formatted,
          content,
          `${label}: changed by deno fmt (${proseWrap}, ${lineWidth})`,
        );
      } finally {
        await removeDir(dir);
      }
    }
  }
}

test('changelog output is deno fmt compatible', async (t) => {
  await t.test('simple commits', async () => {
    const bump: VersionBump = {
      from: '1.0.0',
      to: '1.1.0',
      type: 'minor',
      commits: [
        makeCommit('feat', 'add new feature'),
        makeCommit('fix', 'fix a bug'),
      ],
    };
    const notes = generateReleaseNotes(bump);
    const changelog = prependChangelog(null, notes);
    await assertDenoFmtCompatible(changelog, 'simple commits');
  });

  await t.test('commit with body', async () => {
    const bump: VersionBump = {
      from: '1.0.0',
      to: '1.1.0',
      type: 'minor',
      commits: [
        makeCommit(
          'feat',
          'add new feature',
          null,
          false,
          'This is the body of the commit.\nIt has multiple lines.',
        ),
      ],
    };
    const notes = generateReleaseNotes(bump);
    const changelog = prependChangelog(null, notes);
    await assertDenoFmtCompatible(changelog, 'commit with body');
  });

  await t.test('breaking change with body', async () => {
    const bump: VersionBump = {
      from: '1.0.0',
      to: '2.0.0',
      type: 'major',
      commits: [
        makeCommit(
          'feat',
          'redesign API',
          null,
          true,
          'This is a breaking change.\n\nMigration steps:\n1. Update config\n2. Run migration',
        ),
      ],
    };
    const notes = generateReleaseNotes(bump);
    const changelog = prependChangelog(null, notes);
    await assertDenoFmtCompatible(changelog, 'breaking change with body');
  });

  await t.test('breaking changes with BREAKING CHANGE descriptions', async () => {
    const note = (text: string) => ({
      ...makeCommit('fix', `refuse ${text.slice(0, 10)}`, null, true),
      breakingNotes: [text],
    });
    const bump: VersionBump = {
      from: '1.0.0',
      to: '2.0.0',
      type: 'major',
      commits: [
        note("`pls prep` prepares the release for the base branch's\ncurrent commit on GitHub."),
        note(`a long description ${'with many words '.repeat(15)}and a link https://example.com/x`),
        makeCommit('feat', 'add export'),
      ],
    };
    const changelog = prependChangelog(null, generateReleaseNotes(bump));
    await assertDenoFmtCompatible(changelog, 'breaking change descriptions');
  });

  await t.test('a subject longer than the line width', async () => {
    const bump: VersionBump = {
      from: '1.0.0',
      to: '1.0.1',
      type: 'patch',
      commits: [
        makeCommit(
          'fix',
          'start git with scoped Deno permissions; never read a failed start as "nothing found"',
        ),
        makeCommit('fix', 'a short one'),
      ],
    };
    const changelog = prependChangelog(null, generateReleaseNotes(bump));
    await assertDenoFmtCompatible(changelog, 'long subject');
  });

  await t.test('multiple sections', async () => {
    const bump: VersionBump = {
      from: '1.0.0',
      to: '1.1.0',
      type: 'minor',
      commits: [
        makeCommit('feat', 'feature one'),
        makeCommit('feat', 'feature two', 'core'),
        makeCommit('fix', 'bug fix'),
        makeCommit('docs', 'update readme'),
        makeCommit('chore', 'update deps'),
      ],
    };
    const notes = generateReleaseNotes(bump);
    const changelog = prependChangelog(null, notes);
    await assertDenoFmtCompatible(changelog, 'multiple sections');
  });

  await t.test('appending to existing changelog', async () => {
    const bump: VersionBump = {
      from: '1.0.0',
      to: '1.1.0',
      type: 'minor',
      commits: [makeCommit('feat', 'new feature')],
    };
    const notes = generateReleaseNotes(bump);
    const existing = '# Changelog\n\n## 1.0.0\n\n### Features\n\n- initial release\n';
    const changelog = prependChangelog(existing, notes);
    await assertDenoFmtCompatible(changelog, 'appending to existing');
  });
});

test('extractChangelogEntry', async (t) => {
  const changelog = [
    '# Changelog',
    '',
    '## 1.1.0',
    '',
    '### Features',
    '',
    '- add export command',
    '',
    '### Bug Fixes',
    '',
    '- handle empty input',
    '',
    '## 1.0.0',
    '',
    '- Initial release',
    '',
  ].join('\n');

  await t.test('returns the heading and everything up to the next entry', () => {
    assert.equal(
      extractChangelogEntry(changelog, '1.1.0'),
      '## 1.1.0\n\n### Features\n\n- add export command\n\n### Bug Fixes\n\n- handle empty input',
    );
  });

  await t.test('returns the last entry up to the end of the file', () => {
    assert.equal(extractChangelogEntry(changelog, '1.0.0'), '## 1.0.0\n\n- Initial release');
  });

  await t.test('does not match a version that only starts the same', () => {
    assert.equal(extractChangelogEntry('## 1.1.0-beta.0\n\n- x\n', '1.1.0'), null);
  });

  await t.test('returns null when there is no such entry', () => {
    assert.equal(extractChangelogEntry(changelog, '2.0.0'), null);
    assert.equal(extractChangelogEntry('Version changed from 1.0.0 to 1.1.0\n', '1.1.0'), null);
  });
});

test('changelogEntryNotes is the entry without its heading', () => {
  const changelog = '# Changelog\n\n## 1.1.0\n\n### Features\n\n- add x\n\n## 1.0.0\n\n- y\n';
  assert.equal(changelogEntryNotes(changelog, '1.1.0'), '### Features\n\n- add x');
  assert.equal(changelogEntryNotes(changelog, '1.0.0'), '- y');
  assert.equal(changelogEntryNotes(changelog, '2.0.0'), null);
  assert.equal(changelogEntryNotes('## 1.2.0\n', '1.2.0'), null);
});

test('retitleChangelogEntry changes only the heading', () => {
  assert.equal(
    retitleChangelogEntry('## 1.1.0\n\n### Features\n\n- add 1.1.0 support', '1.1.0-beta.0'),
    '## 1.1.0-beta.0\n\n### Features\n\n- add 1.1.0 support',
  );
});
