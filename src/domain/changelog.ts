/**
 * Changelog generation - convert commits to markdown.
 *
 * Pure functions, no I/O.
 *
 * NOTE: HTML formatting (<details>, <br>, indentation) is optimized for
 * GitHub's markdown renderer. Other platforms may render differently.
 */

import type { Commit, CommitType, VersionBump } from './types.ts';
import { groupByType } from './commits.ts';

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

/**
 * Format a single commit for changelog.
 * @param inBreakingSection Whether this is shown in the dedicated breaking changes section
 */
function formatCommit(commit: Commit, inBreakingSection = false): string {
  const scope = commit.scope ? `**${commit.scope}:** ` : '';
  // Only show breaking prefix if not already in breaking section
  const breaking = commit.breaking && !inBreakingSection ? '⚠️ BREAKING: ' : '';
  const summary = `- ${breaking}${scope}${commit.description}`;

  // If commit has a body, show it
  if (commit.body && commit.body.trim()) {
    // Escape HTML entities, then replace blank lines with <br> for GitHub markdown
    const escaped = commit.body
      .trim()
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    const body = escaped.split(/\n\n+/).join('<br>\n');

    // Breaking changes: show body directly (important to see), no indentation
    if (commit.breaking) {
      return `${summary}\n\n${body}`;
    }

    // Non-breaking: collapsible on same line, content indented to stay with list item
    // GitHub quirks: <details> on same line, content indented, </details> flush left, empty line after
    const indentedBody = body.split('\n').map((line) => `  ${line}`).join('\n');
    return `${summary} <details><summary>Details</summary>\n${indentedBody}\n</details>\n`;
  }

  return summary;
}

/**
 * Generate changelog section for a commit type.
 */
function formatSection(type: CommitType | null, commits: Commit[]): string {
  const label = type === null ? UNTYPED_LABEL : TYPE_LABELS[type];
  const items = commits.map((c) => formatCommit(c)).join('\n');
  return `### ${label}\n\n${items}`;
}

/**
 * Generate full changelog markdown for a version bump.
 */
export function generateChangelog(bump: VersionBump): string {
  const sections: string[] = [];

  // Group commits by type
  const groups = groupByType(bump.commits);

  // Breaking changes first (special section)
  const breakingCommits = bump.commits.filter((c) => c.breaking);
  if (breakingCommits.length > 0) {
    const items = breakingCommits.map((c) => formatCommit(c, true)).join('\n');
    sections.push(`### ⚠️ Breaking Changes\n\n${items}`);
  }

  // Other sections in order
  for (const type of SECTION_ORDER) {
    const commits = groups.get(type);
    if (!commits || commits.length === 0) continue;

    // Skip breaking commits (already shown)
    const nonBreaking = commits.filter((c) => !c.breaking);
    if (nonBreaking.length === 0) continue;

    sections.push(formatSection(type, nonBreaking));
  }

  return sections.join('\n\n');
}

/**
 * Generate release notes for CHANGELOG.md (concise, no commit bodies).
 *
 * Strips commit bodies to keep CHANGELOG.md concise and avoid HTML
 * formatting (<details>, <br>) that conflicts with deno fmt.
 * Full details with bodies are shown in PR body via generateChangelog.
 */
export function generateReleaseNotes(bump: VersionBump): string {
  const header = `## ${bump.to}`;
  const strippedBump = {
    ...bump,
    commits: bump.commits.map((c) => ({ ...c, body: null })),
  };
  const body = generateChangelog(strippedBump);
  return body ? `${header}\n\n${body}` : header;
}

/**
 * Generate commit list (simple format for tag messages).
 */
export function generateCommitList(commits: Commit[]): string {
  return commits
    .map((c) => {
      if (c.type === null) return `- ${c.description}`;
      const scope = c.scope ? `(${c.scope})` : '';
      return `- ${c.type}${scope}: ${c.description}`;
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
 * The same changelog entry under another version's heading.
 */
export function retitleChangelogEntry(entry: string, version: string): string {
  const lines = entry.split('\n');
  lines[0] = `## ${version}`;
  return lines.join('\n');
}
