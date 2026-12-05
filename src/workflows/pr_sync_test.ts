/**
 * Tests for PR sync workflow utilities.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateReleaseNotes } from '../domain/changelog.ts';
import { buildReleaseFiles } from '../domain/files.ts';
import { generatePRBody } from '../domain/pr-body.ts';
import type { Commit, FileChanges, PullRequest, VersionBump } from '../domain/types.ts';
import type { CodeHost, DescriptionFormat, HostCommit } from '../domain/vcs.ts';
import { PlsError } from '../lib/error.ts';
import { determineBumpType, syncWorkflow } from './pr-sync.ts';

test('determineBumpType', async (t) => {
  await t.test('detects major bump', () => {
    assert.equal(determineBumpType('1.2.3', '2.0.0'), 'major');
    assert.equal(determineBumpType('0.9.0', '1.0.0'), 'major');
  });

  await t.test('detects minor bump', () => {
    assert.equal(determineBumpType('1.2.3', '1.3.0'), 'minor');
    assert.equal(determineBumpType('1.0.0', '1.1.0'), 'minor');
  });

  await t.test('detects patch bump', () => {
    assert.equal(determineBumpType('1.2.3', '1.2.4'), 'patch');
    assert.equal(determineBumpType('1.0.0', '1.0.1'), 'patch');
  });

  await t.test('detects transition to prerelease', () => {
    assert.equal(determineBumpType('1.2.3', '1.3.0-alpha.0'), 'transition');
    assert.equal(determineBumpType('1.2.3', '2.0.0-beta.0'), 'transition');
  });

  await t.test('detects transition from prerelease to stable', () => {
    // BUG: This currently returns 'patch' instead of 'transition'
    assert.equal(determineBumpType('1.3.0-alpha.0', '1.3.0'), 'transition');
    assert.equal(determineBumpType('1.3.0-rc.2', '1.3.0'), 'transition');
    assert.equal(determineBumpType('2.0.0-beta.5', '2.0.0'), 'transition');
  });

  await t.test('handles prerelease to prerelease', () => {
    assert.equal(determineBumpType('1.3.0-alpha.0', '1.3.0-beta.0'), 'transition');
    assert.equal(determineBumpType('1.3.0-beta.0', '1.3.0-rc.0'), 'transition');
  });
});

/**
 * A repository at 1.0.0 with a release PR for 1.1.0, as `pls prep` leaves it.
 * Files are kept per branch; commit() and pointBranch() move the release branch.
 */
/** Pull request descriptions as on GitHub, with a test host for file links. */
const descriptionFormat: DescriptionFormat = {
  commitReference: (rev) => rev,
  maxLength: 65_536,
  fileUrl: (path, rev) => `https://host.test/blob/${rev}/${path}`,
};

function releasePRFixture(): {
  host: CodeHost;
  pr: PullRequest;
  branchFile: (path: string) => string | undefined;
  commits: Array<{ files: FileChanges; message: string }>;
  /** Commits the release branch has that the base branch does not. */
  ahead: HostCommit[];
  comments: string[];
} {
  const commit: Commit = {
    rev: 'abc123',
    type: 'feat',
    scope: null,
    description: 'add export command',
    breaking: false,
    breakingNotes: [],
    body: null,
    merge: false,
  };
  const bump: VersionBump = { from: '1.0.0', to: '1.1.0', type: 'minor', commits: [commit] };

  const main = new Map<string, string>([
    ['.pls/versions.json', '{\n  ".": {\n    "version": "1.0.0"\n  }\n}\n'],
    ['deno.json', '{\n  "name": "@test/app",\n  "version": "1.0.0"\n}\n'],
    ['CHANGELOG.md', '# Changelog\n\n## 1.0.0\n\n- Initial release\n'],
  ]);
  const prepared = buildReleaseFiles({
    version: '1.1.0',
    from: '1.0.0',
    type: 'minor',
    manifests: [{ path: 'deno.json', content: main.get('deno.json')! }],
    versionsJson: main.get('.pls/versions.json')!,
    versionFile: null,
    changelog: generateReleaseNotes(bump),
    existingChangelog: main.get('CHANGELOG.md')!,
  });
  let branch = new Map([...main, ...prepared.files]);

  const pr: PullRequest = {
    number: 7,
    title: 'chore: release v1.1.0',
    body: generatePRBody(bump, descriptionFormat),
    branch: 'pls-release',
    url: 'https://github.com/test/repo/pull/7',
  };

  const commits: Array<{ files: FileChanges; message: string }> = [];
  const pending = new Map<string, Map<string, string>>();
  const ahead: HostCommit[] = [
    { rev: 'aaaaaaa1', message: prepared.commitMessage, parents: ['main-rev'] },
  ];
  const comments: string[] = [];

  const host = {
    prDescription: descriptionFormat,
    releaseDescription: { ...descriptionFormat, maxLength: 125_000 },
    readFile: (path: string, ref?: string) =>
      Promise.resolve((ref === 'pls-release' ? branch : main).get(path) ?? null),
    getPR: () => Promise.resolve(pr),
    getBranchRevision: () => Promise.resolve('main-rev'),
    commit: (files: FileChanges, message: string) => {
      commits.push({ files, message });
      const rev = `rev-${commits.length}`;
      pending.set(rev, new Map([...main, ...files]));
      return Promise.resolve(rev);
    },
    pointBranch: (_branch: string, rev: string) => {
      branch = pending.get(rev)!;
      return Promise.resolve();
    },
    updatePR: (_number: number, options: { title?: string; body?: string }) => {
      if (options.title) pr.title = options.title;
      if (options.body) pr.body = options.body;
      return Promise.resolve();
    },
    getCommitsAhead: () => Promise.resolve(ahead),
    commentOnPR: (_number: number, body: string) => {
      comments.push(body);
      return Promise.resolve();
    },
  } as unknown as CodeHost;

  return { host, pr, branchFile: (path) => branch.get(path), commits, ahead, comments };
}

test('syncWorkflow', async (t) => {
  await t.test('a reworded PR title changes nothing', async () => {
    const { host, pr, commits, branchFile } = releasePRFixture();
    pr.title = 'Release: export command';

    const result = await syncWorkflow(host, { prNumber: 7, baseBranch: 'main' });

    assert.equal(result.synced, false);
    assert.equal(commits.length, 0);
    assert.equal(pr.title, 'Release: export command');
    const changelog = branchFile('CHANGELOG.md')!;
    assert.ok(changelog.includes('- add export command'), changelog);
  });

  await t.test('choosing a version keeps the changelog entry under the new heading', async () => {
    const { host, pr, commits, branchFile } = releasePRFixture();
    pr.body = pr.body.replace('- [ ] 1.1.0-beta.0 ', '- [x] 1.1.0-beta.0 ');

    const result = await syncWorkflow(host, { prNumber: 7, baseBranch: 'main' });

    assert.deepEqual(result, {
      synced: true,
      oldVersion: '1.1.0',
      newVersion: '1.1.0-beta.0',
      bump: { from: '1.0.0', to: '1.1.0-beta.0', type: 'transition' },
    });
    assert.equal(commits.length, 1);
    assert.equal(
      branchFile('CHANGELOG.md'),
      '# Changelog\n\n## 1.1.0-beta.0\n\n### Features\n\n- add export command\n\n' +
        '## 1.0.0\n\n- Initial release\n',
    );
    const versions = branchFile('.pls/versions.json')!;
    assert.ok(versions.includes('"version": "1.1.0-beta.0"'), versions);
    const denoJson = branchFile('deno.json')!;
    assert.ok(denoJson.includes('"version": "1.1.0-beta.0"'), denoJson);
    assert.ok(
      commits[0].message.includes(
        '---pls-release---\nversion: 1.1.0-beta.0\nfrom: 1.0.0\ntype: transition\n',
      ),
      commits[0].message,
    );
    assert.equal(pr.title, 'chore: release v1.1.0-beta.0');
    assert.ok(pr.body.includes(':current:chosen -->'), pr.body);
  });

  await t.test('a second sync with nothing new to apply changes nothing', async () => {
    const { host, pr, commits } = releasePRFixture();
    pr.body = pr.body.replace('- [ ] 2.0.0 ', '- [x] 2.0.0 ');
    await syncWorkflow(host, { prNumber: 7, baseBranch: 'main' });

    const again = await syncWorkflow(host, { prNumber: 7, baseBranch: 'main' });

    assert.equal(again.synced, false);
    assert.equal(commits.length, 1);
  });

  await t.test('says on the PR which commits it discarded from the release branch', async () => {
    const { host, pr, ahead, comments } = releasePRFixture();
    ahead.push(
      {
        rev: 'bbbbbbb2cccc',
        message: 'docs: reword changelog\n\nLonger text.',
        parents: ['aaaaaaa1'],
      },
      {
        rev: 'ccccccc3dddd',
        message: "Merge branch 'main' into pls-release",
        parents: ['bbbbbbb2cccc', 'main-rev'],
      },
    );
    pr.body = pr.body.replace('- [ ] 2.0.0 ', '- [x] 2.0.0 ');

    await syncWorkflow(host, { prNumber: 7, baseBranch: 'main' });

    assert.equal(comments.length, 1);
    assert.ok(comments[0].includes('discarded a commit'), comments[0]);
    assert.ok(comments[0].includes('`bbbbbbb` docs: reword changelog'), comments[0]);
    // Neither the generated commit nor a merge of the base branch is reported.
    assert.equal(comments[0].includes('aaaaaaa'), false);
    assert.equal(comments[0].includes('Merge branch'), false);
    assert.ok(comments[0].includes('land it on `main`'), comments[0]);
  });

  await t.test('posts no comment when the branch holds only the generated commit', async () => {
    const { host, pr, comments } = releasePRFixture();
    pr.body = pr.body.replace('- [ ] 2.0.0 ', '- [x] 2.0.0 ');

    await syncWorkflow(host, { prNumber: 7, baseBranch: 'main' });

    assert.deepEqual(comments, []);
  });

  await t.test('a comment that cannot be posted does not fail the sync', async () => {
    const { host, pr, ahead } = releasePRFixture();
    ahead.push({ rev: 'bbbbbbb2cccc', message: 'docs: reword changelog', parents: ['aaaaaaa1'] });
    host.commentOnPR = () => Promise.reject(new PlsError('403 Forbidden', 'GITHUB_API_ERROR'));
    pr.body = pr.body.replace('- [ ] 2.0.0 ', '- [x] 2.0.0 ');

    const result = await syncWorkflow(host, { prNumber: 7, baseBranch: 'main' });

    assert.equal(result.synced, true);
  });

  await t.test('refuses a version that is not one release step away', async () => {
    const { host, pr, commits, branchFile } = releasePRFixture();
    pr.body = pr.body.replace(
      '<!-- pls:options:end -->',
      '- [x] 9.9.9-evil.1 (custom) <!-- pls:v:9.9.9-evil.1:major -->\n<!-- pls:options:end -->',
    );

    await assert.rejects(
      () => syncWorkflow(host, { prNumber: 7, baseBranch: 'main' }),
      (error: unknown) => {
        assert.ok(error instanceof PlsError);
        assert.equal(error.code, 'VERSION_NOT_ALLOWED');
        assert.ok(error.message.includes('9.9.9-evil.1'), error.message);
        assert.ok(error.message.includes('2.0.0'), error.message);
        return true;
      },
    );
    assert.equal(commits.length, 0);
    const versions = branchFile('.pls/versions.json')!;
    assert.ok(versions.includes('"version": "1.1.0"'), versions);
  });

  await t.test('says how to recover when the branch has no changelog entry to keep', async () => {
    const { host, pr, commits } = releasePRFixture();
    pr.body = pr.body.replace('- [ ] 2.0.0 ', '- [x] 2.0.0 ');
    const read = host.readFile.bind(host);
    host.readFile = (path, ref) =>
      path === 'CHANGELOG.md' && ref === 'pls-release'
        ? Promise.resolve('# Changelog\n\nVersion changed from 1.0.0 to 1.1.0\n')
        : read(path, ref);

    await assert.rejects(
      () => syncWorkflow(host, { prNumber: 7, baseBranch: 'main' }),
      (error: unknown) => {
        assert.ok(error instanceof PlsError);
        assert.equal(error.code, 'CHANGELOG_ENTRY_NOT_FOUND');
        assert.ok(error.message.includes('pls prep'), error.message);
        return true;
      },
    );
    assert.equal(commits.length, 0);
  });
});
