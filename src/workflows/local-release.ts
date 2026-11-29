/**
 * Local Release Workflow - pls (direct release, no PR)
 *
 * For developers who want to release directly without a PR.
 */

import type { LocalRepo } from '../domain/vcs.ts';
import type { VersionBump } from '../domain/types.ts';
import { calculateBump, calculateTransition } from '../domain/bump.ts';
import { filterReleasableCommits } from '../domain/commits.ts';
import { generateCommitList, generateReleaseNotes } from '../domain/changelog.ts';
import { buildReleaseFiles, parseVersionsManifest, requireVersionFile } from '../domain/files.ts';
import { readUpdatableManifests, workspaceManifestPaths } from '../domain/manifest.ts';
import { generateReleaseTagMessage } from '../domain/release-metadata.ts';
import { PlsError } from '../lib/error.ts';

export interface LocalReleaseResult {
  released: boolean;
  version: string | null;
  tag: string | null;
  bump: VersionBump | null;
  /** Manifests of workspace members that get the version (lockstep). Empty outside a workspace. */
  workspaceManifests: string[];
  dryRun: boolean;
}

export interface LocalReleaseOptions {
  dryRun: boolean;
  push: boolean;
}

/**
 * Execute local release workflow.
 */
/**
 * The tag of the new version must be free. Found out only when the tag is
 * created, a taken one leaves a release commit without a tag. Checked in a
 * dry run too: the run it previews would fail.
 */
async function requireFreeTag(repo: LocalRepo, from: string, to: string): Promise<void> {
  const tag = `v${to}`;
  if (!(await repo.tagExists(tag))) return;

  throw new PlsError(
    `Cannot release ${to}: the tag ${tag} already exists, ` +
      `while .pls/versions.json says the current version is ${from}.\n` +
      `If ${to} was released before, set "version" in .pls/versions.json to "${to}" and commit that. ` +
      `If the tag is a leftover, delete it with: git tag -d ${tag}`,
    'TAG_EXISTS',
  );
}

/**
 * Push the release commit and its tag. By now the release exists in the local
 * repository, so a failed push must say that and how to finish, not only what
 * git printed.
 */
async function pushRelease(repo: LocalRepo, tag: string): Promise<void> {
  try {
    await repo.push('HEAD');
    await repo.push(tag);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new PlsError(
      `Released ${tag} in this repository, but the push failed.\n${reason.trim()}\n` +
        `The release commit and the tag ${tag} are in place: do not run the release again. ` +
        `Fix the cause, then push them with: git push origin HEAD && git push origin ${tag}`,
      'PUSH_FAILED',
    );
  }
}

export async function localReleaseWorkflow(
  repo: LocalRepo,
  options: LocalReleaseOptions,
): Promise<LocalReleaseResult> {
  const { dryRun, push } = options;

  // 1. Read current state
  const versionsContent = await repo.readFile('.pls/versions.json');
  if (!versionsContent) {
    throw new PlsError(
      'No .pls/versions.json found. Run `pls init` first.',
      'NO_VERSIONS_MANIFEST',
    );
  }

  const versions = parseVersionsManifest(versionsContent);
  const currentVersion = versions['.']?.version;
  if (!currentVersion) {
    throw new PlsError(
      'No root version in .pls/versions.json',
      'NO_ROOT_VERSION',
    );
  }

  // 2. Find release point
  const tag = `v${currentVersion}`;
  const releaseRev = await repo.getTagRevision(tag);

  // 3. Get commits since release
  const allCommits = await repo.getCommitsSince(releaseRev);
  const commits = filterReleasableCommits(allCommits);

  if (commits.length === 0) {
    return {
      released: false,
      version: null,
      tag: null,
      bump: null,
      workspaceManifests: [],
      dryRun,
    };
  }

  // 4. Calculate version bump
  const bump = calculateBump(currentVersion, commits);
  if (!bump) {
    return {
      released: false,
      version: null,
      tag: null,
      bump: null,
      workspaceManifests: [],
      dryRun,
    };
  }

  await requireFreeTag(repo, bump.from, bump.to);

  // 5. Build release files
  const changelogEntry = generateReleaseNotes(bump); // For CHANGELOG.md (with version header)

  const manifests = await readUpdatableManifests(
    (p) => repo.readFile(p),
    (p) => repo.listDirectories(p),
  );
  const existingChangelog = await repo.readFile('CHANGELOG.md');

  // Get version file if configured
  const versionFilePath = versions['.']?.versionFile;
  const versionFile = requireVersionFile(
    versionFilePath,
    versionFilePath ? await repo.readFile(versionFilePath) : null,
  );

  const { files, commitMessage } = buildReleaseFiles({
    version: bump.to,
    from: bump.from,
    type: bump.type,
    manifests,
    versionsJson: versionsContent,
    versionFile,
    changelog: changelogEntry,
    existingChangelog,
  });

  if (dryRun) {
    return {
      released: false,
      version: bump.to,
      tag: `v${bump.to}`,
      bump,
      workspaceManifests: workspaceManifestPaths(manifests),
      dryRun: true,
    };
  }

  // 6. Write files
  for (const [path, content] of files) {
    await repo.writeFile(path, content);
  }

  // 7. Commit
  await repo.commit(commitMessage, [...files.keys()]);

  // 8. Create tag
  const newTag = `v${bump.to}`;
  // Plain text, one line per commit, as `pls release` writes it.
  const tagMessage = generateReleaseTagMessage(
    { version: bump.to, from: bump.from, type: bump.type },
    `## Changes\n${generateCommitList(bump.commits)}`,
  );
  await repo.createTag(newTag, tagMessage);

  // 9. Push if requested
  if (push) {
    await pushRelease(repo, newTag);
  }

  return {
    released: true,
    version: bump.to,
    tag: newTag,
    bump,
    workspaceManifests: workspaceManifestPaths(manifests),
    dryRun: false,
  };
}

/**
 * Execute transition workflow (pls transition).
 */
export async function transitionWorkflow(
  repo: LocalRepo,
  target: 'alpha' | 'beta' | 'rc' | 'stable',
  bumpType: 'major' | 'minor' | 'patch',
  options: LocalReleaseOptions,
): Promise<LocalReleaseResult> {
  const { dryRun, push } = options;

  // 1. Read current version
  const versionsContent = await repo.readFile('.pls/versions.json');
  if (!versionsContent) {
    throw new PlsError(
      'No .pls/versions.json found. Run `pls init` first.',
      'NO_VERSIONS_MANIFEST',
    );
  }

  const versions = parseVersionsManifest(versionsContent);
  const currentVersion = versions['.']?.version;
  if (!currentVersion) {
    throw new PlsError(
      'No root version in .pls/versions.json',
      'NO_ROOT_VERSION',
    );
  }

  // 2. Calculate transition
  const { from, to } = calculateTransition(currentVersion, target, bumpType);

  // VersionBump requires major/minor/patch type - use the requested bumpType
  const bump: VersionBump = {
    from,
    to,
    type: bumpType,
    commits: [],
  };

  await requireFreeTag(repo, from, to);

  // 3. Build release files
  const changelog = `Transition to ${target}: ${from} → ${to}`;

  const manifests = await readUpdatableManifests(
    (p) => repo.readFile(p),
    (p) => repo.listDirectories(p),
  );
  const existingChangelog = await repo.readFile('CHANGELOG.md');

  const versionFilePath = versions['.']?.versionFile;
  const versionFile = requireVersionFile(
    versionFilePath,
    versionFilePath ? await repo.readFile(versionFilePath) : null,
  );

  const { files, commitMessage } = buildReleaseFiles({
    version: to,
    from,
    type: 'transition',
    manifests,
    versionsJson: versionsContent,
    versionFile,
    changelog,
    existingChangelog,
  });

  if (dryRun) {
    return {
      released: false,
      version: to,
      tag: `v${to}`,
      bump,
      workspaceManifests: workspaceManifestPaths(manifests),
      dryRun: true,
    };
  }

  // 4. Write files
  for (const [path, content] of files) {
    await repo.writeFile(path, content);
  }

  // 5. Commit
  await repo.commit(commitMessage, [...files.keys()]);

  // 6. Create tag
  const newTag = `v${to}`;
  const tagMessage = generateReleaseTagMessage(
    { version: to, from, type: 'transition' },
    changelog,
  );
  await repo.createTag(newTag, tagMessage);

  // 7. Push if requested
  if (push) {
    await pushRelease(repo, newTag);
  }

  return {
    released: true,
    version: to,
    tag: newTag,
    bump,
    workspaceManifests: workspaceManifestPaths(manifests),
    dryRun: false,
  };
}
