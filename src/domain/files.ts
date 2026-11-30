/**
 * Release files - build file contents for a release.
 *
 * Pure functions, no I/O.
 */

import type { FileChanges, ReleaseMetadata, VersionsManifest } from './types.ts';
import type { UpdatableManifest } from './manifest.ts';
import { updateManifestVersion } from './manifest.ts';
import { generateReleaseCommitMessage } from './release-metadata.ts';
import { PlsError } from '../lib/error.ts';

const VERSION_MARKER = /@pls-version(?![ \t]+\w)/;
const SEMVER = /\d+\.\d+\.\d+(-[\w.]+)?/;
const ENTRY_HEADING = /^#{1,6}\s+\[?v?\d+\.\d+\.\d+/;

export interface BuildFilesInput {
  /** New version */
  version: string;
  /** Previous version */
  from: string;
  /** Bump type */
  type: 'major' | 'minor' | 'patch' | 'transition';
  /** Project manifests and npm lockfiles to update (deno.json, package.json, package-lock.json) */
  manifests: UpdatableManifest[];
  /** Current versions.json content (if exists) */
  versionsJson: string | null;
  /** Current version file content (if exists) */
  versionFile: { path: string; content: string } | null;
  /** Changelog content to prepend */
  changelog: string;
  /** Existing CHANGELOG.md content (if exists) */
  existingChangelog: string | null;
}

export interface BuildFilesOutput {
  files: FileChanges;
  commitMessage: string;
}

/**
 * Build all files needed for a release.
 */
export function buildReleaseFiles(input: BuildFilesInput): BuildFilesOutput {
  const files: FileChanges = new Map();

  // 1. Update project manifests and npm lockfiles (deno.json, package.json, package-lock.json)
  for (const manifest of input.manifests) {
    const updated = updateManifestVersion(manifest, input.version);
    files.set(manifest.path, updated);
  }

  // 2. Update .pls/versions.json
  const versionsJson = updateVersionsManifest(
    input.versionsJson,
    input.version,
  );
  files.set('.pls/versions.json', versionsJson);

  // 3. Update version file (if configured). A file pls cannot update would
  // ship the old version constant in the new release, so it stops the release.
  if (input.versionFile) {
    const updated = updateVersionFile(input.versionFile.content, input.version);
    if (updated === null) {
      throw new PlsError(
        `Version file "${input.versionFile.path}" has no version pls can update, ` +
          `so the release would ship it at ${input.from}.\n` +
          `Put a comment containing @pls-version on the line directly above the version:\n` +
          `  // @pls-version           (TypeScript/Go/Java)\n` +
          `  export const VERSION = '${input.from}';\n\n` +
          `  # @pls-version            (Python/Ruby/Shell)\n` +
          `  __version__ = '${input.from}'\n\n` +
          `Or remove "versionFile" from .pls/versions.json if the file should not be tracked.`,
        'VERSION_FILE_NO_MARKER',
        { path: input.versionFile.path },
      );
    }
    files.set(input.versionFile.path, updated);
  }

  // 4. Update CHANGELOG.md
  const changelog = prependChangelog(input.existingChangelog, input.changelog);
  files.set('CHANGELOG.md', changelog);

  // Generate commit message
  const metadata: ReleaseMetadata = {
    version: input.version,
    from: input.from,
    type: input.type,
  };
  const commitMessage = generateReleaseCommitMessage(metadata);

  return { files, commitMessage };
}

/**
 * The version file configured in .pls/versions.json, read by the caller.
 * A configured file that does not exist is an error, not "no version file".
 */
export function requireVersionFile(
  path: string | undefined,
  content: string | null,
): { path: string; content: string } | null {
  if (!path) return null;
  if (content === null) {
    throw new PlsError(
      `Version file "${path}" is configured in .pls/versions.json but does not exist.\n` +
        `Restore the file, or remove "versionFile" from .pls/versions.json.`,
      'VERSION_FILE_NOT_FOUND',
      { path },
    );
  }
  return { path, content };
}

const VERSIONS_SHAPE = '{ ".": { "version": "1.2.3" } }';

/**
 * Parse .pls/versions.json as the workflows read it.
 *
 * The file is edited by hand at times (to add a versionFile, to fix a
 * version), so a file that does not parse is answered with what is wrong
 * and what the file must look like.
 * An entry written as a bare string ("1.2.3") is read as { version }.
 */
export function parseVersionsManifest(content: string): VersionsManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new PlsError(
      `.pls/versions.json is not valid JSON: ${reason}\n` +
        `Fix the file. It looks like this: ${VERSIONS_SHAPE}`,
      'INVALID_VERSIONS_MANIFEST',
    );
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new PlsError(
      `.pls/versions.json must hold an object. It looks like this: ${VERSIONS_SHAPE}`,
      'INVALID_VERSIONS_MANIFEST',
    );
  }

  const manifest: VersionsManifest = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === 'string') {
      manifest[key] = { version: value };
    } else if (typeof value === 'object' && value !== null) {
      manifest[key] = value as VersionsManifest[string];
    }
  }

  const version: unknown = manifest['.']?.version;
  if (version !== undefined && typeof version !== 'string') {
    throw new PlsError(
      `.pls/versions.json holds ${JSON.stringify(version)} as the version. ` +
        `It must be a string. The file looks like this: ${VERSIONS_SHAPE}`,
      'INVALID_VERSIONS_MANIFEST',
    );
  }

  return manifest;
}

/**
 * Update versions.json manifest.
 * Always uses object format: { ".": { "version": "x.y.z" } }
 *
 * Versions are in lockstep: an entry other than "." (a workspace member, as
 * older versions of pls wrote them) gets the release version too and keeps
 * its other fields. No entry is added for a member: "." is the version of the
 * whole repository.
 */
export function updateVersionsManifest(
  content: string | null,
  version: string,
): string {
  const manifest: VersionsManifest = {};

  if (content) {
    try {
      const parsed = JSON.parse(content);
      // Convert any string values to object format
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === 'string') {
          manifest[key] = { version: value };
        } else if (typeof value === 'object' && value !== null) {
          manifest[key] = value as VersionsManifest[string];
        }
      }
    } catch {
      // Invalid JSON, start fresh
    }
  }

  for (const [path, entry] of Object.entries(manifest)) {
    if (path !== '.') manifest[path] = { ...entry, version };
  }

  // Update root version (preserve versionFile if present)
  const existing = manifest['.'];
  manifest['.'] = {
    version,
    ...(existing?.versionFile && { versionFile: existing.versionFile }),
  };

  return JSON.stringify(manifest, null, 2) + '\n';
}

/**
 * Update version in file marked with @pls-version.
 * Replaces only the semver on the line after the marker.
 */
export function updateVersionFile(
  content: string,
  version: string,
): string | null {
  if (!VERSION_MARKER.test(content)) return null;

  const lines = content.split('\n');
  for (let i = 0; i < lines.length - 1; i++) {
    if (VERSION_MARKER.test(lines[i]) && SEMVER.test(lines[i + 1])) {
      lines[i + 1] = lines[i + 1].replace(SEMVER, version);
      return lines.join('\n');
    }
  }
  return null;
}

/**
 * Add a release entry to CHANGELOG.md, above the newest existing entry.
 *
 * Whatever precedes the first entry stays on top: the title and, in files
 * that have one, an introduction. An entry is recognised by a heading that
 * starts with a version ("## 1.2.3", "## [1.2.3] - 2024-01-01", "# v1.2.3").
 */
export function prependChangelog(
  existing: string | null,
  newEntry: string,
): string {
  const header = '# Changelog\n\n';

  if (!existing || existing.trim() === '') {
    return header + newEntry + '\n';
  }

  const lines = existing.split('\n');
  const firstEntry = lines.findIndex((line) => ENTRY_HEADING.test(line));

  if (firstEntry === -1) {
    // No entries yet: the file is a title, an introduction, or both.
    return existing.trimEnd() + '\n\n' + newEntry + '\n';
  }

  const preamble = lines.slice(0, firstEntry).join('\n').trimEnd();
  const entries = lines.slice(firstEntry).join('\n');

  return (preamble === '' ? header : preamble + '\n\n') + newEntry + '\n\n' + entries;
}

/**
 * Create initial versions.json for bootstrap.
 */
export function createInitialVersionsManifest(
  version: string,
  versionFile?: string,
): string {
  const manifest: VersionsManifest = {
    '.': {
      version,
      ...(versionFile && { versionFile }),
    },
  };
  return JSON.stringify(manifest, null, 2) + '\n';
}
