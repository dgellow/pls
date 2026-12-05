/**
 * Tests for PR release workflow.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CodeHost, LocalRepo } from '../domain/vcs.ts';
import type { Commit, CommitType, ReleaseTag } from '../domain/types.ts';
import { PlsError } from '../lib/error.ts';
import { releaseWorkflow } from './pr-release.ts';

/**
 * Create a mock LocalRepo.
 */
function createMockRepo(overrides: Partial<LocalRepo> = {}): LocalRepo {
  return {
    readFile: () => Promise.resolve(null),
    fileExists: () => Promise.resolve(false),
    getCommitsSince: () => Promise.resolve([]),
    getHeadRevision: () => Promise.resolve('head-rev'),
    getCommitMessage: () => Promise.resolve(''),
    getTagRevision: () => Promise.resolve(null),
    getTagMessage: () => Promise.resolve(null),
    tagExists: () => Promise.resolve(false),
    writeFile: () => Promise.resolve(),
    commit: () => Promise.resolve('new-rev'),
    createTag: () => Promise.resolve(),
    push: () => Promise.resolve(),
    findCommitByContent: () => Promise.resolve(null),
    ...overrides,
  } as LocalRepo;
}

/**
 * Create a mock GitHub client.
 */
function createMockHost(overrides: Partial<CodeHost> = {}): CodeHost {
  return {
    prDescription: {
      commitReference: (rev: string) => rev,
      maxLength: 65_536,
      fileUrl: (path: string, rev: string) => `https://host.test/blob/${rev}/${path}`,
    },
    releaseDescription: {
      commitReference: (rev: string) => rev,
      maxLength: 125_000,
      fileUrl: (path: string, rev: string) => `https://host.test/blob/${rev}/${path}`,
    },
    readFile: () => Promise.resolve(null),
    fileExists: () => Promise.resolve(false),
    commit: () => Promise.resolve('new-rev'),
    getBranchRevision: () => Promise.resolve(null),
    pointBranch: () => Promise.resolve(),
    createBranch: () => Promise.resolve(),
    branchExists: () => Promise.resolve(false),
    ensureBranch: () => Promise.resolve(),
    createTag: () => Promise.resolve(),
    getTag: () => Promise.resolve(null),
    findPR: () => Promise.resolve(null),
    findMergedPR: () => Promise.resolve(null),
    getPR: () => Promise.resolve({ number: 1, title: '', body: '', branch: '', url: '' }),
    createPR: () => Promise.resolve({ number: 1, title: '', body: '', branch: '', url: '' }),
    updatePR: () => Promise.resolve(),
    getCommitsAhead: () => Promise.resolve([]),
    commentOnPR: () => Promise.resolve(),
    createRelease: () => Promise.resolve(''),
    releaseExists: () => Promise.resolve(false),
    getReleaseUrl: () => Promise.resolve(null),
    ...overrides,
  } as CodeHost;
}

/** Overrides for a repository whose HEAD is the release commit that set `version`. */
function atReleaseCommit(
  version: string,
  from: string,
  type: 'major' | 'minor' | 'patch' = 'minor',
): Partial<LocalRepo> {
  return {
    getHeadRevision: () => Promise.resolve('head-rev'),
    readFile: (path) =>
      Promise.resolve(
        path === '.pls/versions.json' ? JSON.stringify({ '.': { version } }, null, 2) + '\n' : null,
      ),
    findCommitByContent: () => Promise.resolve('head-rev'),
    getCommitMessage: () =>
      Promise.resolve(
        `chore: release v${version}\n\n---pls-release---\nversion: ${version}\n` +
          `from: ${from}\ntype: ${type}\n---pls-release---`,
      ),
  };
}

function makeCommit(type: CommitType | null, description: string): Commit {
  return {
    rev: 'abc123',
    type,
    scope: null,
    description,
    breaking: false,
    breakingNotes: [],
    body: null,
    merge: false,
  };
}

test('releaseWorkflow', async (t) => {
  await t.test('gets commits since previous release tag, not all commits', async () => {
    const previousTagRev = 'previous-release-rev';
    let capturedSinceRev: string | null = 'not-called';

    const repo = createMockRepo({
      ...atReleaseCommit('1.1.0', '1.0.0'),
      getCommitsSince: (rev) => {
        capturedSinceRev = rev;
        return Promise.resolve([makeCommit('feat', 'new feature')]);
      },
    });

    const host = createMockHost({
      getTag: (name) => {
        if (name === 'v1.1.0') {
          // New tag doesn't exist yet
          return Promise.resolve(null);
        }
        if (name === 'v1.0.0') {
          // Previous release tag exists
          return Promise.resolve({
            name: 'v1.0.0',
            rev: previousTagRev,
            message: 'Release v1.0.0',
            isPlsRelease: true,
            metadata: { version: '1.0.0', from: '0.9.0', type: 'minor' },
          } as ReleaseTag);
        }
        return Promise.resolve(null);
      },
      createTag: () => Promise.resolve(),
      createRelease: () => Promise.resolve('https://github.com/test/releases/v1.1.0'),
    });

    await releaseWorkflow(repo, host);

    // Should have called getCommitsSince with the previous tag's revision
    assert.equal(capturedSinceRev, previousTagRev);
  });

  await t.test('handles missing previous tag gracefully', async () => {
    let capturedSinceRev: string | null = 'not-called';

    const repo = createMockRepo({
      ...atReleaseCommit('1.0.0', '0.0.0'),
      getCommitsSince: (rev) => {
        capturedSinceRev = rev;
        return Promise.resolve([makeCommit('feat', 'initial feature')]);
      },
    });

    const host = createMockHost({
      getTag: () => Promise.resolve(null), // No tags exist
      createTag: () => Promise.resolve(),
      createRelease: () => Promise.resolve('https://github.com/test/releases/v1.0.0'),
    });

    await releaseWorkflow(repo, host);

    // Should have called getCommitsSince with null (no previous tag)
    assert.equal(capturedSinceRev, null);
  });

  await t.test('creates GitHub Release when tag already exists but release missing', async () => {
    let createReleaseCalled = false;

    const repo = createMockRepo({
      ...atReleaseCommit('1.1.0', '1.0.0'),
      getCommitsSince: () => Promise.resolve([makeCommit('feat', 'new feature')]),
    });

    const host = createMockHost({
      getTag: (name) => {
        if (name === 'v1.1.0') {
          return Promise.resolve({
            name: 'v1.1.0',
            rev: 'head-rev',
            message:
              'Release v1.1.0\n\n---pls-release---\nversion: 1.1.0\nfrom: 1.0.0\ntype: minor\n---pls-release---',
            isPlsRelease: true,
            metadata: { version: '1.1.0', from: '1.0.0', type: 'minor' as const },
          });
        }
        if (name === 'v1.0.0') {
          return Promise.resolve({
            name: 'v1.0.0',
            rev: 'prev-rev',
            message: 'Release v1.0.0',
            isPlsRelease: true,
            metadata: { version: '1.0.0', from: '0.0.0', type: 'minor' as const },
          });
        }
        return Promise.resolve(null);
      },
      createRelease: () => {
        createReleaseCalled = true;
        return Promise.resolve('https://github.com/test/releases/v1.1.0');
      },
    });

    const result = await releaseWorkflow(repo, host);

    assert.equal(result.alreadyExists, true);
    assert.equal(result.url, 'https://github.com/test/releases/v1.1.0');
    assert.equal(createReleaseCalled, true);
  });

  await t.test('returns existing release URL when both tag and release exist', async () => {
    const repo = createMockRepo({
      ...atReleaseCommit('1.1.0', '1.0.0'),
      getCommitsSince: () => Promise.resolve([makeCommit('feat', 'feature')]),
    });

    const host = createMockHost({
      getTag: (name) => {
        if (name === 'v1.1.0') {
          return Promise.resolve({
            name: 'v1.1.0',
            rev: 'head-rev',
            message:
              'Release v1.1.0\n\n---pls-release---\nversion: 1.1.0\nfrom: 1.0.0\ntype: minor\n---pls-release---',
            isPlsRelease: true,
            metadata: { version: '1.1.0', from: '1.0.0', type: 'minor' as const },
          });
        }
        return Promise.resolve(null);
      },
      createRelease: () => {
        throw new PlsError('Validation Failed', 'GITHUB_API_ERROR', { status: 422 });
      },
      getReleaseUrl: () => Promise.resolve('https://github.com/test/releases/v1.1.0'),
    });

    const result = await releaseWorkflow(repo, host);

    assert.equal(result.alreadyExists, true);
    assert.equal(result.url, 'https://github.com/test/releases/v1.1.0');
  });

  await t.test('fails when the release neither exists nor can be created', async () => {
    const repo = createMockRepo({
      ...atReleaseCommit('1.1.0', '1.0.0'),
      getCommitsSince: () => Promise.resolve([]),
    });

    const host = createMockHost({
      getTag: (name) => {
        if (name === 'v1.1.0') {
          return Promise.resolve({
            name: 'v1.1.0',
            rev: 'head-rev',
            message:
              'Release v1.1.0\n\n---pls-release---\nversion: 1.1.0\nfrom: 1.0.0\ntype: minor\n---pls-release---',
            isPlsRelease: true,
            metadata: { version: '1.1.0', from: '1.0.0', type: 'minor' as const },
          });
        }
        return Promise.resolve(null);
      },
      createRelease: () => {
        throw new PlsError(
          'GitHub API error: 403 Forbidden\n{"message":"Resource not accessible by integration"}',
          'GITHUB_API_ERROR',
          { status: 403 },
        );
      },
      getReleaseUrl: () => Promise.resolve(null),
    });

    await assert.rejects(() => releaseWorkflow(repo, host), (error: unknown) => {
      assert.ok(error instanceof PlsError);
      assert.equal(error.code, 'RELEASE_CREATE_FAILED');
      assert.ok(error.message.includes('v1.1.0'), error.message);
      assert.ok(error.message.includes('403'), error.message);
      assert.ok(error.message.includes('contents: write'), error.message);
      return true;
    });
  });

  await t.test('finds the release when the response to creating it was lost', async () => {
    let created = false;
    const repo = createMockRepo({
      ...atReleaseCommit('1.1.0', '1.0.0'),
      getCommitsSince: () => Promise.resolve([makeCommit('feat', 'new feature')]),
    });

    const host = createMockHost({
      createRelease: () => {
        created = true; // GitHub applied the request, the answer never arrived
        throw new TypeError('connection closed before message completed');
      },
      getReleaseUrl: () =>
        Promise.resolve(created ? 'https://github.com/test/releases/v1.1.0' : null),
    });

    const result = await releaseWorkflow(repo, host);

    assert.equal(result.released, true);
    assert.equal(result.url, 'https://github.com/test/releases/v1.1.0');
  });

  await t.test('does not try to create a release that exists', async () => {
    let createReleaseCalled = false;
    const repo = createMockRepo({
      ...atReleaseCommit('1.1.0', '1.0.0'),
    });

    const host = createMockHost({
      getTag: (name) =>
        Promise.resolve(
          name === 'v1.1.0'
            ? {
              name: 'v1.1.0',
              rev: 'head-rev',
              message: null,
              isPlsRelease: true,
              metadata: { version: '1.1.0', from: '1.0.0', type: 'minor' as const },
            }
            : null,
        ),
      createRelease: () => {
        createReleaseCalled = true;
        return Promise.resolve('unexpected');
      },
      getReleaseUrl: () => Promise.resolve('https://github.com/test/releases/v1.1.0'),
    });

    const result = await releaseWorkflow(repo, host);

    assert.equal(result.url, 'https://github.com/test/releases/v1.1.0');
    assert.equal(createReleaseCalled, false);
  });

  // Another run creates the tag between this run's lookup and its createTag.
  const concurrentRun = (racedRev: string | null, failure: PlsError) => {
    let created = false;
    const prev = {
      name: 'v1.0.0',
      rev: 'prev-rev',
      message: 'Release v1.0.0',
      isPlsRelease: true,
      metadata: { version: '1.0.0', from: '0.0.0', type: 'minor' as const },
    };
    return {
      getTag: (name: string) => {
        if (name === 'v1.0.0') return Promise.resolve(prev);
        if (name === 'v1.1.0' && created && racedRev) {
          return Promise.resolve({
            name,
            rev: racedRev,
            message: 'Release v1.1.0',
            isPlsRelease: true,
            metadata: { version: '1.1.0', from: '1.0.0', type: 'minor' as const },
          });
        }
        return Promise.resolve(null);
      },
      createTag: () => {
        created = true;
        throw failure;
      },
    };
  };

  await t.test('a tag another run creates at the same commit is not an error', async () => {
    const repo = createMockRepo({
      ...atReleaseCommit('1.1.0', '1.0.0'),
      getCommitsSince: () => Promise.resolve([makeCommit('feat', 'new feature')]),
    });
    // The error's wording plays no part: only the tag that exists afterwards.
    const host = createMockHost({
      ...concurrentRun('head-rev', new PlsError('worded otherwise', 'GITHUB_API_ERROR')),
      createRelease: () => Promise.resolve('https://github.com/test/releases/v1.1.0'),
    });

    const result = await releaseWorkflow(repo, host);

    assert.equal(result.alreadyExists, true);
    assert.equal(result.url, 'https://github.com/test/releases/v1.1.0');
  });

  await t.test('a tag another run creates at another commit stops the release', async () => {
    const repo = createMockRepo(atReleaseCommit('1.1.0', '1.0.0'));
    const host = createMockHost(
      concurrentRun('other-rev', new PlsError('Reference already exists', 'GITHUB_API_ERROR')),
    );

    await assert.rejects(() => releaseWorkflow(repo, host), (error: unknown) => {
      assert.ok(error instanceof PlsError);
      assert.equal(error.code, 'TAG_ON_OTHER_COMMIT');
      assert.ok(error.message.includes('git push origin :refs/tags/v1.1.0'), error.message);
      return true;
    });
  });

  await t.test('a failed tag creation with no tag afterwards is the failure', async () => {
    const repo = createMockRepo(atReleaseCommit('1.1.0', '1.0.0'));
    const forbidden = new PlsError('may not', 'GITHUB_FORBIDDEN', { status: 403 });
    const host = createMockHost(concurrentRun(null, forbidden));

    await assert.rejects(() => releaseWorkflow(repo, host), (error: unknown) => {
      assert.ok(error instanceof PlsError);
      assert.deepEqual(error, forbidden);
      return true;
    });
  });

  await t.test('creates release after concurrent tag creation', async () => {
    let createReleaseCalled = false;

    const repo = createMockRepo({
      ...atReleaseCommit('1.1.0', '1.0.0'),
      getCommitsSince: () => Promise.resolve([makeCommit('feat', 'new feature')]),
    });

    const host = createMockHost({
      ...concurrentRun(
        'head-rev',
        new PlsError('Reference already exists', 'GITHUB_API_ERROR', { status: 422 }),
      ),
      createRelease: () => {
        createReleaseCalled = true;
        return Promise.resolve('https://github.com/test/releases/v1.1.0');
      },
    });

    const result = await releaseWorkflow(repo, host);

    assert.equal(result.alreadyExists, true);
    assert.equal(result.url, 'https://github.com/test/releases/v1.1.0');
    assert.equal(createReleaseCalled, true);
  });

  await t.test('ignores a release block for a version the tree does not have', async () => {
    const createdTags: string[] = [];
    const repo = createMockRepo({
      // A contributor's commit, squash-merged: the message claims 99.0.0,
      // the files on main still say 1.0.0.
      readFile: (path) =>
        Promise.resolve(
          path === '.pls/versions.json' ? '{\n  ".": {\n    "version": "1.0.0"\n  }\n}\n' : null,
        ),
      findCommitByContent: () => Promise.resolve('release-1.0.0-rev'),
      getCommitMessage: () =>
        Promise.resolve(
          'docs: fix typo in readme\n\n---pls-release---\nversion: 99.0.0\nfrom: 1.0.0\n' +
            'type: major\n---pls-release---',
        ),
    });

    const host = createMockHost({
      getTag: (name) =>
        Promise.resolve(
          name === 'v1.0.0'
            ? {
              name: 'v1.0.0',
              rev: 'release-1.0.0-rev',
              message: null,
              isPlsRelease: true,
              metadata: { version: '1.0.0', from: '0.9.0', type: 'minor' as const },
            }
            : null,
        ),
      createTag: (name) => {
        createdTags.push(name);
        return Promise.resolve();
      },
      getReleaseUrl: () => Promise.resolve('https://github.com/test/releases/v1.0.0'),
    });

    const result = await releaseWorkflow(repo, host);

    assert.deepEqual(createdTags, []);
    assert.equal(result.released, false);
    assert.equal(result.version, '1.0.0');
    assert.equal(result.alreadyExists, true);
  });

  await t.test('tags the commit that set the version, not a later commit that claims it', async () => {
    let taggedRev: string | null = null;
    let tagMessage = '';
    const repo = createMockRepo({
      // 1.1.0 was set by an earlier release commit whose tag is missing. HEAD is
      // a later commit whose message carries a block naming the same version.
      readFile: (path) =>
        Promise.resolve(
          path === '.pls/versions.json' ? JSON.stringify({ '.': { version: '1.1.0' } }) : null,
        ),
      findCommitByContent: () => Promise.resolve('release-1.1.0-rev'),
      getCommitMessage: (ref) =>
        Promise.resolve(
          ref === 'release-1.1.0-rev'
            ? 'chore: release v1.1.0\n\n---pls-release---\nversion: 1.1.0\nfrom: 1.0.0\n' +
              'type: minor\n---pls-release---'
            : 'docs: fix typo\n\n---pls-release---\nversion: 1.1.0\nfrom: 0.1.0\n' +
              'type: major\n---pls-release---',
        ),
    });

    const host = createMockHost({
      createTag: (_name, rev, message) => {
        taggedRev = rev;
        tagMessage = message;
        return Promise.resolve();
      },
      createRelease: () => Promise.resolve('https://github.com/test/releases/v1.1.0'),
    });

    const result = await releaseWorkflow(repo, host);

    assert.equal(result.released, true);
    assert.equal(taggedRev, 'release-1.1.0-rev');
    // from and type come from the release commit, not from HEAD's message
    assert.ok(tagMessage.includes('from: 1.0.0'), tagMessage);
    assert.ok(tagMessage.includes('type: minor'), tagMessage);
  });

  await t.test('release notes stop at the release commit when run on a later commit', async () => {
    const scopes: Array<string | undefined> = [];
    const repo = createMockRepo({
      // HEAD is two commits after the release of 1.1.0, whose tag is missing.
      readFile: (path) =>
        Promise.resolve(
          path === '.pls/versions.json' ? JSON.stringify({ '.': { version: '1.1.0' } }) : null,
        ),
      findCommitByContent: () => Promise.resolve('release-1.1.0-rev'),
      getCommitMessage: () =>
        Promise.resolve(
          'chore: release v1.1.0\n\n---pls-release---\nversion: 1.1.0\nfrom: 1.0.0\n' +
            'type: minor\n---pls-release---',
        ),
      getCommitsSince: (_rev, until) => {
        scopes.push(until);
        return Promise.resolve([makeCommit('feat', 'add export command')]);
      },
    });

    await releaseWorkflow(repo, createMockHost());

    assert.deepEqual(scopes, ['release-1.1.0-rev']);
  });

  await t.test('release notes use the checkout when it is the release commit', async () => {
    const scopes: Array<string | undefined> = [];
    const repo = createMockRepo({
      ...atReleaseCommit('1.1.0', '1.0.0'),
      getCommitsSince: (_rev, until) => {
        scopes.push(until);
        return Promise.resolve([]);
      },
    });

    await releaseWorkflow(repo, createMockHost());

    assert.deepEqual(scopes, [undefined]);
  });

  await t.test('refuses a tag that already points at another commit', async () => {
    const created: string[] = [];
    const repo = createMockRepo({
      ...atReleaseCommit('1.1.0', '1.0.0'),
    });

    const host = createMockHost({
      getTag: (name) =>
        Promise.resolve(
          name === 'v1.1.0'
            ? {
              name: 'v1.1.0',
              rev: 'stray000000000',
              message: null, // a lightweight tag someone pushed
              isPlsRelease: false,
              metadata: null,
            }
            : null,
        ),
      createTag: (name) => {
        created.push(`tag ${name}`);
        return Promise.resolve();
      },
      createRelease: (tagName) => {
        created.push(`release ${tagName}`);
        return Promise.resolve('unexpected');
      },
    });

    await assert.rejects(() => releaseWorkflow(repo, host), (error: unknown) => {
      assert.ok(error instanceof PlsError);
      assert.equal(error.code, 'TAG_ON_OTHER_COMMIT');
      assert.ok(error.message.includes('v1.1.0'), error.message);
      assert.ok(error.message.includes('stray00'), error.message);
      assert.ok(error.message.includes('head-re'), error.message);
      assert.ok(error.message.includes('git push origin :refs/tags/v1.1.0'), error.message);
      return true;
    });
    assert.deepEqual(created, []);
  });

  await t.test('leaves a tag from before adoption alone', async () => {
    // The project tagged v1.0.0 by hand, then adopted pls at 1.0.0: the commit
    // that set the version is the init commit, not a pls release commit.
    let tagCreated = false;
    const repo = createMockRepo({
      readFile: (path) =>
        Promise.resolve(
          path === '.pls/versions.json' ? JSON.stringify({ '.': { version: '1.0.0' } }) : null,
        ),
      findCommitByContent: () => Promise.resolve('init-rev'),
      getCommitMessage: () => Promise.resolve('chore: initialize pls'),
    });

    const host = createMockHost({
      getTag: (name) =>
        Promise.resolve(
          name === 'v1.0.0'
            ? { name, rev: 'manual-rev', message: null, isPlsRelease: false, metadata: null }
            : null,
        ),
      createTag: () => {
        tagCreated = true;
        throw new PlsError('Reference already exists', 'GITHUB_API_ERROR', { status: 422 });
      },
      getReleaseUrl: () => Promise.resolve('https://github.com/test/releases/v1.0.0'),
    });

    const result = await releaseWorkflow(repo, host);

    assert.equal(tagCreated, true);
    assert.equal(result.alreadyExists, true);
    assert.equal(result.url, 'https://github.com/test/releases/v1.0.0');
  });

  await t.test('searches for the quoted version, so a prerelease is not mistaken for it', async () => {
    const searches: string[] = [];
    const repo = createMockRepo({
      ...atReleaseCommit('1.1.0', '1.1.0-beta.0'),
      findCommitByContent: (search) => {
        searches.push(search);
        return Promise.resolve('head-rev');
      },
    });

    await releaseWorkflow(repo, createMockHost());

    assert.deepEqual(searches, ['"1.1.0"']);
  });

  await t.test('does nothing without .pls/versions.json, whatever the commit message says', async () => {
    let tagCreated = false;
    const repo = createMockRepo({
      getCommitMessage: () =>
        Promise.resolve(
          'chore: x\n\n---pls-release---\nversion: 5.0.0\nfrom: 1.0.0\ntype: major\n---pls-release---',
        ),
    });
    const host = createMockHost({
      createTag: () => {
        tagCreated = true;
        return Promise.resolve();
      },
    });

    const result = await releaseWorkflow(repo, host);

    assert.equal(tagCreated, false);
    assert.equal(result.version, null);
  });
});

test('releaseWorkflow writes the CHANGELOG.md entry into the release', async (t) => {
  const changelog = '# Changelog\n\n## 1.1.0\n\n### ⚠️ Breaking Changes\n\n- drop v1\n\n' +
    '  the v1 handlers are gone\n\n### Features\n\n- add export\n\n## 1.0.0\n\n- Initial release\n';

  /** The repository at the release commit of 1.1.0, with `files` in its tree. */
  const repoWith = (files: Record<string, string>) => {
    const release = atReleaseCommit('1.1.0', '1.0.0');
    return createMockRepo({
      ...release,
      readFile: (path) => path in files ? Promise.resolve(files[path]) : release.readFile!(path),
      getCommitsSince: () =>
        Promise.resolve([
          { ...makeCommit('feat', 'drop v1'), breaking: true },
          makeCommit('feat', 'add export'),
        ]),
    });
  };
  /** A host that records the release body and the tag message. */
  const recording = (overrides: Partial<CodeHost> = {}) => {
    const seen = { body: '', tagMessage: '' };
    const host = createMockHost({
      createTag: (_name, _rev, message) => {
        seen.tagMessage = message;
        return Promise.resolve();
      },
      createRelease: (_tag, _name, body) => {
        seen.body = body;
        return Promise.resolve('https://host.test/releases/v1.1.0');
      },
      ...overrides,
    });
    return { host, seen };
  };

  await t.test('the release says what the changelog says for its version', async () => {
    const { host, seen } = recording();

    await releaseWorkflow(repoWith({ 'CHANGELOG.md': changelog }), host);

    assert.equal(
      seen.body,
      '### ⚠️ Breaking Changes\n\n- drop v1\n\n  the v1 handlers are gone\n\n### Features\n\n- add export',
    );
  });

  await t.test('the tag message lists the commits, a breaking one marked with "!"', async () => {
    const { host, seen } = recording();

    await releaseWorkflow(repoWith({ 'CHANGELOG.md': changelog }), host);

    assert.ok(
      seen.tagMessage.includes('## Changes\n- feat!: drop v1\n- feat: add export\n'),
      seen.tagMessage,
    );
  });

  await t.test('without an entry for the version, the release lists the commits', async () => {
    const { host, seen } = recording();

    await releaseWorkflow(repoWith({ 'CHANGELOG.md': '# Changelog\n\n## 1.0.0\n\n- x\n' }), host);
    assert.equal(seen.body, '## Changes\n- feat!: drop v1\n- feat: add export');

    await releaseWorkflow(repoWith({}), host);
    assert.equal(seen.body, '## Changes\n- feat!: drop v1\n- feat: add export');
  });

  await t.test('an entry longer than the host accepts becomes a link to it', async () => {
    const { host, seen } = recording({
      releaseDescription: {
        commitReference: (rev) => rev,
        maxLength: 40,
        fileUrl: (path, rev) => `https://host.test/blob/${rev}/${path}`,
      },
    });

    await releaseWorkflow(repoWith({ 'CHANGELOG.md': changelog }), host);

    assert.equal(
      seen.body,
      'The notes of this release are longer than a release description can be. ' +
        'They are in [CHANGELOG.md](https://host.test/blob/head-rev/CHANGELOG.md).',
    );
  });
});

test('releaseWorkflow with a publish step', async (t) => {
  const prev = {
    name: 'v1.0.0',
    rev: 'prev-rev',
    message: 'Release v1.0.0',
    isPlsRelease: true,
    metadata: { version: '1.0.0', from: '0.0.0', type: 'minor' as const },
  };
  const tagged = {
    name: 'v1.1.0',
    rev: 'head-rev',
    message:
      'Release v1.1.0\n\n---pls-release---\nversion: 1.1.0\nfrom: 1.0.0\ntype: minor\n---pls-release---',
    isPlsRelease: true,
    metadata: { version: '1.1.0', from: '1.0.0', type: 'minor' as const },
  };

  await t.test('publishes after the tag and before the GitHub Release', async () => {
    const order: string[] = [];
    const host = createMockHost({
      getTag: (name) => Promise.resolve(name === 'v1.0.0' ? prev : null),
      createTag: () => {
        order.push('tag');
        return Promise.resolve();
      },
      createRelease: () => {
        order.push('release');
        return Promise.resolve('https://github.com/test/releases/v1.1.0');
      },
    });

    const result = await releaseWorkflow(createMockRepo(atReleaseCommit('1.1.0', '1.0.0')), host, {
      publish: (release) => {
        order.push(`publish ${release.version} ${release.tag}`);
        return Promise.resolve();
      },
    });

    assert.deepEqual(order, ['tag', 'publish 1.1.0 v1.1.0', 'release']);
    assert.equal(result.released, true);
    assert.equal(result.published, true);
  });

  await t.test('a failed publish leaves the tag without its release', async () => {
    let releaseCreated = false;
    const host = createMockHost({
      getTag: (name) => Promise.resolve(name === 'v1.0.0' ? prev : null),
      createRelease: () => {
        releaseCreated = true;
        return Promise.resolve('');
      },
    });

    await assert.rejects(
      () =>
        releaseWorkflow(createMockRepo(atReleaseCommit('1.1.0', '1.0.0')), host, {
          publish: () =>
            Promise.reject(new PlsError('exited with code 1', 'PUBLISH_COMMAND_FAILED')),
        }),
      (error: unknown) => {
        assert.ok(error instanceof PlsError);
        assert.equal(error.code, 'PUBLISH_FAILED');
        assert.ok(
          error.message.includes('Tag v1.1.0 exists, but publishing it failed'),
          error.message,
        );
        assert.ok(error.message.includes('run "pls release" again'), error.message);
        return true;
      },
    );
    assert.equal(releaseCreated, false);
  });

  await t.test('the next run publishes a tag that has no release yet', async () => {
    let published = 0;
    const host = createMockHost({
      getTag: (name) =>
        Promise.resolve(name === 'v1.0.0' ? prev : name === 'v1.1.0' ? tagged : null),
      createRelease: () => Promise.resolve('https://github.com/test/releases/v1.1.0'),
    });

    const result = await releaseWorkflow(createMockRepo(atReleaseCommit('1.1.0', '1.0.0')), host, {
      publish: () => {
        published++;
        return Promise.resolve();
      },
    });

    assert.equal(published, 1);
    assert.equal(result.alreadyExists, true);
    assert.equal(result.published, true);
    assert.equal(result.url, 'https://github.com/test/releases/v1.1.0');
  });

  await t.test('a complete release is not published again', async () => {
    let published = 0;
    const host = createMockHost({
      getTag: (name) =>
        Promise.resolve(name === 'v1.0.0' ? prev : name === 'v1.1.0' ? tagged : null),
      getReleaseUrl: () => Promise.resolve('https://github.com/test/releases/v1.1.0'),
    });

    const result = await releaseWorkflow(createMockRepo(atReleaseCommit('1.1.0', '1.0.0')), host, {
      publish: () => {
        published++;
        return Promise.resolve();
      },
    });

    assert.equal(published, 0);
    assert.equal(result.published, false);
  });

  await t.test('does not publish the version a project had when it adopted pls', async () => {
    let published = 0;
    let releaseCreated = false;
    const repo = createMockRepo({
      ...atReleaseCommit('1.0.0', '1.0.0'),
      getCommitMessage: () => Promise.resolve('chore: initialize pls'),
    });
    const host = createMockHost({
      createRelease: () => {
        releaseCreated = true;
        return Promise.resolve('https://github.com/test/releases/v1.0.0');
      },
    });

    const result = await releaseWorkflow(repo, host, {
      publish: () => {
        published++;
        return Promise.resolve();
      },
    });

    assert.equal(published, 0);
    assert.equal(result.published, false);
    assert.equal(releaseCreated, true);
  });

  await t.test('says that the next run publishes again when the release then fails', async () => {
    const host = createMockHost({
      getTag: (name) => Promise.resolve(name === 'v1.0.0' ? prev : null),
      createRelease: () => Promise.reject(new PlsError('may not', 'GITHUB_FORBIDDEN')),
    });

    await assert.rejects(
      () =>
        releaseWorkflow(createMockRepo(atReleaseCommit('1.1.0', '1.0.0')), host, {
          publish: () => Promise.resolve(),
        }),
      (error: unknown) => {
        assert.ok(error instanceof PlsError);
        assert.equal(error.code, 'RELEASE_CREATE_FAILED');
        assert.equal(error.details?.published, true);
        assert.ok(
          error.message.includes('has to accept a version that is already published'),
          error.message,
        );
        return true;
      },
    );
  });
});
