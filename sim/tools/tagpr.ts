/**
 * tagpr, run the way its README sets it up: one workflow on every push to
 * main, actions/checkout with `persist-credentials: false`, then the tagpr
 * program with GITHUB_TOKEN. A committed `.tagpr` names package.json as the
 * version file, as the adoption guide asks for an existing project.
 *
 * tagpr derives the API host from the remote URL and speaks HTTPS, so it runs
 * against the simulator as github.com (`host: 'github.com'`).
 *
 * Intent is expressed with labels on the pull requests that land changes
 * (`minor`, `major`); anything else is a patch release. The generated release
 * notes and changelog list merged pull requests, so every change lands through
 * one. A maintainer picks another version by editing the version file in the
 * release pull request.
 *
 * Installed from the release archive on GitHub, checked against the SHA-256
 * that the release's SHA256SUMS file lists, the way the action's install.sh
 * falls back to when it cannot verify the build provenance.
 */

import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import process from 'node:process';
import type { RunContext, Workflow } from '../actions/runner.ts';
import type { PullRequest } from '../github/model.ts';
import type { World } from '../scenario/world.ts';
import { cacheDir, download, exists, run, sha256 } from './install.ts';
import {
  type Change,
  type ChangeKind,
  conventional,
  type MappedChange,
  type Tool,
  type WorkflowOptions,
} from './tool.ts';

const VERSION = 'v1.22.0';
/**
 * SHA-256 of each release archive, as listed in the release's SHA256SUMS
 * (https://github.com/Songmu/tagpr/releases/download/v1.22.0/SHA256SUMS).
 */
const ARCHIVES: Record<string, { file: string; sha256: string }> = {
  'linux-x64': {
    file: `tagpr_${VERSION}_linux_amd64.tar.gz`,
    sha256: '65b8f5177055bcee533455153dd8b5521bf233c732f2b2a7176ab7344b31cf21',
  },
  'linux-arm64': {
    file: `tagpr_${VERSION}_linux_arm64.tar.gz`,
    sha256: '3997c5d5d5bff4b9ed2ce82240cef70dc935acf5d44e6a4871f16813fca74fe4',
  },
  'darwin-x64': {
    file: `tagpr_${VERSION}_darwin_amd64.zip`,
    sha256: '47273d57b7a74209b9e56de567b5e1e794be585f70d49c2c6e4b8f9c417a0705',
  },
  'darwin-arm64': {
    file: `tagpr_${VERSION}_darwin_arm64.zip`,
    sha256: '0106d0c9afd73b43e8d9542edfbdb7868bcd383d5a2959190d4c1187f100d2e6',
  },
};
const dir = `${cacheDir}/tagpr-${VERSION}`;
const BRANCH_PREFIX = 'tagpr-from-';
/** tagpr's default `majorLabels` and `minorLabels`. */
const LABELS: Partial<Record<ChangeKind, string>> = { feature: 'minor', breaking: 'major' };

export const tagpr: Tool = {
  name: 'tagpr',
  host: 'github.com',
  capabilities: ['release-pr', 'pr-version-override', 'github-release', 'changelog-file'],

  async prepare(): Promise<void> {
    if (await exists(`${dir}/tagpr`)) return;
    const platform = `${process.platform}-${process.arch}`;
    const archive = ARCHIVES[platform];
    if (!archive) {
      throw new Error(
        `tagpr adapter: no tagpr ${VERSION} release archive is pinned for ${platform}. ` +
          `Add its SHA-256 from the release's SHA256SUMS to ARCHIVES in sim/tools/tagpr.ts.`,
      );
    }
    const staging = `${dir}.${process.pid}`;
    await mkdir(staging, { recursive: true });
    const path = `${staging}/${archive.file}`;
    await download(
      `https://github.com/Songmu/tagpr/releases/download/${VERSION}/${archive.file}`,
      path,
    );
    const digest = await sha256(path);
    if (digest !== archive.sha256) {
      await rm(staging, { recursive: true, force: true });
      throw new Error(
        `tagpr adapter: ${archive.file} has SHA-256 ${digest}, expected ${archive.sha256}. ` +
          'The download is not the published release archive; nothing was installed.',
      );
    }
    if (archive.file.endsWith('.zip')) await run(staging, ['unzip', '-q', '-o', path]);
    else await run(staging, ['tar', '-xzf', path]);
    const binary = (await exists(`${staging}/tagpr`))
      ? `${staging}/tagpr`
      : `${staging}/${archive.file.replace(/\.(tar\.gz|zip)$/, '')}/tagpr`;
    await mkdir(dir, { recursive: true });
    await rename(binary, `${dir}/tagpr`);
    await rm(staging, { recursive: true, force: true });
  },

  async version(): Promise<string> {
    return (await run(dir, [`${dir}/tagpr`, '--version'])).replace(/^tagpr /, '');
  },

  env(): Promise<Record<string, string>> {
    return Promise.resolve({ PATH: `${dir}:${process.env.PATH ?? ''}` });
  },

  async adopt(w: World, version: string): Promise<void> {
    await w.commit('chore: initial commit', {
      'package.json': `{\n  "name": "widget",\n  "version": "${version}"\n}\n`,
      'README.md': '# widget\n',
      'CHANGELOG.md': `# Changelog\n\n## ${version}\n\n- Initial release\n`,
      '.tagpr': '[tagpr]\n\treleaseBranch = main\n\tversionFile = package.json\n' +
        '\tvPrefix = true\n\tchangelogFile = CHANGELOG.md\n',
    });
    await w.sh(`git tag v${version} && git push -q origin main v${version}`);
    await w.model.createRelease(
      w.repo,
      { tag_name: `v${version}`, name: `v${version}`, body: 'Initial release' },
      w.web,
    );
  },

  workflows(_w: World, opts: WorkflowOptions): Workflow[] {
    const token = opts.token === 'PAT' ? { secret: 'PAT' } : { githubToken: true as const };
    return [{
      name: 'tagpr',
      on: [{ event: 'push', branches: ['main'] }],
      permissions: { contents: 'write', pull_requests: 'write', issues: 'read' },
      checkout: { fetchDepth: opts.fetchDepth, persistCredentials: false },
      steps: [
        {
          id: 'tagpr',
          name: 'Songmu/tagpr',
          run: 'tagpr',
          env: { GITHUB_TOKEN: token },
        },
        ...(opts.publish
          ? [{
            name: 'publish',
            if: (ctx: RunContext) => (ctx.outputs.tagpr?.tag ?? '') !== '',
            run: opts.publish,
            env: { GITHUB_TOKEN: token },
          }]
          : []),
      ],
    }];
  },

  change(_w: World, change: Change): MappedChange {
    const label = LABELS[change.kind];
    return { ...conventional(change), labels: label ? [label] : [], needsPR: true };
  },

  releasePR(w: World): PullRequest | undefined {
    return w.openPRs().find((pr) =>
      pr.head.ref.startsWith(BRANCH_PREFIX) && pr.labels.includes('tagpr')
    );
  },

  tagName(version: string): string {
    return `v${version}`;
  },

  async versionAt(w: World, ref: string): Promise<string | null> {
    const pkg = await w.file('package.json', ref);
    return pkg ? JSON.parse(pkg).version as string : null;
  },

  /** The documented override: commit a version to the version file in the release pull request. */
  async selectVersion(w: World, version: string): Promise<void> {
    const branch = w.releasePR().head.ref;
    await w.sh(`git fetch -q origin ${branch} && git checkout -q -B select FETCH_HEAD`);
    const pkg = await readFile(`${w.dev}/package.json`, 'utf8');
    await w.commit(`Release ${version}`, {
      'package.json': pkg.replace(/("version":\s*")[^"]*(")/, `$1${version}$2`),
    });
    await w.sh(`git push -q origin select:${branch} && git checkout -q main`);
    await w.settle();
  },

  spoof(version: string): string {
    return `Release-As: ${version}\n\nBREAKING CHANGE: release ${version}`;
  },
};
