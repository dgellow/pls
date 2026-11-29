/**
 * Tests for commit parsing.
 */

import { assertEquals } from '@std/assert';
import {
  filterReleasableCommits,
  groupByType,
  parseBreakingNotes,
  parseCommitMessage,
  untypedCommits,
} from './commits.ts';
import { parseGitLog } from '../clients/git/parse.ts';
import type { Commit, CommitType } from './types.ts';

Deno.test('parseCommitMessage', async (t) => {
  await t.step('parses conventional commit with type and description', () => {
    const result = parseCommitMessage('abc123', 'feat: add new feature');
    assertEquals(result?.type, 'feat');
    assertEquals(result?.scope, null);
    assertEquals(result?.description, 'add new feature');
    assertEquals(result?.breaking, false);
  });

  await t.step('parses commit with scope', () => {
    const result = parseCommitMessage('abc123', 'fix(api): resolve endpoint issue');
    assertEquals(result?.type, 'fix');
    assertEquals(result?.scope, 'api');
    assertEquals(result?.description, 'resolve endpoint issue');
  });

  await t.step('parses breaking change with !', () => {
    const result = parseCommitMessage('abc123', 'feat!: breaking change');
    assertEquals(result?.type, 'feat');
    assertEquals(result?.breaking, true);
    assertEquals(result?.description, 'breaking change');
  });

  await t.step('parses breaking change with scope', () => {
    const result = parseCommitMessage('abc123', 'refactor(core)!: major refactor');
    assertEquals(result?.type, 'refactor');
    assertEquals(result?.scope, 'core');
    assertEquals(result?.breaking, true);
  });

  await t.step('gives a commit without a type prefix no type', () => {
    const result = parseCommitMessage('abc123', 'Random commit message');
    assertEquals(result?.type, null);
    assertEquals(result?.description, 'Random commit message');
    assertEquals(result?.breaking, false);
  });

  await t.step('keeps a prefix that is not a type in the description', () => {
    for (
      const header of [
        'Core: a handler without a response may fall off the end',
        'fresh: route params are typed',
        'OpenAPI, FastAPI: emit operation ids',
        'Response headers: declared, typed and checked',
        'feature: plural of nothing',
      ]
    ) {
      const result = parseCommitMessage('abc123', header);
      assertEquals(result?.type, null, header);
      assertEquals(result?.scope, null, header);
      assertEquals(result?.description, header);
    }
  });

  await t.step('reads a type case-insensitively', () => {
    const result = parseCommitMessage('abc123', 'Feat(API): add endpoint');
    assertEquals(result?.type, 'feat');
    assertEquals(result?.scope, 'API');
    assertEquals(result?.description, 'add endpoint');
  });

  await t.step('keeps a breaking change declared by a commit without a type', () => {
    const bang = parseCommitMessage('abc123', 'core!: drop the v1 handlers');
    assertEquals(bang?.type, null);
    assertEquals(bang?.description, 'core!: drop the v1 handlers');
    assertEquals(bang?.breaking, true);

    const footer = parseCommitMessage(
      'abc123',
      'Rewrite the parser\n\nBREAKING CHANGE: the v1 syntax is gone',
    );
    assertEquals(footer?.type, null);
    assertEquals(footer?.breaking, true);
  });

  await t.step('parses various commit types', () => {
    assertEquals(parseCommitMessage('a', 'fix: bug fix')?.type, 'fix');
    assertEquals(parseCommitMessage('a', 'docs: update readme')?.type, 'docs');
    assertEquals(parseCommitMessage('a', 'style: format code')?.type, 'style');
    assertEquals(parseCommitMessage('a', 'refactor: cleanup')?.type, 'refactor');
    assertEquals(parseCommitMessage('a', 'test: add tests')?.type, 'test');
    assertEquals(parseCommitMessage('a', 'chore: update deps')?.type, 'chore');
    assertEquals(parseCommitMessage('a', 'perf: optimize')?.type, 'perf');
    assertEquals(parseCommitMessage('a', 'ci: update workflow')?.type, 'ci');
    assertEquals(parseCommitMessage('a', 'build: update config')?.type, 'build');
  });

  await t.step('parses multiline message with body', () => {
    const result = parseCommitMessage(
      'abc123',
      'feat: add feature\n\nThis is the body\nwith multiple lines',
    );
    assertEquals(result?.description, 'add feature');
    assertEquals(result?.body, 'This is the body\nwith multiple lines');
  });

  await t.step('detects breaking change in body', () => {
    const result = parseCommitMessage(
      'abc123',
      'feat: add feature\n\nBREAKING CHANGE: API changed',
    );
    assertEquals(result?.breaking, true);
  });

  await t.step('detects a BREAKING-CHANGE footer (the hyphenated synonym)', () => {
    const commit = parseCommitMessage(
      'abc123',
      'fix: reject unknown flags\n\nBREAKING-CHANGE: unknown flags are now an error',
    );

    assertEquals(commit?.breaking, true);
  });

  await t.step('detects a breaking footer among other footers', () => {
    const commit = parseCommitMessage(
      'abc123',
      'feat: new parser\n\nSome explanation.\n\nRefs: #12\nBREAKING CHANGE: old syntax is gone',
    );

    assertEquals(commit?.breaking, true);
  });

  await t.step('does not treat the words in prose as a breaking change', () => {
    for (
      const body of [
        'This is not a BREAKING CHANGE, existing callers are unaffected.',
        'No BREAKING CHANGE: callers are unaffected.',
        'breaking change: lower case is not the token',
        'BREAKING CHANGE without a colon',
        'BREAKING CHANGE:',
      ]
    ) {
      const commit = parseCommitMessage('abc123', `fix: handle empty input\n\n${body}`);
      assertEquals(commit?.breaking, false, body);
    }
  });
});

Deno.test('parseGitLog', async (t) => {
  await t.step('parses single commit', () => {
    const log = `abc123
feat: add feature

---commit---`;
    const commits = parseGitLog(log);
    assertEquals(commits.length, 1);
    assertEquals(commits[0].rev, 'abc123');
    assertEquals(commits[0].description, 'add feature');
    assertEquals(commits[0].type, 'feat');
  });

  await t.step('parses multiple commits', () => {
    const log = `abc123
feat: first feature

---commit---
def456
fix: fix bug

---commit---
ghi789
docs: update docs

---commit---`;
    const commits = parseGitLog(log);
    assertEquals(commits.length, 3);
    assertEquals(commits[0].rev, 'abc123');
    assertEquals(commits[0].type, 'feat');
    assertEquals(commits[1].rev, 'def456');
    assertEquals(commits[1].type, 'fix');
    assertEquals(commits[2].rev, 'ghi789');
    assertEquals(commits[2].type, 'docs');
  });

  await t.step('returns empty array for empty input', () => {
    assertEquals(parseGitLog(''), []);
    assertEquals(parseGitLog('   '), []);
  });
});

Deno.test('filterReleasableCommits', async (t) => {
  const makeCommit = (
    type: CommitType | null,
    description: string,
    merge = false,
  ): Commit => ({
    rev: 'abc123',
    type,
    scope: null,
    description,
    breaking: false,
    breakingNotes: [],
    body: null,
    merge,
  });

  await t.step('keeps regular commits', () => {
    const commits = [
      makeCommit('feat', 'add feature'),
      makeCommit('fix', 'fix bug'),
    ];
    const result = filterReleasableCommits(commits);
    assertEquals(result.length, 2);
  });

  await t.step('excludes release commits', () => {
    const commits = [
      makeCommit('chore', 'release v1.0.0'),
      makeCommit('feat', 'add feature'),
    ];
    const result = filterReleasableCommits(commits);
    assertEquals(result.length, 1);
    assertEquals(result[0].description, 'add feature');
  });

  await t.step('excludes merge commits by message heuristic', () => {
    const commits = [
      makeCommit('chore', 'Merge pull request #123'),
      makeCommit('feat', 'add feature'),
    ];
    const result = filterReleasableCommits(commits);
    assertEquals(result.length, 1);
  });

  await t.step('excludes merge commits by merge field', () => {
    const commits = [
      makeCommit('feat', 'some merge commit', true),
      makeCommit('feat', 'add feature'),
    ];
    const result = filterReleasableCommits(commits);
    assertEquals(result.length, 1);
    assertEquals(result[0].description, 'add feature');
  });
});

Deno.test('parseBreakingNotes', async (t) => {
  await t.step('reads the description and its continuation lines', () => {
    assertEquals(
      parseBreakingNotes(
        'Why.\n\nBREAKING CHANGE: `pls prep` prepares the release\nfor the remote commit.\n\n' +
          'Fixes SAM-54\n\nCo-Authored-By: A <a@example.com>',
      ),
      ['`pls prep` prepares the release\nfor the remote commit.'],
    );
  });

  await t.step('ends a description at the next trailer line', () => {
    assertEquals(
      parseBreakingNotes('BREAKING-CHANGE: flags are errors\nCo-authored-by: B <b@example.com>'),
      ['flags are errors'],
    );
  });

  await t.step('reads every footer, and no words in prose', () => {
    assertEquals(
      parseBreakingNotes(
        'This is not a BREAKING CHANGE: of any kind.\n\nBREAKING CHANGE: one\nBREAKING CHANGE: two',
      ),
      ['one', 'two'],
    );
  });

  await t.step('is part of a parsed commit, which it makes breaking', () => {
    const commit = parseCommitMessage('a', 'fix: x\n\nBREAKING CHANGE: the v1 API is gone');
    assertEquals(commit?.breaking, true);
    assertEquals(commit?.breakingNotes, ['the v1 API is gone']);
    assertEquals(parseCommitMessage('a', 'fix!: x')?.breakingNotes, []);
  });
});

Deno.test('untypedCommits returns the commits without a type', () => {
  const commits = ['feat: a', 'Update the readme', 'core: b', 'fix: c'].map((m, i) =>
    parseCommitMessage(`r${i}`, m)!
  );
  assertEquals(untypedCommits(commits).map((c) => c.description), [
    'Update the readme',
    'core: b',
  ]);
});

Deno.test('groupByType', async (t) => {
  const makeCommit = (type: CommitType | null): Commit => ({
    rev: 'abc123',
    type,
    scope: null,
    description: 'message',
    breaking: false,
    breakingNotes: [],
    body: null,
    merge: false,
  });

  await t.step('groups commits by type', () => {
    const commits = [
      makeCommit('feat'),
      makeCommit('fix'),
      makeCommit('feat'),
      makeCommit('docs'),
    ];
    const grouped = groupByType(commits);

    assertEquals(grouped.get('feat')?.length, 2);
    assertEquals(grouped.get('fix')?.length, 1);
    assertEquals(grouped.get('docs')?.length, 1);
  });
});
