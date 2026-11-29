/**
 * PR Release Workflow - pls release
 *
 * Creates tag and GitHub Release after PR merge.
 * Runs on every push to targetBranch for self-healing.
 *
 * For Strategy B (next branch): syncs base branch onto target after release.
 */

import type { BranchSyncable, CodeHost, LocalRepo } from '../domain/vcs.ts';
import { parseVersionsManifest } from '../domain/files.ts';
import type { PlsConfig } from '../domain/config.ts';
import { parseReleaseMetadata } from '../domain/release-metadata.ts';
import { generateReleaseTagMessage } from '../domain/release-metadata.ts';
import { changelogEntryNotes, generateCommitList } from '../domain/changelog.ts';
import { filterReleasableCommits } from '../domain/commits.ts';
import { PlsError } from '../lib/error.ts';
import * as semver from '../lib/semver.ts';

export interface ReleaseResult {
  released: boolean;
  /** The publish command ran and succeeded in this run (see ReleaseOptions.publish). */
  published: boolean;
  version: string | null;
  tag: string | null;
  url: string | null;
  alreadyExists: boolean;
  recovered: boolean;
  branchSynced: boolean;
  branchSyncError: string | null;
}

export interface ReleaseOptions {
  /** Configuration (for branch sync) */
  config?: PlsConfig;
  /**
   * Publishes the release (for example `npm publish`), between the tag and
   * the GitHub Release. A release whose GitHub Release is missing is not
   * complete, and the next run completes it: so a publish that failed runs
   * again on the next run, and so does one that succeeded when creating the
   * GitHub Release then failed. Only releases pls made are published, not
   * the version a project had when it adopted pls.
   */
  publish?: (release: { version: string; tag: string }) => Promise<void>;
}

const DEFAULT_RESULT: ReleaseResult = {
  released: false,
  published: false,
  version: null,
  tag: null,
  url: null,
  alreadyExists: false,
  recovered: false,
  branchSynced: false,
  branchSyncError: null,
};

/**
 * Execute pls release workflow.
 *
 * Self-healing: runs on every push, creates missing tags.
 */
export async function releaseWorkflow(
  repo: LocalRepo,
  host: CodeHost,
  options: ReleaseOptions = {},
): Promise<ReleaseResult> {
  // 1. The version to release is what the tree says: .pls/versions.json at HEAD.
  const headRev = await repo.getHeadRevision();
  const versionsContent = await repo.readFile('.pls/versions.json');
  if (!versionsContent) {
    return { ...DEFAULT_RESULT };
  }

  const versions = parseVersionsManifest(versionsContent);
  const version = versions['.']?.version;
  if (!version) {
    return { ...DEFAULT_RESULT };
  }

  // The commit that set this version is the release commit.
  const versionRev = await findVersionCommit(repo, version);

  // The release commit: where the version was set, or HEAD if history cannot tell.
  const releaseRev = versionRev ?? headRev;

  // 2. The ---pls-release--- block of the release commit says where the
  // release came from and what kind it is. It is read from the commit that set
  // the version, never from an arbitrary commit: commit messages are not
  // reviewed the way files are (a squash merge copies a contributor's text into
  // main), so a block counts only when the tree backs it.
  const claimed = parseReleaseMetadata(await repo.getCommitMessage(releaseRev));
  const metadata = claimed?.version === version ? claimed : null;

  // Release notes list the commits up to the release commit. When this runs on
  // a later commit (completing a release whose tag or GitHub Release is
  // missing), the commits made since then belong to the next release.
  const releaseScope = releaseRev === headRev ? undefined : releaseRev;

  let fromVersion: string;
  let bumpType: 'major' | 'minor' | 'patch' | 'transition';

  if (metadata) {
    fromVersion = metadata.from;
    bumpType = metadata.type;
  } else {
    // Try to determine from/type from tag history
    fromVersion = await findPreviousVersion(host, version);
    bumpType = 'patch'; // Default, actual type unknown
  }

  const tag = `v${version}`;
  // Only what pls released is published: its release commit carries the
  // block. The version a project had when it adopted pls was published
  // before, and publishing it again would fail on every run.
  const publish = options.publish && metadata ? () => options.publish!({ version, tag }) : null;

  // 3. Check if tag already exists
  const existingTag = await host.getTag(tag);

  // A tag is never moved, and a release is never attached to a tag that points
  // somewhere else. This is checked when pls made the release commit itself
  // (it carries the block): at adoption, a project may already have a tag for
  // its current version on an earlier commit, and that is left alone.
  if (existingTag && metadata && existingTag.rev !== releaseRev) {
    throw new PlsError(
      `Tag ${tag} already exists and points at ${existingTag.rev.slice(0, 7)}, ` +
        `but version ${version} was released by commit ${releaseRev.slice(0, 7)}.\n` +
        `pls does not move tags. If the tag is a mistake, delete it and run "pls release" again:\n` +
        `  git push origin :refs/tags/${tag}\n` +
        `If the tag is right, ${version} is already taken: pick another version for this release.`,
      'TAG_ON_OTHER_COMMIT',
      { tag, tagRev: existingTag.rev, releaseRev },
    );
  }
  if (existingTag?.isPlsRelease) {
    // Tag exists — but GitHub Release might be missing. Try to create/find it.
    const isPrerelease = semver.getStage(version) !== 'stable';

    const fromTag = `v${fromVersion}`;
    const fromTagInfo = await host.getTag(fromTag);
    const fromRev = fromTagInfo?.rev || null;
    const commits = await repo.getCommitsSince(fromRev, releaseScope);
    const relevantCommits = filterReleasableCommits(commits);
    const commitList = generateCommitList(relevantCommits);

    const { url: releaseUrl, published } = await ensureRelease(
      host,
      tag,
      `Release ${tag}`,
      await releaseNotes(repo, host, version, releaseRev, commitList),
      isPrerelease,
      publish,
    );

    // Branch sync (Strategy B)
    let branchSynced = false;
    let branchSyncError: string | null = null;

    if (options.config?.strategy === 'next' && isBranchSyncable(repo)) {
      const syncResult = await syncBaseBranch(repo, options.config);
      branchSynced = syncResult.success;
      branchSyncError = syncResult.error;
    }

    return {
      released: false,
      published,
      version,
      tag,
      url: releaseUrl,
      alreadyExists: true,
      recovered: false,
      branchSynced,
      branchSyncError,
    };
  }

  // 4. Generate tag message - get commits since previous release
  const fromTag = `v${fromVersion}`;
  const fromTagInfo = await host.getTag(fromTag);
  const fromRev = fromTagInfo?.rev || null;
  const commits = await repo.getCommitsSince(fromRev, releaseScope);
  const relevantCommits = filterReleasableCommits(commits);
  const commitList = generateCommitList(relevantCommits);

  const tagMessage = generateReleaseTagMessage(
    { version, from: fromVersion, type: bumpType },
    `## Changes\n${commitList}`,
  );
  const notes = await releaseNotes(repo, host, version, releaseRev, commitList);

  // 5. Create tag
  const recovered = existingTag !== null && !existingTag.isPlsRelease;

  try {
    await host.createTag(tag, releaseRev, tagMessage);
  } catch (error) {
    // Another run may have created the tag since it was looked up. Whether it
    // did is read from the tag itself, not from the wording of the error.
    const raced = await host.getTag(tag);
    // As above: a tag on another commit stops a release pls made, and is left
    // alone at adoption.
    if (raced && metadata && raced.rev !== releaseRev) {
      throw new PlsError(
        `Tag ${tag} was created at ${raced.rev.slice(0, 7)} while this run released ` +
          `${releaseRev.slice(0, 7)}.\n` +
          `pls does not move tags. If the tag is a mistake, delete it and run "pls release" again:\n` +
          `  git push origin :refs/tags/${tag}`,
        'TAG_ON_OTHER_COMMIT',
        { tag, tagRev: raced.rev, releaseRev },
      );
    }
    if (raced) {
      const isPrerelease = semver.getStage(version) !== 'stable';
      const { url: releaseUrl, published } = await ensureRelease(
        host,
        tag,
        `Release ${tag}`,
        notes,
        isPrerelease,
        publish,
      );

      return {
        ...DEFAULT_RESULT,
        published,
        version,
        tag,
        url: releaseUrl,
        alreadyExists: true,
      };
    }
    throw error;
  }

  // 6. Create GitHub Release
  const isPrerelease = semver.getStage(version) !== 'stable';
  const { url: releaseUrl, published } = await ensureRelease(
    host,
    tag,
    `Release ${tag}`,
    notes,
    isPrerelease,
    publish,
  );

  // 7. Sync branches for Strategy B (next → main)
  let branchSynced = false;
  let branchSyncError: string | null = null;

  if (options.config?.strategy === 'next' && isBranchSyncable(repo)) {
    const syncResult = await syncBaseBranch(repo, options.config);
    branchSynced = syncResult.success;
    branchSyncError = syncResult.error;
  }

  return {
    released: true,
    published,
    version,
    tag,
    url: releaseUrl,
    alreadyExists: false,
    recovered,
    branchSynced,
    branchSyncError,
  };
}

/**
 * The commit that set `version` in .pls/versions.json, or null if history
 * does not show one.
 *
 * Searches for the quoted value: `"1.1.0"` does not match `"1.1.0-beta.0"`,
 * so the step from a prerelease to its stable version is found too.
 */
async function findVersionCommit(repo: LocalRepo, version: string): Promise<string | null> {
  return await repo.findCommitByContent(`"${version}"`, '.pls/versions.json');
}

/**
 * The description of the release: the CHANGELOG.md entry of the version, as
 * the release PR showed it and as it was merged. When the file has no entry
 * for the version (it does not exist, or the release was not made by pls),
 * the list of commits, with a warning. An entry longer than the host accepts
 * is replaced by a link to the file in the release commit.
 */
async function releaseNotes(
  repo: LocalRepo,
  host: CodeHost,
  version: string,
  releaseRev: string,
  commitList: string,
): Promise<string> {
  const changelog = await repo.readFile('CHANGELOG.md');
  const notes = changelog === null ? null : changelogEntryNotes(changelog, version);
  if (notes === null) {
    console.warn(
      `⚠️  CHANGELOG.md has no "## ${version}" entry. ` +
        `The release notes list the commits since the previous release instead.`,
    );
    return `## Changes\n${commitList}`;
  }

  const format = host.releaseDescription;
  if (notes.length <= format.maxLength) return notes;
  return `The notes of this release are longer than a release description can be. ` +
    `They are in [CHANGELOG.md](${format.fileUrl('CHANGELOG.md', releaseRev)}).`;
}

/**
 * The GitHub Release of `tag`, created if it is missing. The GitHub Release
 * marks the release as complete, so `publish` runs before it is created: a
 * failed publish leaves the tag without its release, and the next run, which
 * completes such a tag, publishes again.
 */
async function ensureRelease(
  host: CodeHost,
  tag: string,
  name: string,
  body: string,
  prerelease: boolean,
  publish: (() => Promise<void>) | null,
): Promise<{ url: string; published: boolean }> {
  const existing = await host.getReleaseUrl(tag);
  if (existing) return { url: existing, published: false };

  let published = false;
  if (publish) {
    try {
      await publish();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new PlsError(
        `Tag ${tag} exists, but publishing it failed: ${reason}\n` +
          `The GitHub Release is created once publishing succeeds. Fix the cause, then run ` +
          `"pls release" again: it publishes ${tag} again and creates the release.`,
        'PUBLISH_FAILED',
        { tag, cause: error instanceof PlsError ? error.details : reason },
      );
    }
    published = true;
  }

  try {
    return { url: await host.createRelease(tag, name, body, prerelease), published };
  } catch (error) {
    // It may exist after all: another run created it, or the response to our
    // own request was lost on the way back.
    const url = await host.getReleaseUrl(tag).catch(() => null);
    if (url) return { url, published };

    const reason = error instanceof Error ? error.message : String(error);
    const republish = published
      ? `\n${tag} was published. The next run publishes it again before it creates the ` +
        `release, so the publish command has to accept a version that is already published.`
      : '';
    throw new PlsError(
      `Tag ${tag} exists, but its GitHub Release could not be created.\n${reason}\n\n` +
        `Check that the token can create releases (permission "contents: write"), ` +
        `then run "pls release" again: it creates the missing release for an existing tag.` +
        republish,
      'RELEASE_CREATE_FAILED',
      { tag, published, cause: error instanceof PlsError ? error.details : reason },
    );
  }
}

/**
 * Sync base branch (next) onto target branch (main) after release.
 *
 * Strategy B pattern:
 * - Commits land on `next`
 * - Releases merge to `main`
 * - After release, rebase `next` on `main`
 *
 * Retries with exponential backoff to handle concurrent pushes.
 */
async function syncBaseBranch(
  repo: BranchSyncable,
  config: PlsConfig,
  maxRetries = 3,
): Promise<{ success: boolean; error: string | null }> {
  const { baseBranch, targetBranch } = config;

  // Only sync if base and target are different
  if (baseBranch === targetBranch) {
    return { success: true, error: null };
  }

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      // Fetch latest
      await repo.fetch('origin');

      // Checkout base branch from remote
      await repo.checkoutBranch(baseBranch, `origin/${baseBranch}`);

      // Rebase onto target
      const rebaseSuccess = await repo.rebase(`origin/${targetBranch}`);
      if (!rebaseSuccess) {
        return {
          success: false,
          error: `Rebase of ${baseBranch} onto ${targetBranch} failed (conflicts)`,
        };
      }

      // Push with force-with-lease (safe force push)
      const pushSuccess = await repo.pushForceWithLease('origin', baseBranch);
      if (pushSuccess) {
        return { success: true, error: null };
      }

      // Push failed - branch changed during sync, retry
      console.warn(`Retry ${attempt}/${maxRetries}: ${baseBranch} changed during sync`);

      // Exponential backoff before retry
      if (attempt < maxRetries) {
        await sleep(Math.pow(2, attempt) * 1000); // 2s, 4s, 8s
      }
    } catch (error) {
      // Unexpected error
      return {
        success: false,
        error: `Failed to sync ${baseBranch}: ${error}`,
      };
    }
  }

  // All retries exhausted
  return {
    success: false,
    error: `Could not sync ${baseBranch} after ${maxRetries} attempts. Manual sync may be needed.`,
  };
}

/**
 * Find previous version for changelog context.
 */
async function findPreviousVersion(
  host: CodeHost,
  currentVersion: string,
): Promise<string> {
  // Try to find previous tag
  const parsed = semver.parse(currentVersion);
  if (!parsed) return '0.0.0';

  // Check for previous patch
  if (parsed.patch > 0) {
    const prevTag = `v${parsed.major}.${parsed.minor}.${parsed.patch - 1}`;
    const exists = await host.getTag(prevTag);
    if (exists) return `${parsed.major}.${parsed.minor}.${parsed.patch - 1}`;
  }

  // Check for previous minor
  if (parsed.minor > 0) {
    const prevTag = `v${parsed.major}.${parsed.minor - 1}.0`;
    const exists = await host.getTag(prevTag);
    if (exists) return `${parsed.major}.${parsed.minor - 1}.0`;
  }

  return '0.0.0';
}

/**
 * Check if a LocalRepo also supports branch sync operations.
 */
function isBranchSyncable(repo: LocalRepo): repo is LocalRepo & BranchSyncable {
  return 'fetch' in repo && 'checkoutBranch' in repo && 'rebase' in repo &&
    'pushForceWithLease' in repo;
}

/**
 * Sleep for specified milliseconds.
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
