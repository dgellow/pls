/**
 * Changelog generation - convert commits to markdown.
 *
 * Pure functions, no I/O.
 *
 * One rendering of a release serves CHANGELOG.md and the release PR, so the
 * PR shows what gets merged. The PR adds a reference to each entry's commit,
 * in the form its code host links (DescriptionFormat.commitReference).
 */

import type { Commit, CommitType, VersionBump } from './types.ts';
import type { RevisionId } from './vcs.ts';
import { groupByType } from './commits.ts';
import { hardWrappedParagraph } from '../lib/markdown.ts';

/** Section headings for commit types */
const TYPE_LABELS: Record<CommitType, string> = {
  feat: 'Features',
  fix: 'Bug Fixes',
  perf: 'Performance Improvements',
  refactor: 'Code Refactoring',
  docs: 'Documentation',
  style: 'Styles',
  test: 'Tests',
  build: 'Build System',
  ci: 'CI',
  chore: 'Chores',
  revert: 'Reverts',
};

/** Section heading for commits without a type (see Commit.type) */
export const UNTYPED_LABEL = 'Other Changes';

/**
 * Order of the changelog sections. Commits without a type come after the
 * changes users see and before the internal ones: they can be anything,
 * features included.
 */
export const SECTION_ORDER: ReadonlyArray<CommitType | null> = [
  'feat',
  'fix',
  'perf',
  null,
  'refactor',
  'docs',
  'style',
  'test',
  'build',
  'ci',
  'chore',
  'revert',
];

/** Text that refers to the commit `rev` in the output being written. */
export type CommitReference = (rev: RevisionId) => string;

/**
 * Format a single commit for changelog.
 *
 * In the breaking changes section, the descriptions of the commit's BREAKING
 * CHANGE footers follow as paragraphs of the entry. All text is hard-wrapped
 * (lib/markdown.ts), so that a project's formatter leaves CHANGELOG.md as pls
 * wrote it.
 * @param inBreakingSection Whether this is shown in the dedicated breaking changes section
 */
function formatCommit(
  commit: Commit,
  inBreakingSection: boolean,
  reference: CommitReference | undefined,
): string {
  const scope = commit.scope ? `**${commit.scope}:** ` : '';
  // Only show breaking prefix if not already in breaking section
  const breaking = commit.breaking && !inBreakingSection ? '⚠️ BREAKING: ' : '';
  const ref = reference ? ` (${reference(commit.rev)})` : '';
  // A subject longer than a formatter's line width is hard-wrapped as well.
  const item = `- ${
    hardWrappedParagraph(`${breaking}${scope}${commit.description}`, '  ').slice(2)
  }`;

  const notes = inBreakingSection ? commit.breakingNotes : [];
  return [`${item}${ref}`, ...notes.map((note) => hardWrappedParagraph(note, '  '))].join('\n\n');
}

/** One section of a changelog entry: its heading and its lines, one per commit. */
export interface ChangelogSection {
  heading: string;
  entries: string[];
}

/**
 * The sections of the changelog entry of a version bump, in order. With
 * `reference`, each entry ends with a reference to its commit.
 */
export function changelogSections(
  bump: VersionBump,
  reference?: CommitReference,
): ChangelogSection[] {
  const sections: ChangelogSection[] = [];
  const groups = groupByType(bump.commits);

  // Breaking changes first (special section)
  const breakingCommits = bump.commits.filter((c) => c.breaking);
  if (breakingCommits.length > 0) {
    sections.push({
      heading: '⚠️ Breaking Changes',
      entries: breakingCommits.map((c) => formatCommit(c, true, reference)),
    });
  }

  // Other sections in order, without the breaking commits already shown
  for (const type of SECTION_ORDER) {
    const nonBreaking = (groups.get(type) ?? []).filter((c) => !c.breaking);
    if (nonBreaking.length === 0) continue;
    sections.push({
      heading: type === null ? UNTYPED_LABEL : TYPE_LABELS[type],
      entries: nonBreaking.map((c) => formatCommit(c, false, reference)),
    });
  }

  return sections;
}

/**
 * Markdown of changelog sections, without the version heading. A section
 * with an entry of several paragraphs separates all its entries with a blank
 * line, as formatters do for such a list (Prettier adds the lines otherwise).
 */
export function renderChangelogSections(sections: ChangelogSection[]): string {
  return sections
    .map((section) => {
      const loose = section.entries.some((entry) => entry.includes('\n\n'));
      return `### ${section.heading}\n\n${section.entries.join(loose ? '\n\n' : '\n')}`;
    })
    .join('\n\n');
}

/**
 * The changelog entries of a version bump, by section, without the version
 * heading. With `reference`, each entry ends with a reference to its commit.
 */
export function generateChangelog(bump: VersionBump, reference?: CommitReference): string {
  return renderChangelogSections(changelogSections(bump, reference));
}

/**
 * The CHANGELOG.md entry of a version bump: its `## version` heading and the
 * entries. Commit bodies are not part of it; the commits hold them.
 */
export function generateReleaseNotes(bump: VersionBump): string {
  const header = `## ${bump.to}`;
  const body = generateChangelog(bump);
  return body ? `${header}\n\n${body}` : header;
}

/**
 * Generate commit list (plain text, for tag messages). A breaking change is
 * marked as in its header: `type(scope)!:`.
 */
export function generateCommitList(commits: Commit[]): string {
  return commits
    .map((c) => {
      if (c.type === null) return `- ${c.description}${c.breaking ? ' (breaking)' : ''}`;
      const scope = c.scope ? `(${c.scope})` : '';
      return `- ${c.type}${scope}${c.breaking ? '!' : ''}: ${c.description}`;
    })
    .join('\n');
}

/**
 * The entry for `version` in a CHANGELOG.md: its `## version` heading and
 * everything up to the next entry. Null if the file has no such entry.
 */
export function extractChangelogEntry(changelog: string, version: string): string | null {
  const lines = changelog.split('\n');
  const start = lines.findIndex((line) => line.trimEnd() === `## ${version}`);
  if (start === -1) return null;

  let end = lines.findIndex((line, i) => i > start && line.startsWith('## '));
  if (end === -1) end = lines.length;

  return lines.slice(start, end).join('\n').trimEnd();
}

/**
 * The entry for `version` in a CHANGELOG.md without its heading: the notes
 * of that release. Null if the file has no such entry, or it is empty.
 */
export function changelogEntryNotes(changelog: string, version: string): string | null {
  const entry = extractChangelogEntry(changelog, version);
  if (entry === null) return null;
  const notes = entry.split('\n').slice(1).join('\n').trim();
  return notes === '' ? null : notes;
}

/**
 * The same changelog entry under another version's heading.
 */
export function retitleChangelogEntry(entry: string, version: string): string {
  const lines = entry.split('\n');
  lines[0] = `## ${version}`;
  return lines.join('\n');
}
