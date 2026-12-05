/**
 * Tests for commit parsing.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  filterReleasableCommits,
  groupByType,
  parseBreakingNotes,
  parseCommitMessage,
  untypedCommits,
} from './commits.ts';
import { parseGitLog } from '../clients/git/parse.ts';
import type { Commit, CommitType } from './types.ts';

test('parseCommitMessage', async (t) => {
  await t.test('parses conventional commit with type and description', () => {
    const result = parseCommitMessage('abc123', 'feat: add new feature');
    assert.equal(result?.type, 'feat');
    assert.equal(result?.scope, null);
    assert.equal(result?.description, 'add new feature');
    assert.equal(result?.breaking, false);
  });

  await t.test('parses commit with scope', () => {
    const result = parseCommitMessage('abc123', 'fix(api): resolve endpoint issue');
    assert.equal(result?.type, 'fix');
    assert.equal(result?.scope, 'api');
    assert.equal(result?.description, 'resolve endpoint issue');
  });

  await t.test('parses breaking change with !', () => {
    const result = parseCommitMessage('abc123', 'feat!: breaking change');
    assert.equal(result?.type, 'feat');
    assert.equal(result?.breaking, true);
    assert.equal(result?.description, 'breaking change');
  });

  await t.test('parses breaking change with scope', () => {
    const result = parseCommitMessage('abc123', 'refactor(core)!: major refactor');
    assert.equal(result?.type, 'refactor');
    assert.equal(result?.scope, 'core');
    assert.equal(result?.breaking, true);
  });

  await t.test('gives a commit without a type prefix no type', () => {
    const result = parseCommitMessage('abc123', 'Random commit message');
    assert.equal(result?.type, null);
    assert.equal(result?.description, 'Random commit message');
    assert.equal(result?.breaking, false);
  });

  await t.test('keeps a prefix that is not a type in the description', () => {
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
      assert.equal(result?.type, null, header);
      assert.equal(result?.scope, null, header);
      assert.equal(result?.description, header);
    }
  });

  await t.test('reads a type case-insensitively', () => {
    const result = parseCommitMessage('abc123', 'Feat(API): add endpoint');
    assert.equal(result?.type, 'feat');
    assert.equal(result?.scope, 'API');
    assert.equal(result?.description, 'add endpoint');
  });

  await t.test('keeps a breaking change declared by a commit without a type', () => {
    const bang = parseCommitMessage('abc123', 'core!: drop the v1 handlers');
    assert.equal(bang?.type, null);
    assert.equal(bang?.description, 'core!: drop the v1 handlers');
    assert.equal(bang?.breaking, true);

    const footer = parseCommitMessage(
      'abc123',
      'Rewrite the parser\n\nBREAKING CHANGE: the v1 syntax is gone',
    );
    assert.equal(footer?.type, null);
    assert.equal(footer?.breaking, true);
  });

  await t.test('parses various commit types', () => {
    assert.equal(parseCommitMessage('a', 'fix: bug fix')?.type, 'fix');
    assert.equal(parseCommitMessage('a', 'docs: update readme')?.type, 'docs');
    assert.equal(parseCommitMessage('a', 'style: format code')?.type, 'style');
    assert.equal(parseCommitMessage('a', 'refactor: cleanup')?.type, 'refactor');
    assert.equal(parseCommitMessage('a', 'test: add tests')?.type, 'test');
    assert.equal(parseCommitMessage('a', 'chore: update deps')?.type, 'chore');
    assert.equal(parseCommitMessage('a', 'perf: optimize')?.type, 'perf');
    assert.equal(parseCommitMessage('a', 'ci: update workflow')?.type, 'ci');
    assert.equal(parseCommitMessage('a', 'build: update config')?.type, 'build');
  });

  await t.test('parses multiline message with body', () => {
    const result = parseCommitMessage(
      'abc123',
      'feat: add feature\n\nThis is the body\nwith multiple lines',
    );
    assert.equal(result?.description, 'add feature');
    assert.equal(result?.body, 'This is the body\nwith multiple lines');
  });

  await t.test('detects breaking change in body', () => {
    const result = parseCommitMessage(
      'abc123',
      'feat: add feature\n\nBREAKING CHANGE: API changed',
    );
    assert.equal(result?.breaking, true);
  });

  await t.test('detects a BREAKING-CHANGE footer (the hyphenated synonym)', () => {
    const commit = parseCommitMessage(
      'abc123',
      'fix: reject unknown flags\n\nBREAKING-CHANGE: unknown flags are now an error',
    );

    assert.equal(commit?.breaking, true);
  });

  await t.test('detects a breaking footer among other footers', () => {
    const commit = parseCommitMessage(
      'abc123',
      'feat: new parser\n\nSome explanation.\n\nRefs: #12\nBREAKING CHANGE: old syntax is gone',
    );

    assert.equal(commit?.breaking, true);
  });

  await t.test('does not treat the words in prose as a breaking change', () => {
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
      assert.equal(commit?.breaking, false, body);
    }
  });
});

test('parseGitLog', async (t) => {
  await t.test('parses single commit', () => {
    const log = `abc123
feat: add feature

---commit---`;
    const commits = parseGitLog(log);
    assert.equal(commits.length, 1);
    assert.equal(commits[0].rev, 'abc123');
    assert.equal(commits[0].description, 'add feature');
    assert.equal(commits[0].type, 'feat');
  });

  await t.test('parses multiple commits', () => {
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
    assert.equal(commits.length, 3);
    assert.equal(commits[0].rev, 'abc123');
    assert.equal(commits[0].type, 'feat');
    assert.equal(commits[1].rev, 'def456');
    assert.equal(commits[1].type, 'fix');
    assert.equal(commits[2].rev, 'ghi789');
    assert.equal(commits[2].type, 'docs');
  });

  await t.test('returns empty array for empty input', () => {
    assert.deepEqual(parseGitLog(''), []);
    assert.deepEqual(parseGitLog('   '), []);
  });
});

test('filterReleasableCommits', async (t) => {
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

  await t.test('keeps regular commits', () => {
    const commits = [
      makeCommit('feat', 'add feature'),
      makeCommit('fix', 'fix bug'),
    ];
    const result = filterReleasableCommits(commits);
    assert.equal(result.length, 2);
  });

  await t.test('excludes release commits', () => {
    const commits = [
      makeCommit('chore', 'release v1.0.0'),
      makeCommit('feat', 'add feature'),
    ];
    const result = filterReleasableCommits(commits);
    assert.equal(result.length, 1);
    assert.equal(result[0].description, 'add feature');
  });

  await t.test('excludes merge commits by message heuristic', () => {
    const commits = [
      makeCommit('chore', 'Merge pull request #123'),
      makeCommit('feat', 'add feature'),
    ];
    const result = filterReleasableCommits(commits);
    assert.equal(result.length, 1);
  });

  await t.test('excludes merge commits by merge field', () => {
    const commits = [
      makeCommit('feat', 'some merge commit', true),
      makeCommit('feat', 'add feature'),
    ];
    const result = filterReleasableCommits(commits);
    assert.equal(result.length, 1);
    assert.equal(result[0].description, 'add feature');
  });
});

test('parseBreakingNotes', async (t) => {
  await t.test('reads the description and its continuation lines', () => {
    assert.deepEqual(
      parseBreakingNotes(
        'Why.\n\nBREAKING CHANGE: `pls prep` prepares the release\nfor the remote commit.\n\n' +
          'Fixes SAM-54\n\nCo-Authored-By: A <a@example.com>',
      ),
      ['`pls prep` prepares the release\nfor the remote commit.'],
    );
  });

  await t.test('ends a description at the next trailer line', () => {
    assert.deepEqual(
      parseBreakingNotes('BREAKING-CHANGE: flags are errors\nCo-authored-by: B <b@example.com>'),
      ['flags are errors'],
    );
  });

  await t.test('reads every footer, and no words in prose', () => {
    assert.deepEqual(
      parseBreakingNotes(
        'This is not a BREAKING CHANGE: of any kind.\n\nBREAKING CHANGE: one\nBREAKING CHANGE: two',
      ),
      ['one', 'two'],
    );
  });

  await t.test('is part of a parsed commit, which it makes breaking', () => {
    const commit = parseCommitMessage('a', 'fix: x\n\nBREAKING CHANGE: the v1 API is gone');
    assert.equal(commit?.breaking, true);
    assert.deepEqual(commit?.breakingNotes, ['the v1 API is gone']);
    assert.deepEqual(parseCommitMessage('a', 'fix!: x')?.breakingNotes, []);
  });
});

test('untypedCommits returns the commits without a type', () => {
  const commits = ['feat: a', 'Update the readme', 'core: b', 'fix: c'].map((m, i) =>
    parseCommitMessage(`r${i}`, m)!
  );
  assert.deepEqual(untypedCommits(commits).map((c) => c.description), [
    'Update the readme',
    'core: b',
  ]);
});

test('groupByType', async (t) => {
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

  await t.test('groups commits by type', () => {
    const commits = [
      makeCommit('feat'),
      makeCommit('fix'),
      makeCommit('feat'),
      makeCommit('docs'),
    ];
    const grouped = groupByType(commits);

    assert.equal(grouped.get('feat')?.length, 2);
    assert.equal(grouped.get('fix')?.length, 1);
    assert.equal(grouped.get('docs')?.length, 1);
  });
});
