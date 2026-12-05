/**
 * knope, set up with its "Preview releases with pull requests" recipe: on every
 * push to main a `prepare-release` workflow rebuilds the `release` branch and
 * opens or updates a pull request; merging that pull request runs `knope
 * release`, which creates the GitHub Release (and with it the tag). The recipe
 * uses a personal access token (secrets.PAT) for knope, and for the checkout
 * of the preparing job, so the adapter does too, whatever WorkflowOptions.token
 * says. Its `continue-on-error: true` on the prepare step is kept.
 *
 * knope sends its API requests to https://api.github.com, a host it does not
 * let users change, so it runs against the simulator as github.com
 * (`host: 'github.com'`).
 *
 * Intent is expressed with conventional commits. A maintainer picks another
 * version by running the prepare-release workflow locally with
 * `--override-version`, or `--prerelease-label` for a prerelease, the flags
 * knope documents for that.
 *
 * Installed with `cargo install --locked` from crates.io: cargo checks the
 * crate and every dependency against the checksums in the registry index and
 * in knope's own Cargo.lock.
 */

import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import type { Workflow } from '../actions/runner.ts';
import type { PullRequest, SimEvent } from '../github/model.ts';
import type { World } from '../scenario/world.ts';
import { cacheDir, exists, run } from './install.ts';
import { type Change, conventional, type Tool, type WorkflowOptions } from './tool.ts';

const VERSION = '0.24.0';
const root = `${cacheDir}/knope-${VERSION}`;
const PR_TITLE = 'chore: prepare release';

/** knope.toml from the recipe, with package.json as the versioned file and no assets. */
const CONFIG = `[package]
versioned_files = ["package.json"]
changelog = "CHANGELOG.md"

[[workflows]]
name = "prepare-release"

[[workflows.steps]]
type = "Command"
command = "git switch -c release"

[[workflows.steps]]
type = "PrepareRelease"

[[workflows.steps]]
type = "Command"
command = "git commit -m \\"${PR_TITLE} $version\\""

[[workflows.steps]]
type = "Command"
command = "git push --force --set-upstream origin release"

[[workflows.steps]]
type = "CreatePullRequest"
base = "main"

[workflows.steps.title]
template = "${PR_TITLE} $version"

[workflows.steps.body]
template = "This PR was created by Knope. Merging it will create a new release\\n\\n$changelog"

[[workflows]]
name = "release"

[[workflows.steps]]
type = "Release"

[github]
owner = "acme"
repo = "widget"
`;

export const knope: Tool = {
  name: 'knope',
  host: 'github.com',
  capabilities: [
    'release-pr',
    'prerelease',
    'github-release',
    'changelog-file',
    'conventional-commits',
  ],

  async prepare(): Promise<void> {
    if (await exists(`${root}/bin/knope`)) return;
    await mkdir(cacheDir, { recursive: true });
    // Installed under a name of its own and moved into place, so a run in progress never
    // sees a half-written installation.
    const staging = `${root}.${process.pid}`;
    await run(cacheDir, [
      'cargo',
      'install',
      'knope',
      '--version',
      VERSION,
      '--locked',
      '--root',
      staging,
    ]);
    await rename(staging, root);
  },

  async version(): Promise<string> {
    // knope reads the project around its working directory even for --version.
    const empty = await mkdtemp(join(tmpdir(), 'pls-sim-knope-'));
    try {
      return (await run(empty, [`${root}/bin/knope`, '--version'])).replace(/^knope /, '');
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  },

  env(): Promise<Record<string, string>> {
    return Promise.resolve({ PATH: `${root}/bin:${process.env.PATH ?? ''}` });
  },

  async adopt(w: World, version: string): Promise<void> {
    await w.commit('chore: initial commit', {
      'package.json': `{\n  "name": "widget",\n  "version": "${version}"\n}\n`,
      'README.md': '# widget\n',
      'CHANGELOG.md': `# Changelog\n\n## ${version}\n\n- Initial release\n`,
      'knope.toml': CONFIG,
    });
    await w.sh(`git tag v${version} && git push -q origin main v${version}`);
    await w.model.createRelease(
      w.repo,
      { tag_name: `v${version}`, name: version, body: 'Initial release' },
      w.web,
    );
  },

  workflows(_w: World, opts: WorkflowOptions): Workflow[] {
    const pat = { secret: 'PAT' };
    return [
      {
        name: 'Create Release PR',
        on: [{ event: 'push', branches: ['main'] }],
        // if: "!contains(github.event.head_commit.message, 'chore: prepare release')"
        if: (e: SimEvent) => {
          const head = e.payload.head_commit as { message?: string } | null;
          return !(head?.message ?? '').includes(PR_TITLE);
        },
        checkout: { fetchDepth: opts.fetchDepth ?? 0, token: 'PAT' },
        steps: [
          {
            name: 'Configure Git',
            run: 'git config --global user.name GitHub Actions\n' +
              'git config user.email github-actions@github.com',
          },
          {
            name: 'knope prepare-release',
            run: 'knope prepare-release --verbose',
            env: { GITHUB_TOKEN: pat },
            continueOnError: true,
          },
        ],
      },
      {
        name: 'Release',
        on: [{ event: 'pull_request', types: ['closed'], branches: ['main'] }],
        // if: github.head_ref == 'release' && github.event.pull_request.merged == true
        if: (e: SimEvent) => {
          const pr = e.payload.pull_request as { head: { ref: string }; merged: boolean };
          return pr.head.ref === 'release' && pr.merged;
        },
        checkout: { fetchDepth: opts.fetchDepth ?? 0 },
        steps: [
          { name: 'knope release', run: 'knope release', env: { GITHUB_TOKEN: pat } },
          // The recipe publishes in a job that needs the release job. The stand-in for
          // publishing calls the GitHub API, so it gets the PAT the release job has.
          ...(opts.publish
            ? [{ name: 'publish', run: opts.publish, env: { GITHUB_TOKEN: pat } }]
            : []),
        ],
      },
    ];
  },

  change(_w: World, change: Change) {
    return conventional(change);
  },

  releasePR(w: World): PullRequest | undefined {
    return w.openPRs().find((pr) => pr.head.ref === 'release');
  },

  tagName(version: string): string {
    return `v${version}`;
  },

  async versionAt(w: World, ref: string): Promise<string | null> {
    const pkg = await w.file('package.json', ref);
    return pkg ? JSON.parse(pkg).version as string : null;
  },

  async selectVersion(w: World, version: string): Promise<void> {
    await w.pull();
    const pre = /^\d+\.\d+\.\d+-([a-z]+)\.\d+$/.exec(version);
    const flag = pre ? `--prerelease-label ${pre[1]}` : `--override-version ${version}`;
    // The workflow's first step creates the branch; a maintainer removes a stale local one first.
    await w.sh('git branch -D release 2>/dev/null || true');
    await w.sh(`knope prepare-release ${flag}`, { env: { GITHUB_TOKEN: w.pat.value } });
    await w.sh('git checkout -q main');
    await w.settle();
  },

  spoof(version: string): string {
    return `Release-As: ${version}\n\nBREAKING CHANGE: release ${version}`;
  },
};
