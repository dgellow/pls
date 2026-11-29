/**
 * VCS abstractions for pls.
 *
 * Two separate concerns:
 * 1. LocalRepo — local repository operations (the VCS itself: git, hg, jj, etc.)
 * 2. CodeHost — remote platform operations (GitHub, GitLab, etc.)
 *
 * Designed for distributed VCS (git, hg, sapling, jj, pijul).
 * Centralized VCS (SVN, Perforce) would have semantic mismatches.
 */

import type {
  Commit,
  CreatePROptions,
  FileChanges,
  PullRequest,
  ReleaseTag,
  UpdatePROptions,
} from './types.ts';

/** Opaque revision identifier. Never parse or assume format. */
export type RevisionId = string;

/** Local repository operations (the VCS itself). */
export interface LocalRepo {
  readFile(path: string): Promise<string | null>;
  fileExists(path: string): Promise<boolean>;
  /**
   * Names of the directories directly inside `path` in the working tree, in
   * no particular order. Empty when there is no directory at `path`.
   */
  listDirectories(path: string): Promise<string[]>;
  writeFile(path: string, content: string): Promise<void>;
  /**
   * Commits after `rev` (all commits if null), newest first, up to and
   * including `until`. `until` defaults to the checked-out commit; a revision
   * the repository does not have yet is fetched.
   */
  getCommitsSince(rev: RevisionId | null, until?: RevisionId): Promise<Commit[]>;
  getHeadRevision(): Promise<RevisionId>;
  getCommitMessage(ref: string): Promise<string>;
  tagExists(tag: string): Promise<boolean>;
  getTagRevision(tag: string): Promise<RevisionId | null>;
  getTagMessage(tag: string): Promise<string | null>;
  createTag(name: string, message: string): Promise<void>;
  /**
   * Commit `paths` as they are in the working tree, and nothing else:
   * whatever else is modified, staged or untracked stays out of the commit.
   */
  commit(message: string, paths: string[]): Promise<RevisionId>;
  push(ref: string): Promise<void>;
  findCommitByContent(searchString: string, filePath: string): Promise<RevisionId | null>;
}

/** Branch sync operations. Only needed by Strategy B (next branch). */
export interface BranchSyncable {
  fetch(remote?: string): Promise<void>;
  checkoutBranch(branch: string, fromRef: string): Promise<void>;
  rebase(onto: string): Promise<boolean>;
  pushForceWithLease(remote: string, branch: string): Promise<boolean>;
}

/** Remote repo metadata. Used by CLI only for auto-detecting owner/repo. */
export interface RemoteDetectable {
  getRemoteInfo(): Promise<{ owner: string; repo: string } | null>;
}

/** A commit as the code host reports it. */
export interface HostCommit {
  rev: RevisionId;
  message: string;
  parents: RevisionId[];
}

/**
 * What pls needs to know about a text it writes on a code host: the
 * description of a pull request or of a release. pls writes Markdown;
 * whatever depends on the host beyond that is answered here.
 */
export interface DescriptionFormat {
  /** Text the host shows as a link to the commit `rev`. */
  commitReference(rev: RevisionId): string;
  /**
   * The longest description the host accepts, in UTF-16 code units
   * (`String.length`). A longer one is refused.
   */
  readonly maxLength: number;
  /** Address of the file `path` as it is in the commit `rev`. */
  fileUrl(path: string, rev: RevisionId): string;
}

/** Code hosting platform (GitHub, GitLab, etc.). */
export interface CodeHost {
  readonly prDescription: DescriptionFormat;
  readonly releaseDescription: DescriptionFormat;
  readFile(path: string, ref?: string): Promise<string | null>;
  fileExists(path: string, ref?: string): Promise<boolean>;
  /**
   * Names of the directories directly inside `path` at `ref`, in no
   * particular order. Empty when there is no directory at `path`.
   */
  listDirectories(path: string, ref?: string): Promise<string[]>;
  commit(files: FileChanges, message: string, parentRev: RevisionId): Promise<RevisionId>;
  getBranchRevision(branch: string): Promise<RevisionId | null>;
  pointBranch(branch: string, rev: RevisionId, force?: boolean): Promise<void>;
  createBranch(branch: string, rev: RevisionId): Promise<void>;
  branchExists(branch: string): Promise<boolean>;
  ensureBranch(branch: string, rev: RevisionId): Promise<void>;
  createTag(name: string, rev: RevisionId, message: string): Promise<void>;
  getTag(name: string): Promise<ReleaseTag | null>;
  findPR(headBranch: string): Promise<PullRequest | null>;
  findMergedPR(headBranch: string): Promise<PullRequest | null>;
  getPR(number: number): Promise<PullRequest>;
  createPR(options: CreatePROptions): Promise<PullRequest>;
  updatePR(number: number, options: UpdatePROptions): Promise<void>;
  /**
   * Commits reachable from `head` and not from `base`, oldest first.
   * Empty if either does not exist.
   */
  getCommitsAhead(base: string, head: string): Promise<HostCommit[]>;
  commentOnPR(number: number, body: string): Promise<void>;
  createRelease(tag: string, name: string, body: string, prerelease?: boolean): Promise<string>;
  releaseExists(tag: string): Promise<boolean>;
  getReleaseUrl(tag: string): Promise<string | null>;
}
