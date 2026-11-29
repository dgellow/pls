/**
 * Manifest detection and version management.
 *
 * Centralizes all ecosystem-specific manifest knowledge.
 * Self-contained: no imports from sibling domain modules.
 * Pure functions + a readFile callback for I/O.
 */

import { parse as parseJsonc } from '@std/jsonc';
import { PlsError } from '../lib/error.ts';

/**
 * Manifests pls recognizes for project detection, in priority order.
 * First match wins in detectManifest().
 */
const KNOWN_MANIFESTS = [
  { path: 'deno.json', updatable: true },
  { path: 'package.json', updatable: true },
  { path: 'go.mod', updatable: false },
] as const;

export type ManifestPath = typeof KNOWN_MANIFESTS[number]['path'];

/** A detected project manifest. */
export interface DetectedManifest {
  path: ManifestPath;
  content: string;
  /** Extracted version, or null if the manifest doesn't carry one (e.g. go.mod). */
  version: string | null;
}

/** A manifest whose version field pls can update (JSON round-trips safely). */
export interface UpdatableManifest {
  path: string;
  content: string;
  /** The workspace member directory the manifest belongs to. Absent for the root manifests. */
  member?: string;
}

/**
 * Names of the directories directly inside `path`, a directory relative to the
 * repository root. Empty when there is no directory at `path`.
 */
export type ListDirectories = (path: string) => Promise<string[]>;

/**
 * Detect the primary project manifest.
 * Returns the first recognized manifest found, or null.
 */
export async function detectManifest(
  readFile: (path: string) => Promise<string | null>,
): Promise<DetectedManifest | null> {
  for (const known of KNOWN_MANIFESTS) {
    const content = await readFile(known.path);
    if (content !== null) {
      return {
        path: known.path,
        content,
        version: known.updatable ? extractVersionFromJson(known.path, content) : null,
      };
    }
  }
  return null;
}

/**
 * Read all manifests whose version field pls can update: those at the root of
 * the repository, then those of the workspace members the root manifests list.
 * Returns only manifests that exist.
 *
 * Workspaces are versioned in lockstep: every member gets the version of the
 * repository. A member's deno.json and package.json, whichever exist, are
 * updated like the root ones. See workspaceMembers for the entries pls reads.
 */
export async function readUpdatableManifests(
  readFile: (path: string) => Promise<string | null>,
  listDirectories: ListDirectories,
): Promise<UpdatableManifest[]> {
  const manifests = await readManifestsIn('', readFile);
  const seen = new Set(manifests.map((m) => m.path));

  for (const member of await workspaceMembers(manifests, listDirectories)) {
    const found = await readManifestsIn(member.dir, readFile);
    // A directory that `<dir>/*` matches and that holds no manifest is not a
    // package (fixtures, docs, ...). npm skips it the same way.
    if (found.length === 0 && member.explicit) {
      throw new PlsError(
        `Workspace member "${member.entry}" (in "${member.field}" of ${member.listedIn}) has ` +
          `neither deno.json nor package.json, so pls cannot give it the release version.\n` +
          `Add a deno.json or package.json to ${member.dir}, or remove "${member.entry}" from ` +
          `${member.listedIn}.`,
        'WORKSPACE_MEMBER_NOT_FOUND',
        { member: member.entry, dir: member.dir, manifest: member.listedIn },
      );
    }
    for (const manifest of found) {
      if (seen.has(manifest.path)) continue;
      seen.add(manifest.path);
      manifests.push({ ...manifest, member: member.dir });
    }
  }
  return manifests;
}

/** Paths of the manifests that belong to workspace members, in the order they were read. */
export function workspaceManifestPaths(manifests: UpdatableManifest[]): string[] {
  return manifests.filter((m) => m.member !== undefined).map((m) => m.path);
}

/** The updatable manifests directly in `dir` ('' for the root) that exist. */
async function readManifestsIn(
  dir: string,
  readFile: (path: string) => Promise<string | null>,
): Promise<UpdatableManifest[]> {
  const manifests: UpdatableManifest[] = [];
  for (const known of KNOWN_MANIFESTS) {
    if (!known.updatable) continue;
    const path = dir ? `${dir}/${known.path}` : known.path;
    const content = await readFile(path);
    if (content !== null) {
      manifests.push({ path, content });
    }
  }
  return manifests;
}

/** A workspace member directory, and the entry of a root manifest that names it. */
interface WorkspaceMember {
  /** The directory, relative to the repository root, without "./" or a trailing "/". */
  dir: string;
  /** The entry as written in the root manifest. */
  entry: string;
  /** The root manifest that lists it, and the field. */
  listedIn: string;
  field: string;
  /** Named on its own, rather than matched by `<dir>/*`. */
  explicit: boolean;
}

/** Where each root manifest lists its workspace members. */
const WORKSPACE_FIELDS: Record<string, { field: string; objectKey: string }> = {
  // ["packages/a"] or { "members": ["packages/a"] }
  'deno.json': { field: 'workspace', objectKey: 'members' },
  // ["packages/a"] or { "packages": ["packages/a"] } (Yarn's form)
  'package.json': { field: 'workspaces', objectKey: 'packages' },
};

const GLOB_CHARACTERS = /[*?[\]{}]/;

/**
 * The workspace members the root manifests list, in the order they list them.
 *
 * An entry is a directory ("packages/a", "./packages/a") or every directory
 * directly inside one ("packages/*"). Hidden directories and node_modules are
 * not matched by "*", as with the glob npm uses. Any other pattern is refused:
 * guessing what it matches would release a set of packages nobody chose.
 */
async function workspaceMembers(
  rootManifests: UpdatableManifest[],
  listDirectories: ListDirectories,
): Promise<WorkspaceMember[]> {
  const members = new Map<string, WorkspaceMember>();
  const add = (member: WorkspaceMember): void => {
    const known = members.get(member.dir);
    // An explicit entry is checked for a manifest, even when "*" matched it first.
    if (!known || (member.explicit && !known.explicit)) members.set(member.dir, member);
  };

  for (const manifest of rootManifests) {
    const where = WORKSPACE_FIELDS[manifest.path];
    if (!where) continue;
    const entries = workspaceEntries(manifest, where.field, where.objectKey);

    for (const entry of entries) {
      const listed = { entry, listedIn: manifest.path, field: where.field };
      const segments = memberSegments(entry, manifest.path);
      const negated = entry.startsWith('!');
      const parent = segments.slice(0, -1).join('/');

      if (!negated && !GLOB_CHARACTERS.test(entry)) {
        add({ ...listed, dir: segments.join('/'), explicit: true });
      } else if (
        !negated && segments.at(-1) === '*' && parent !== '' && !GLOB_CHARACTERS.test(parent)
      ) {
        const names = (await listDirectories(parent))
          .filter((name) => !name.startsWith('.') && name !== 'node_modules')
          .sort();
        for (const name of names) add({ ...listed, dir: `${parent}/${name}`, explicit: false });
      } else {
        throw new PlsError(
          `Workspace pattern "${entry}" (in "${where.field}" of ${manifest.path}) is not ` +
            `supported. pls reads member directories ("packages/a") and every directory of one ` +
            `directory ("packages/*").\n` +
            `List the members explicitly in ${manifest.path}, or use "<dir>/*".`,
          'WORKSPACE_PATTERN_UNSUPPORTED',
          { pattern: entry, manifest: manifest.path },
        );
      }
    }
  }
  return [...members.values()];
}

/** The member entries of a root manifest's workspace field. */
function workspaceEntries(
  manifest: UpdatableManifest,
  field: string,
  objectKey: string,
): string[] {
  const value = parseManifest(manifest.path, manifest.content)[field];
  if (value === undefined) return [];

  const list = isObject(value) ? value[objectKey] ?? [] : value;
  if (!Array.isArray(list) || !list.every((entry) => typeof entry === 'string')) {
    throw new PlsError(
      `"${field}" in ${manifest.path} must be a list of member directories, like ` +
        `["packages/a", "packages/*"].\nFix the file, then run pls again.`,
      'MANIFEST_INVALID',
      { path: manifest.path, field },
    );
  }
  return list;
}

/**
 * The path segments of a member entry, without "." and empty segments. A
 * member outside the repository is refused: pls would write a file it cannot
 * commit.
 */
function memberSegments(entry: string, manifestPath: string): string[] {
  const segments = entry.split('/').filter((s) => s !== '' && s !== '.');
  if (entry.startsWith('/') || segments.includes('..')) {
    throw new PlsError(
      `Workspace member "${entry}" in ${manifestPath} is outside the repository. ` +
        `pls releases the files of this repository only.\n` +
        `Use a path inside the repository, relative to ${manifestPath}, like "packages/a".`,
      'WORKSPACE_MEMBER_OUTSIDE_REPOSITORY',
      { member: entry, manifest: manifestPath },
    );
  }
  return segments;
}

/**
 * Update the version in a manifest file.
 * Delegates to the appropriate updater based on file type.
 *
 * When adding non-JSON manifests (e.g. Cargo.toml), dispatch on path here.
 */
export function updateManifestVersion(path: string, content: string, version: string): string {
  // All currently updatable manifests are JSON
  return updateJsonVersion(path, content, version);
}

/**
 * The top-level object of a JSON manifest. Comments and trailing commas are
 * accepted, as deno.json allows them.
 *
 * Text that is not JSON stops the release: pls cannot tell which version the
 * file holds, and a release that left it at the old version would say nothing.
 */
function parseManifest(path: string, content: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = parseJsonc(content.replace(/^\uFEFF/, ''));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new PlsError(
      `${path} is not valid JSON: ${reason}\n` +
        `pls reads and updates the "version" field of ${path}. Fix the file, then run pls again.`,
      'MANIFEST_INVALID',
      { path, reason },
    );
  }
  if (!isObject(parsed)) {
    throw new PlsError(
      `${path} must hold a JSON object, like {"name": "app", "version": "1.0.0"}.\n` +
        `Fix the file, then run pls again.`,
      'MANIFEST_INVALID',
      { path },
    );
  }
  return parsed;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Update version in a JSON manifest (deno.json, package.json).
 *
 * Only the value of the top-level "version" field is replaced, in place.
 * Indentation, key order, line endings, comments (deno.json may have them)
 * and the end of the file stay byte for byte as they were: a release must
 * not reformat a file the project formats its own way.
 *
 * A manifest without a "version" field gets one added, which re-serializes
 * the file. One with comments and no "version" field is returned unchanged:
 * adding the field would drop the comments, and such a deno.json is a
 * configuration file, not a package. Content that is not JSON throws
 * MANIFEST_INVALID.
 */
export function updateJsonVersion(path: string, content: string, version: string): string {
  const manifest = parseManifest(path, content);

  const span = findTopLevelValue(content, 'version');
  if (span && content[span.start] === '"') {
    return content.slice(0, span.start) + JSON.stringify(version) + content.slice(span.end);
  }

  try {
    JSON.parse(content);
  } catch {
    // Valid only with comments or trailing commas, which re-serializing drops.
    return content;
  }
  return JSON.stringify({ ...manifest, version }, null, 2) + '\n';
}

/**
 * Find the value of a top-level key in JSON text.
 *
 * Returns the half-open span of the value token, or null if the text is not
 * an object or has no such key. This walks the text token by token (strings
 * with escapes, nested objects and arrays, comments), so a "version" inside a
 * nested object or inside a string is never mistaken for the field.
 */
function findTopLevelValue(text: string, key: string): { start: number; end: number } | null {
  let i = 0;

  const skipSpace = (): void => {
    while (i < text.length) {
      const ch = text[i];
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\uFEFF') {
        i++;
      } else if (ch === '/' && text[i + 1] === '/') {
        while (i < text.length && text[i] !== '\n') i++;
      } else if (ch === '/' && text[i + 1] === '*') {
        const close = text.indexOf('*/', i + 2);
        i = close === -1 ? text.length : close + 2;
      } else {
        return;
      }
    }
  };

  // Advance past a string literal starting at i. Returns false if it never closes.
  const skipString = (): boolean => {
    i++; // opening quote
    while (i < text.length) {
      if (text[i] === '\\') {
        i += 2;
      } else if (text[i] === '"') {
        i++;
        return true;
      } else {
        i++;
      }
    }
    return false;
  };

  // Advance past any value starting at i.
  const skipValue = (): boolean => {
    if (text[i] === '"') return skipString();

    if (text[i] === '{' || text[i] === '[') {
      let depth = 0;
      while (i < text.length) {
        skipSpace();
        const ch = text[i];
        if (ch === '"') {
          if (!skipString()) return false;
        } else if (ch === '{' || ch === '[') {
          depth++;
          i++;
        } else if (ch === '}' || ch === ']') {
          depth--;
          i++;
          if (depth === 0) return true;
        } else {
          i++;
        }
      }
      return false;
    }

    // number, true, false, null
    const start = i;
    while (i < text.length && !',}] \t\r\n/'.includes(text[i])) i++;
    return i > start;
  };

  skipSpace();
  if (text[i] !== '{') return null;
  i++;

  while (i < text.length) {
    skipSpace();
    if (text[i] === '}') return null;
    if (text[i] !== '"') return null;

    const nameStart = i;
    if (!skipString()) return null;
    let name: unknown;
    try {
      name = JSON.parse(text.slice(nameStart, i));
    } catch {
      return null;
    }

    skipSpace();
    if (text[i] !== ':') return null;
    i++;
    skipSpace();

    const start = i;
    if (!skipValue()) return null;
    if (name === key) return { start, end: i };

    skipSpace();
    if (text[i] === ',') i++;
  }

  return null;
}

/**
 * Extract version from a JSON manifest (deno.json or package.json). Null when
 * the manifest has no "version" string; content that is not JSON throws
 * MANIFEST_INVALID.
 */
export function extractVersionFromJson(path: string, content: string): string | null {
  const version = parseManifest(path, content).version;
  return typeof version === 'string' && version ? version : null;
}
