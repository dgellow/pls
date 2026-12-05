/**
 * Integration tests for LocalGit client.
 *
 * These tests create real git repositories in temp directories.
 */

import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { PlsError } from '../../lib/error.ts';
import { createTestRepo, makeTempDir, removeDir, run } from '../../../tests/e2e/test_helpers.ts';
import { LocalGit } from './local.ts';

// --- File Operations ---

test('LocalGit file operations', async (t) => {
  const { dir, git, cleanup } = await createTestRepo();

  try {
    await t.test('writeFile creates file with content', async () => {
      await git.writeFile('test.txt', 'hello world');

      const content = await readFile(join(dir, 'test.txt'), 'utf8');
      assert.equal(content, 'hello world');
    });

    await t.test('writeFile creates nested directories', async () => {
      await git.writeFile('nested/deep/file.txt', 'nested content');

      const content = await readFile(join(dir, 'nested', 'deep', 'file.txt'), 'utf8');
      assert.equal(content, 'nested content');
    });

    await t.test('readFile returns file content', async () => {
      const content = await git.readFile('test.txt');
      assert.equal(content, 'hello world');
    });

    await t.test('readFile returns null for missing file', async () => {
      const content = await git.readFile('nonexistent.txt');
      assert.equal(content, null);
    });

    await t.test('readFile returns null below a path that is a file', async () => {
      assert.equal(await git.readFile('test.txt/inner.txt'), null);
    });

    await t.test('readFile fails on a path that exists and is not a readable file', async () => {
      await mkdir(join(dir, '.pls', 'versions.json'), { recursive: true });
      await assert.rejects(() => git.readFile('.pls/versions.json'), (error: unknown) => {
        assert.ok(error instanceof PlsError);
        assert.equal(error.code, 'FILE_READ_FAILED');
        assert.ok(error.message.includes('Could not read .pls/versions.json'), error.message);
        return true;
      });
    });

    await t.test('fileExists returns true for existing file', async () => {
      const exists = await git.fileExists('test.txt');
      assert.equal(exists, true);
    });

    await t.test('fileExists returns false for missing file', async () => {
      const exists = await git.fileExists('nonexistent.txt');
      assert.equal(exists, false);
    });

    await t.test('listDirectories names the directories in the working tree', async () => {
      await git.writeFile('packages/core/deno.json', '{}');
      await git.writeFile('packages/web/package.json', '{}');
      await git.writeFile('packages/README.md', 'not a directory');
      await mkdir(join(dir, 'packages', 'empty'));

      assert.deepEqual((await git.listDirectories('packages')).sort(), ['core', 'empty', 'web']);
      assert.deepEqual(await git.listDirectories('packages/core'), []);
    });

    await t.test('listDirectories of a missing directory or of a file is empty', async () => {
      assert.deepEqual(await git.listDirectories('nonexistent'), []);
      assert.deepEqual(await git.listDirectories('packages/README.md'), []);
    });
  } finally {
    await cleanup();
  }
});

test('LocalGit.open', async (t) => {
  const { dir, git, cleanup } = await createTestRepo();
  const outside = await makeTempDir('pls-test-outside-');

  try {
    await git.writeFile('.pls/versions.json', '{}');
    await git.writeFile('packages/app/src/index.ts', 'export {};\n');
    await git.commitAll('chore: init');

    await t.test('from a subdirectory, works on the root of the repository', async () => {
      const opened = await LocalGit.open(join(dir, 'packages', 'app', 'src'));
      assert.equal(await opened.readFile('.pls/versions.json'), '{}');
      assert.equal(await opened.getHeadRevision(), await git.getHeadRevision());

      await opened.writeFile('CHANGELOG.md', '# Changelog\n');
      assert.equal(await git.readFile('CHANGELOG.md'), '# Changelog\n');
    });

    await t.test('outside a repository, says so', async () => {
      await assert.rejects(() => LocalGit.open(outside), (error: unknown) => {
        assert.ok(error instanceof PlsError);
        assert.equal(error.code, 'NOT_A_GIT_REPOSITORY');
        assert.ok(error.message.includes(outside), error.message);
        return true;
      });
    });
  } finally {
    await cleanup();
    await removeDir(outside);
  }
});

// --- Commit Operations ---

test('LocalGit commit operations', async (t) => {
  const { git, cleanup } = await createTestRepo();

  try {
    await t.test('commit stages and commits changes', async () => {
      await git.writeFile('file.txt', 'content');
      const rev = await git.commitAll('feat: initial commit');

      // Revision should be 40 hex characters
      assert.equal(rev.length, 40);
      assert.equal(/^[0-9a-f]+$/.test(rev), true);
    });

    await t.test('getHeadRevision returns current commit', async () => {
      const rev = await git.getHeadRevision();
      assert.equal(rev.length, 40);
    });

    await t.test('getCommitMessage returns commit message', async () => {
      const message = await git.getCommitMessage('HEAD');
      assert.equal(message.trim(), 'feat: initial commit');
    });

    await t.test('getCommitsSince returns commits after revision', async () => {
      const firstRev = await git.getHeadRevision();

      // Create more commits
      await git.writeFile('file2.txt', 'content2');
      await git.commitAll('fix: second commit');

      await git.writeFile('file3.txt', 'content3');
      await git.commitAll('feat: third commit');

      const commits = await git.getCommitsSince(firstRev);

      assert.equal(commits.length, 2);
      assert.equal(commits[0].type, 'feat');
      assert.equal(commits[0].description, 'third commit');
      assert.equal(commits[1].type, 'fix');
      assert.equal(commits[1].description, 'second commit');
    });

    await t.test('getCommitsSince with null returns all commits', async () => {
      const commits = await git.getCommitsSince(null);
      assert.equal(commits.length, 3);
    });
  } finally {
    await cleanup();
  }
});

test('LocalGit commit takes the given paths and nothing else', async (t) => {
  const { dir, git, cleanup } = await createTestRepo();

  try {
    await git.writeFile('tracked.txt', 'one\n');
    await git.writeFile('other.txt', 'one\n');
    await git.commitAll('chore: init');

    // The working tree before the commit: one file to commit that git knows,
    // one it does not know yet, and three things that are none of its business.
    await git.writeFile('tracked.txt', 'two\n');
    await git.writeFile('new/file.txt', 'new\n');
    await git.writeFile('other.txt', 'modified, not staged\n');
    await git.writeFile('staged.txt', 'staged by the user\n');
    await run(dir, ['git', 'add', 'staged.txt']);
    await git.writeFile('untracked.txt', 'untracked\n');

    const rev = await git.commit('chore: release v1.0.0', ['tracked.txt', 'new/file.txt']);

    await t.test('the commit holds the two paths', async () => {
      assert.equal(rev, await git.getHeadRevision());
      const changed = await run(dir, ['git', 'show', '--name-only', '--format=', 'HEAD']);
      assert.deepEqual(changed.split('\n').sort(), ['new/file.txt', 'tracked.txt']);
    });

    await t.test('the rest of the working tree is as it was', async () => {
      // untracked, staged, modified and not staged
      const status = await run(dir, ['git', 'status', '--porcelain']);
      assert.deepEqual(status.split('\n').map((line) => line.trim()).sort(), [
        '?? untracked.txt',
        'A  staged.txt',
        'M other.txt',
      ]);
    });
  } finally {
    await cleanup();
  }
});

// --- Tag Operations ---

test('LocalGit commit leaves out a path that .gitignore excludes', async (t) => {
  const { dir, git, cleanup } = await createTestRepo();

  try {
    await git.writeFile('.gitignore', 'CHANGELOG.md\n');
    await git.writeFile('version.txt', '1.0.0\n');
    await git.commitAll('chore: init');

    await t.test('the other paths are committed', async () => {
      await git.writeFile('version.txt', '1.1.0\n');
      await git.writeFile('CHANGELOG.md', '# Changelog\n');
      await git.commit('chore: release v1.1.0', ['version.txt', 'CHANGELOG.md']);

      const changed = await run(dir, ['git', 'show', '--name-only', '--format=', 'HEAD']);
      assert.equal(changed, 'version.txt');
      assert.equal(await run(dir, ['git', 'status', '--porcelain']), '');
    });

    await t.test('a commit of ignored paths only is refused, with the index untouched', async () => {
      await git.writeFile('staged.txt', 'staged by the user\n');
      await run(dir, ['git', 'add', 'staged.txt']);
      const head = await git.getHeadRevision();

      await assert.rejects(
        () => git.commit('chore: release v1.2.0', ['CHANGELOG.md']),
        (error: unknown) => {
          assert.ok(error instanceof PlsError);
          assert.equal(error.code, 'NOTHING_TO_COMMIT');
          assert.ok(error.message.includes('CHANGELOG.md'), error.message);
          return true;
        },
      );
      assert.equal(await git.getHeadRevision(), head);
      assert.equal(await run(dir, ['git', 'status', '--porcelain']), 'A  staged.txt');
    });
  } finally {
    await cleanup();
  }
});

test('LocalGit tag operations', async (t) => {
  const { git, cleanup } = await createTestRepo();

  try {
    // Create initial commit (required for tags)
    await git.writeFile('file.txt', 'content');
    await git.commitAll('feat: initial');
    const commitRev = await git.getHeadRevision();

    await t.test('createTag creates annotated tag', async () => {
      await git.createTag('v1.0.0', 'Release 1.0.0');

      // Verify tag exists
      const exists = await git.tagExists('v1.0.0');
      assert.equal(exists, true);
    });

    await t.test('getTagRevision returns commit revision', async () => {
      const rev = await git.getTagRevision('v1.0.0');
      assert.equal(rev, commitRev);
    });

    await t.test('getTagRevision returns null for missing tag', async () => {
      const rev = await git.getTagRevision('nonexistent');
      assert.equal(rev, null);
    });

    await t.test('getTagMessage returns tag message', async () => {
      const message = await git.getTagMessage('v1.0.0');
      assert.equal(message?.trim(), 'Release 1.0.0');
    });

    await t.test('tagExists returns false for missing tag', async () => {
      const exists = await git.tagExists('nonexistent');
      assert.equal(exists, false);
    });
  } finally {
    await cleanup();
  }
});

// --- Revision Operations ---

test('LocalGit revision operations', async (t) => {
  const { git, cleanup } = await createTestRepo();

  try {
    await git.writeFile('file.txt', 'content');
    await git.commitAll('feat: initial');
    const rev = await git.getHeadRevision();

    await t.test('revExists returns true for valid revision', async () => {
      const exists = await git.revExists(rev);
      assert.equal(exists, true);
    });

    await t.test('revExists returns false for invalid revision', async () => {
      const exists = await git.revExists('0000000000000000000000000000000000000000');
      assert.equal(exists, false);
    });
  } finally {
    await cleanup();
  }
});

// --- Shallow clones ---

test('LocalGit in a shallow clone', async (t) => {
  const { dir: origin, git: upstream, cleanup } = await createTestRepo();
  const clones: string[] = [];

  /** Clone `origin` the way actions/checkout does by default: one commit. */
  const shallowClone = async (): Promise<string> => {
    const dir = await makeTempDir('pls-test-shallow-');
    clones.push(dir);
    await run(dir, ['git', 'clone', '--quiet', '--depth', '1', pathToFileURL(origin).href, '.']);
    return dir;
  };

  try {
    await upstream.writeFile('.pls/versions.json', '{"version": "1.0.0"}');
    await upstream.commitAll('chore: release v1.0.0');
    const releaseRev = await upstream.getHeadRevision();
    await upstream.writeFile('a.txt', 'a');
    await upstream.commitAll('feat: add export command');
    await upstream.writeFile('b.txt', 'b');
    await upstream.commitAll('fix: handle empty input');

    await t.test('getCommitsSince fetches the history instead of finding nothing', async () => {
      const dir = await shallowClone();
      assert.equal(await run(dir, ['git', 'rev-parse', '--is-shallow-repository']), 'true');

      const commits = await new LocalGit(dir).getCommitsSince(releaseRev);

      assert.deepEqual(commits.map((c) => c.description), [
        'handle empty input',
        'add export command',
      ]);
      assert.equal(await run(dir, ['git', 'rev-parse', '--is-shallow-repository']), 'false');
    });

    await t.test('findCommitByContent finds the real commit, not the shallow root', async () => {
      const dir = await shallowClone();

      const rev = await new LocalGit(dir).findCommitByContent('"1.0.0"', '.pls/versions.json');

      assert.equal(rev, releaseRev);
    });

    await t.test('fails with instructions when the history cannot be fetched', async () => {
      const dir = await shallowClone();
      await run(dir, ['git', 'remote', 'set-url', 'origin', pathToFileURL(`${origin}-gone`).href]);

      await assert.rejects(
        () => new LocalGit(dir).getCommitsSince(releaseRev),
        (error: unknown) => {
          assert.ok(error instanceof PlsError);
          assert.equal(error.code, 'GIT_SHALLOW_CLONE');
          assert.ok(error.message.includes('fetch-depth: 0'), error.message);
          assert.ok(error.message.includes('git fetch --unshallow'), error.message);
          return true;
        },
      );
    });
  } finally {
    for (const dir of clones) await removeDir(dir);
    await cleanup();
  }
});

test('LocalGit getCommitsSince up to a given commit', async (t) => {
  const { dir: origin, git: upstream, cleanup } = await createTestRepo();
  const clone = await makeTempDir('pls-test-clone-');

  try {
    await upstream.writeFile('a.txt', 'a');
    await upstream.commitAll('chore: release v1.0.0');
    const releaseRev = await upstream.getHeadRevision();
    await upstream.writeFile('b.txt', 'b');
    await upstream.commitAll('feat: add export command');
    const first = await upstream.getHeadRevision();

    // Clone now, then the upstream branch moves on.
    await run(clone, ['git', 'clone', '--quiet', pathToFileURL(origin).href, '.']);
    await upstream.writeFile('c.txt', 'c');
    await upstream.commitAll('fix: handle empty input');
    const second = await upstream.getHeadRevision();
    const local = new LocalGit(clone);

    await t.test('stops at the given commit', async () => {
      const commits = await upstream.getCommitsSince(releaseRev, first);
      assert.deepEqual(commits.map((c) => c.description), ['add export command']);
    });

    await t.test('fetches a commit the clone does not have yet', async () => {
      assert.equal(await local.revExists(second), false);

      const commits = await local.getCommitsSince(releaseRev, second);

      assert.deepEqual(commits.map((c) => c.description), [
        'handle empty input',
        'add export command',
      ]);
    });

    await t.test('fails with instructions when that commit cannot be fetched', async () => {
      await assert.rejects(
        () => local.getCommitsSince(releaseRev, 'abcdefabcdefabcdefabcdefabcdefabcdefabcd'),
        (error: unknown) => {
          assert.ok(error instanceof PlsError);
          assert.equal(error.code, 'GIT_REVISION_MISSING');
          assert.ok(error.message.includes('git fetch origin'), error.message);
          return true;
        },
      );
    });
  } finally {
    await removeDir(clone);
    await cleanup();
  }
});

test('LocalGit getCommitsSince', async (t) => {
  const { git, cleanup } = await createTestRepo();

  try {
    await t.test('a repository without commits has no commits', async () => {
      assert.deepEqual(await git.getCommitsSince(null), []);
    });

    await git.writeFile('file.txt', 'content');
    await git.commitAll('feat: initial');

    await t.test('a revision that is not in the history is an error, not "no changes"', async () => {
      await assert.rejects(
        () => git.getCommitsSince('1234567890123456789012345678901234567890'),
        (error: unknown) => {
          assert.ok(error instanceof PlsError);
          assert.equal(error.code, 'GIT_REVISION_MISSING');
          assert.ok(error.message.includes('1234567'), error.message);
          return true;
        },
      );
    });
  } finally {
    await cleanup();
  }
});

// --- Content Search ---

test('LocalGit findCommitByContent', async (t) => {
  const { git, cleanup } = await createTestRepo();

  try {
    // Create file with version
    await git.writeFile('.pls/versions.json', '{"version": "1.0.0"}');
    await git.commitAll('chore: release v1.0.0');
    const releaseRev = await git.getHeadRevision();

    // Create more commits
    await git.writeFile('other.txt', 'unrelated');
    await git.commitAll('feat: other change');

    await t.test('finds commit that introduced string', async () => {
      const rev = await git.findCommitByContent('"version": "1.0.0"', '.pls/versions.json');
      assert.equal(rev, releaseRev);
    });

    await t.test('returns null for non-existent string', async () => {
      const rev = await git.findCommitByContent('nonexistent', '.pls/versions.json');
      assert.equal(rev, null);
    });
  } finally {
    await cleanup();
  }
});

// --- Branch Operations ---

test('LocalGit branch operations', async (t) => {
  const { git, cleanup } = await createTestRepo();

  try {
    await git.writeFile('file.txt', 'content');
    await git.commitAll('feat: initial');

    await t.test('getCurrentBranch returns branch name', async () => {
      const branch = await git.getCurrentBranch();
      assert.equal(branch, 'main');
    });

    await t.test('checkoutBranch creates and switches to branch', async () => {
      await git.checkoutBranch('feature', 'HEAD');
      const branch = await git.getCurrentBranch();
      assert.equal(branch, 'feature');
    });
  } finally {
    await cleanup();
  }
});

// --- Error Handling ---

test('LocalGit error handling', async (t) => {
  const { git, cleanup } = await createTestRepo();

  try {
    await t.test('commit with no changes throws PlsError', async () => {
      await assert.rejects(async () => {
        await git.commitAll('empty commit');
      }, (error: unknown) => {
        assert.ok(error instanceof PlsError);
        assert.ok(error.message.includes('Git command failed'), error.message);
        return true;
      });
    });
    await t.test('git that cannot be started is an error, not "nothing found"', async () => {
      // Queries that answer null or false when git says no must not do so
      // when git never ran: that would report an empty repository.
      const missing = new LocalGit('/pls-no-such-directory');
      for (
        const query of [
          () => missing.tagExists('v1.0.0'),
          () => missing.getRemoteInfo(),
          () => missing.getCommitsSince(null),
        ]
      ) {
        await assert.rejects(query, (error: unknown) => {
          assert.ok(error instanceof PlsError);
          assert.equal(error.code, 'GIT_NOT_STARTED');
          assert.ok(error.message.includes('/pls-no-such-directory'), error.message);
          return true;
        });
      }
    });
  } finally {
    await cleanup();
  }
});

// --- Conventional Commits Parsing ---

test('LocalGit parses conventional commits', async (t) => {
  const { git, cleanup } = await createTestRepo();

  try {
    await t.test('parses type, scope, and description', async () => {
      await git.writeFile('file.txt', 'content');
      await git.commitAll('feat(api): add new endpoint');

      const commits = await git.getCommitsSince(null);
      assert.equal(commits.length, 1);
      assert.equal(commits[0].type, 'feat');
      assert.equal(commits[0].scope, 'api');
      assert.equal(commits[0].description, 'add new endpoint');
    });

    await t.test('parses breaking change indicator', async () => {
      await git.writeFile('file2.txt', 'content');
      await git.commitAll('feat!: breaking change');

      const commits = await git.getCommitsSince(null);
      const breaking = commits.find((c) => c.breaking);
      assert.equal(breaking?.breaking, true);
      assert.equal(breaking?.description, 'breaking change');
    });

    await t.test('parses BREAKING CHANGE footer', async () => {
      await git.writeFile('file3.txt', 'content');
      await git.commitAll('feat: normal commit\n\nBREAKING CHANGE: this breaks things');

      const commits = await git.getCommitsSince(null);
      const breaking = commits.find((c) => c.description === 'normal commit');
      assert.equal(breaking?.breaking, true);
    });
  } finally {
    await cleanup();
  }
});
