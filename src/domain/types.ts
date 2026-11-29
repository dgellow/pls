/**
 * Core domain types for pls.
 */

import type { RevisionId } from './vcs.ts';

/**
 * The commit types pls sorts into changelog sections: feat and fix from
 * Conventional Commits 1.0.0, the others from the Angular convention that
 * @commitlint/config-conventional uses.
 */
export type CommitType =
  | 'feat'
  | 'fix'
  | 'perf'
  | 'refactor'
  | 'docs'
  | 'style'
  | 'test'
  | 'build'
  | 'ci'
  | 'chore'
  | 'revert';

/** Parsed commit */
export interface Commit {
  rev: RevisionId;
  /**
   * Null when the header does not start with one of the CommitType values:
   * a subject without a prefix, or with a prefix that is not a type
   * ("core: ...", "OpenAPI, FastAPI: ..."). The description is then the
   * whole header.
   */
  type: CommitType | null;
  scope: string | null;
  description: string;
  breaking: boolean;
  /**
   * The descriptions of the commit's BREAKING CHANGE footers, in order. Empty
   * when it has none, also when it is breaking through "!" alone.
   */
  breakingNotes: string[];
  body: string | null;
  merge: boolean;
}

/** Version bump calculation result */
export interface VersionBump {
  from: string;
  to: string;
  type: 'major' | 'minor' | 'patch';
  commits: Commit[];
}

/** Release metadata stored in commit/tag messages */
export interface ReleaseMetadata {
  version: string;
  from: string;
  type: 'major' | 'minor' | 'patch' | 'transition';
}

/** Version entry in versions.json (always object format) */
export interface VersionEntry {
  version: string;
  versionFile?: string;
}

/** versions.json schema */
export interface VersionsManifest {
  [path: string]: VersionEntry;
}

/** Pull request representation */
export interface PullRequest {
  number: number;
  title: string;
  body: string;
  branch: string;
  url: string;
}

/** Version option in PR body */
export interface VersionOption {
  version: string;
  type: 'major' | 'minor' | 'patch' | 'transition';
  label: string;
  selected: boolean;
  disabled: boolean;
  disabledReason?: string;
}

/** Parsed version selection from PR body */
export interface VersionSelection {
  options: VersionOption[];
  selected: VersionOption | null;
  /** True when a person picked the selected version (it was not calculated). */
  chosen: boolean;
}

/** Files to be committed */
export type FileChanges = Map<string, string>;

/** Release tag info */
export interface ReleaseTag {
  name: string; // v1.2.3
  rev: RevisionId;
  message: string | null; // null for lightweight tags
  isPlsRelease: boolean; // has ---pls-release--- marker
  metadata: ReleaseMetadata | null;
}

/** Options for creating a pull request */
export interface CreatePROptions {
  title: string;
  body: string;
  head: string;
  base: string;
}

/** Options for updating a pull request */
export interface UpdatePROptions {
  title?: string;
  body?: string;
}
