/**
 * Tests for the prep workflow: what it does when the base branch moves while
 * it runs.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CodeHost, HostCommit, LocalRepo } from '../domain/vcs.ts';
import type { Commit, FileChanges, PullRequest } from '../domain/types.ts';
import { PlsError } from '../lib/error.ts';
import { prepWorkflow } from './pr-create.ts';

const VERSIONS = '{\n  ".": {\n    "version": "1.0.0"\n  }\n}\n';

function commit(description: string): Commit {
  return {
    rev: description,
    type: 'feat',
    scope: null,
    description,
    breaking: false,
    breakingNotes: [],
    body: null,
    merge: false,
  };
}

/**
 * A repository at 1.0.0 whose base branch points at each of `tips` in turn,
 * one per time prep asks. `history` maps a tip to the commits since v1.0.0.
 * The files it holds besides .pls/versions.json go in `files`.
 */
function fixture(
  tips: string[],
  history: Record<string, Commit[]>,
  existingPR: PullRequest | null = null,
  ahead: HostCommit[] = [],
) {
  const comments: string[] = [];
  const asked: string[] = [];
  const reads: Array<string | undefined> = [];
  const files = new Map<string, string>();
  const commits: Array<{ parent: string; changelog: string; files: FileChanges }> = [];
  const branchUpdates: string[] = [];
  const prBodies: string[] = [];
  let tipCalls = 0;

  const repo = {
    getHeadRevision: () => Promise.resolve(tips[0]),
    getCommitsSince: (_rev: string | null, until?: string) => {
      asked.push(until ?? 'HEAD');
      return Promise.resolve(history[until ?? tips[0]]);
    },
    findCommitByContent: () => Promise.resolve(null),
  } as unknown as LocalRepo;

  const host = {
    getBranchRevision: () => Promise.resolve(tips[Math.min(tipCalls++, tips.length - 1)]),
    readFile: (path: string, ref?: string) => {
      reads.push(ref);
      return Promise.resolve(path === '.pls/versions.json' ? VERSIONS : files.get(path) ?? null);
    },
    getTag: () =>
      Promise.resolve({
        name: 'v1.0.0',
        rev: 'v1',
        message: null,
        isPlsRelease: true,
        metadata: null,
      }),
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
    findPR: () => Promise.resolve(existingPR),
    updatePR: () => Promise.resolve(),
    getCommitsAhead: () => Promise.resolve(ahead),
    commentOnPR: (_number: number, body: string) => {
      comments.push(body);
      return Promise.resolve();
    },
    commit: (changes: FileChanges, _message: string, parent: string) => {
      commits.push({ parent, changelog: changes.get('CHANGELOG.md') ?? '', files: changes });
      return Promise.resolve(`release-on-${parent}`);
    },
    ensureBranch: (_branch: string, rev: string) => {
      branchUpdates.push(rev);
      return Promise.resolve();
    },
    createPR: (options: { title: string; body: string; head: string }) => {
      prBodies.push(options.body);
      return Promise.resolve({
        number: 1,
        title: options.title,
        body: options.body,
        branch: options.head,
        url: 'u',
      });
    },
  } as unknown as CodeHost;

  return { repo, host, files, asked, reads, commits, branchUpdates, prBodies, comments };
}

const options = { baseBranch: 'main', releaseBranch: 'pls-release', dryRun: false };

test('prepWorkflow: the release commit has the manifests and the npm lockfile', async () => {
  const f = fixture(['c1'], { c1: [commit('add export command')] });
  const lockfile = '{\n  "name": "app",\n  "version": "1.0.0",\n  "lockfileVersion": 3,\n' +
    '  "requires": true,\n  "packages": {\n    "": {\n      "name": "app",\n' +
    '      "version": "1.0.0"\n    }\n  }\n}\n';
  f.files.set('package.json', '{\n  "name": "app",\n  "version": "1.0.0"\n}\n');
  f.files.set('package-lock.json', lockfile);

  await prepWorkflow(f.repo, f.host, options);

  const released = f.commits[0].files;
  assert.equal(released.get('package.json'), '{\n  "name": "app",\n  "version": "1.1.0"\n}\n');
  assert.equal(released.get('package-lock.json'), lockfile.replaceAll('1.0.0', '1.1.0'));
});

test('prepWorkflow and a moving base branch', async (t) => {
  await t.test('reads and builds on one commit of the base branch', async () => {
    const f = fixture(['c1'], { c1: [commit('add export command')] });

    const result = await prepWorkflow(f.repo, f.host, options);

    assert.equal(result.bump?.to, '1.1.0');
    assert.deepEqual(f.branchUpdates, ['release-on-c1']);
    // Every file is read at that commit, never at "whatever main is now".
    assert.deepEqual([...new Set(f.reads)], ['c1']);
  });

  await t.test('prepares the release again when the branch moved before the write', async () => {
    // Snapshot c1, and by the time the commit is built main is at c2.
    const f = fixture(['c1', 'c2'], {
      c1: [commit('add export command')],
      c2: [commit('handle empty input'), commit('add export command')],
    });

    const result = await prepWorkflow(f.repo, f.host, options);

    // The stale attempt wrote neither the branch nor the PR.
    assert.deepEqual(f.branchUpdates, ['release-on-c2']);
    assert.equal(f.prBodies.length, 1);
    assert.equal(result.bump?.commits.length, 2);
    assert.equal(f.commits.at(-1)?.changelog.includes('handle empty input'), true);
    // The second attempt asked for the history up to the new tip.
    assert.deepEqual(f.asked, ['HEAD', 'c2']);
  });

  await t.test('gives up, without writing, when the branch keeps moving', async () => {
    const tips = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7'];
    const f = fixture(tips, Object.fromEntries(tips.map((tip) => [tip, [commit('change')]])));

    await assert.rejects(() => prepWorkflow(f.repo, f.host, options), (error: unknown) => {
      assert.ok(error instanceof PlsError);
      assert.equal(error.code, 'BASE_BRANCH_MOVING');
      return true;
    });
    assert.deepEqual(f.branchUpdates, []);
    assert.deepEqual(f.prBodies, []);
  });

  await t.test('a dry run writes nothing and does not need the second look', async () => {
    const f = fixture(['c1', 'c2'], { c1: [commit('add export command')] });

    const result = await prepWorkflow(f.repo, f.host, { ...options, dryRun: true });

    assert.equal(result.dryRun, true);
    assert.deepEqual(f.commits, []);
    assert.deepEqual(f.branchUpdates, []);
  });
});

test('prepWorkflow and commits pushed to the release branch', async (t) => {
  const pr: PullRequest = { number: 9, title: 't', body: '', branch: 'pls-release', url: 'u' };
  const generated: HostCommit = {
    rev: 'aaaaaaa1',
    message:
      'chore: release v1.1.0\n\n---pls-release---\nversion: 1.1.0\nfrom: 1.0.0\ntype: minor\n---pls-release---',
    parents: ['c0'],
  };

  await t.test('names the discarded commit in a comment on the PR', async () => {
    const f = fixture(['c1'], { c1: [commit('add export command')] }, pr, [
      generated,
      { rev: 'bbbbbbb2cccc', message: 'docs: reword changelog', parents: ['aaaaaaa1'] },
    ]);

    await prepWorkflow(f.repo, f.host, options);

    assert.deepEqual(f.branchUpdates, ['release-on-c1']);
    assert.equal(f.comments.length, 1);
    assert.equal(f.comments[0].includes('`bbbbbbb` docs: reword changelog'), true);
  });

  await t.test('says nothing when the branch holds only what pls generated', async () => {
    const f = fixture(['c1'], { c1: [commit('add export command')] }, pr, [generated]);

    await prepWorkflow(f.repo, f.host, options);

    assert.deepEqual(f.comments, []);
  });
});

test('prepWorkflow and a changelog too long for the description', async (t) => {
  const many = Array.from(
    { length: 600 },
    (_, i) => commit(`add generated capability ${i} ${'x'.repeat(150)}`),
  );

  await t.test('opens the PR, linking to the CHANGELOG.md of the release commit', async () => {
    const f = fixture(['c1'], { c1: many });

    await prepWorkflow(f.repo, f.host, options);

    const [body] = f.prBodies;
    assert.equal(body.length <= 65_536, true);
    assert.ok(
      body.includes(
        'all 600 are in [CHANGELOG.md in this pull request](https://host.test/blob/release-on-c1/CHANGELOG.md).',
      ),
      body,
    );
    // The commit holds every entry the description leaves out.
    assert.ok(
      f.commits[0].changelog.includes('add generated capability 599'),
      f.commits[0].changelog,
    );
  });

  await t.test('a dry run names the file without a link: there is no commit yet', async () => {
    const f = fixture(['c1'], { c1: many });

    const result = await prepWorkflow(f.repo, f.host, { ...options, dryRun: true });

    const body = result.pr!.body;
    assert.ok(body.includes('all 600 are in CHANGELOG.md in this pull request._'), body);
    assert.equal(body.includes('host.test'), false);
  });
});
