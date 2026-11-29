/**
 * GitHub API client - all GitHub operations.
 *
 * Key design: branch is a PARAMETER, not configuration.
 */

import type {
  CreatePROptions,
  FileChanges,
  PullRequest,
  ReleaseTag,
  UpdatePROptions,
} from '../domain/types.ts';
import { hasReleaseMetadata, parseReleaseMetadata } from '../domain/release-metadata.ts';
import type { CodeHost, DescriptionFormat, HostCommit } from '../domain/vcs.ts';
import { PlsError } from '../lib/error.ts';

export interface GitHubClientOptions {
  owner: string;
  repo: string;
  token: string;
  /**
   * REST API base URL: github.com's API (the default), or a server on this
   * machine for tests. See resolveApiUrl.
   */
  apiUrl?: string;
  /** How long to wait for one request, in milliseconds. Defaults to 15 s. */
  requestTimeoutMs?: number;
}

// GitHub ends a request itself after 10 s of processing. A request that takes
// longer than this is not being answered at all.
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

/**
 * Decode base64 file content as UTF-8 text.
 *
 * `atob` alone returns one character per byte, which turns every non-ASCII
 * character into mojibake that is then written back to the repository.
 */
function decodeBase64Text(encoded: string, path: string): string {
  const binary = atob(encoded.replace(/\s/g, ''));
  const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  try {
    // ignoreBOM keeps a byte order mark in the text, so it is written back unchanged.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new PlsError(
      `"${path}" is not valid UTF-8 text, so pls cannot update it without damaging it. ` +
        `Convert the file to UTF-8, or stop tracking it with pls.`,
      'FILE_NOT_UTF8',
      { path },
    );
  }
}

/**
 * The error for a request GitHub refused. The code tells the kinds of refusal
 * apart by status and headers, never by GitHub's wording; the message says
 * what to do. `status`, the request and GitHub's own message are in the
 * details.
 */
function apiError(method: string, path: string, response: Response, body: string): PlsError {
  const { status } = response;
  const githubMessage = errorMessageOf(body);
  const request = `${method} ${path}`;
  const said = githubMessage ? `: ${githubMessage}` : '';
  const details = { status, method, path, message: githubMessage, body };

  // GitHub's documented signals: no requests left in the window, or a
  // Retry-After header (secondary rate limits).
  const remaining = response.headers.get('x-ratelimit-remaining');
  const retryAfter = response.headers.get('retry-after');
  if ((status === 403 || status === 429) && (remaining === '0' || retryAfter !== null)) {
    const reset = Number(response.headers.get('x-ratelimit-reset'));
    const resetAt = Number.isFinite(reset) && reset > 0 ? new Date(reset * 1000) : null;
    const wait = retryAfter !== null
      ? `${retryAfter} s`
      : resetAt
      ? `until ${resetAt.toISOString()}`
      : 'a minute';
    return new PlsError(
      `GitHub's API rate limit is used up (${status}) for ${request}${said}\n` +
        `Wait ${wait}, then run the command again.`,
      'GITHUB_RATE_LIMITED',
      { ...details, retryAfter, resetAt: resetAt?.toISOString() ?? null },
    );
  }

  if (status === 401) {
    return new PlsError(
      `GitHub did not accept the token (401) for ${request}${said}\n` +
        `The token is invalid or has expired. Set GITHUB_TOKEN to a valid token, or pass --token.`,
      'GITHUB_UNAUTHORIZED',
      details,
    );
  }

  if (status === 403) {
    const pullRequest = method === 'POST' && path.endsWith('/pulls')
      ? `\nFor the release PR in GitHub Actions, also turn on "Allow GitHub Actions to create ` +
        `and approve pull requests" in the repository's Actions settings.`
      : '';
    return new PlsError(
      `The token may not do ${request} (403)${said}\n` +
        `pls needs write access to the repository's contents and pull requests. In GitHub ` +
        `Actions, give the job "permissions: contents: write, pull-requests: write". A GitHub ` +
        `App needs the Contents and Pull requests permissions with write access, accepted on ` +
        `its installation.${pullRequest}`,
      'GITHUB_FORBIDDEN',
      details,
    );
  }

  if (status === 404) {
    return new PlsError(
      `GitHub found nothing at ${request} (404)${said}\n` +
        `Check the repository (--owner, --repo) and that the token can see it: GitHub answers ` +
        `404 also for a repository the token has no access to.`,
      'GITHUB_NOT_FOUND',
      details,
    );
  }

  return new PlsError(
    `GitHub API error: ${status} ${response.statusText} for ${request}${said}`,
    'GITHUB_API_ERROR',
    details,
  );
}

/** GitHub's `message` from an error body, or the start of a body that is not JSON. */
function errorMessageOf(body: string): string | null {
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed === 'object' && parsed !== null && 'message' in parsed) {
      const { message } = parsed;
      if (typeof message === 'string' && message) return message;
    }
  } catch {
    // Not JSON: an HTML error page or plain text.
  }
  const text = body.trim();
  return text ? text.slice(0, 300) : null;
}

const DEFAULT_API_URL = 'https://api.github.com';
const DEFAULT_WEB_URL = 'https://github.com';

/** Owner and repository names as GitHub allows them. "." and ".." are path segments, not names. */
const REPO_NAME_PART = /^(?!\.{1,2}$)[A-Za-z0-9_.-]+$/;

/** Loopback hosts a local test server may listen on. */
const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '[::1]'] as const;

/**
 * The API base URL requests go to. Every request carries the token, so the
 * host is never taken from configuration: it is github.com's API, or a server
 * on this machine (the test suite and the simulator run one).
 *
 * `apiUrl` only selects between those. For a local server the URL is built
 * here from a fixed host name and the port number; nothing else of the value
 * is used. GitHub Enterprise Server is not supported.
 */
export function resolveApiUrl(apiUrl: string | undefined): string {
  if (!apiUrl) return DEFAULT_API_URL;
  if (apiUrl.replace(/\/+$/, '') === DEFAULT_API_URL) return DEFAULT_API_URL;

  const local = localServerUrl(apiUrl);
  if (local) return local;

  // The value is echoed in the error. Credentials in it must not be.
  const shown = apiUrl.replace(/(^|\/\/)[^/@\s]*@/, '$1***@');
  throw new PlsError(
    `pls works with github.com only, and GITHUB_API_URL points somewhere else: "${shown}".\n` +
      `The token is sent to ${DEFAULT_API_URL} and to no other server. ` +
      `Unset GITHUB_API_URL, or set it to ${DEFAULT_API_URL}.\n` +
      `GitHub Enterprise Server is not supported.`,
    'GITHUB_API_URL_UNSUPPORTED',
    { apiUrl: shown },
  );
}

/**
 * `http://<loopback host>:<port>` when `apiUrl` is exactly that, else null.
 * The result is assembled from a host name in LOOPBACK_HOSTS and a number.
 */
function localServerUrl(apiUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(apiUrl);
  } catch {
    return null;
  }

  const host = LOOPBACK_HOSTS.find((name) => name === url.hostname);
  const port = Number(url.port);
  const plain = url.protocol === 'http:' && url.pathname === '/' && !url.search && !url.hash &&
    !url.username && !url.password;
  if (!host || !plain || !Number.isInteger(port) || port < 1 || port > 65535) return null;

  return `http://${host}:${port}`;
}

export class GitHub implements CodeHost {
  /**
   * Pull request descriptions on GitHub.
   *
   * - GitHub turns a full commit SHA in a description into a link to the
   *   commit ("autolinked references"). It does not in files of the
   *   repository, which is why CHANGELOG.md carries no SHAs.
   * - A description above 65,536 characters is refused, on creation as on
   *   edit ("body is too long (maximum is 65536 characters)"). GitHub counts
   *   characters, never more than String.length.
   * - A file in a commit is at github.com/<owner>/<repo>/blob/<sha>/<path>.
   *   The release commit stays reachable after the merge through the pull
   *   request's head ref (refs/pull/<n>/head).
   */
  readonly prDescription: DescriptionFormat = {
    commitReference: (rev) => rev,
    maxLength: 65_536,
    fileUrl: (path, rev) => this.fileUrl(path, rev),
  };

  /**
   * Release descriptions on GitHub: as for pull requests, with a limit of
   * 125,000 characters. GitHub does not document the limit; it is the one
   * its API enforces with a validation error (intuit/auto#2418), and the
   * one release-it stays under.
   */
  readonly releaseDescription: DescriptionFormat = {
    commitReference: (rev) => rev,
    maxLength: 125_000,
    fileUrl: (path, rev) => this.fileUrl(path, rev),
  };

  private fileUrl(path: string, rev: string): string {
    return `${this.webUrl}/${this.owner}/${this.repo}/blob/${encodeURIComponent(rev)}/${
      path.split('/').map(encodeURIComponent).join('/')
    }`;
  }

  private owner: string;
  private repo: string;
  private token: string;
  private baseUrl: string;
  /** Where the repository's pages are: github.com, or the local server. */
  private webUrl: string;
  private requestTimeoutMs: number;

  constructor(options: GitHubClientOptions) {
    this.owner = options.owner;
    this.repo = options.repo;
    this.token = options.token;
    this.baseUrl = resolveApiUrl(options.apiUrl);
    this.webUrl = this.baseUrl === DEFAULT_API_URL ? DEFAULT_WEB_URL : this.baseUrl;

    // Owner and repository become part of every request path.
    for (const [label, value] of [['owner', this.owner], ['repository', this.repo]]) {
      if (!REPO_NAME_PART.test(value)) {
        throw new PlsError(
          `Invalid GitHub ${label} "${value}". ` +
            `Use --owner and --repo with the names as they appear in the repository URL.`,
          'INVALID_REPO_NAME',
          { [label]: value },
        );
      }
    }
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

    if (!this.token) {
      throw new PlsError(
        'GitHub token required. Set GITHUB_TOKEN env var or use --token',
        'GITHUB_AUTH_ERROR',
      );
    }
  }

  /**
   * Make a GitHub API request.
   */
  private async request<T>(
    path: string,
    options: RequestInit = {},
  ): Promise<T> {
    // Always relative to the checked base URL: the token goes nowhere else.
    const url = `${this.baseUrl}${path}`;
    const method = options.method ?? 'GET';

    // The time limit covers the whole exchange, body included: without one, a
    // request that is accepted and never answered holds the job until the CI
    // system kills it hours later.
    let response: Response;
    let text: string;
    try {
      response = await fetch(url, {
        ...options,
        signal: AbortSignal.timeout(this.requestTimeoutMs),
        headers: {
          'Authorization': `Bearer ${this.token}`,
          'Accept': 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'Content-Type': 'application/json',
          ...options.headers,
        },
      });
      text = await response.text();
    } catch (error) {
      if (error instanceof DOMException && error.name === 'TimeoutError') {
        throw new PlsError(
          `GitHub did not answer within ${this.requestTimeoutMs / 1000} s: ${method} ${path}\n` +
            `Nothing is known about whether the request was applied. ` +
            `Check https://www.githubstatus.com and your network, then run the command again.`,
          'GITHUB_TIMEOUT',
          { method, path, timeoutMs: this.requestTimeoutMs },
        );
      }
      const reason = error instanceof Error ? error.message : String(error);
      throw new PlsError(
        `GitHub API unreachable: ${method} ${path}\n${reason}\n` +
          `Check your connection, then run the command again.`,
        'GITHUB_NETWORK_ERROR',
        { method, path, reason },
      );
    }

    if (!response.ok) {
      throw apiError(method, path, response, text);
    }

    if (response.status === 204 || text === '') {
      return {} as T;
    }

    return JSON.parse(text);
  }

  /**
   * Make request, returning null on 404 instead of throwing.
   */
  private async requestSafe<T>(
    path: string,
    options: RequestInit = {},
  ): Promise<T | null> {
    try {
      return await this.request<T>(path, options);
    } catch (error) {
      if (error instanceof PlsError && error.details?.status === 404) {
        return null;
      }
      throw error;
    }
  }

  // --- File Operations ---

  async readFile(path: string, ref?: string): Promise<string | null> {
    const query = ref ? `?ref=${ref}` : '';
    const result = await this.requestSafe<
      { type?: string; content?: string; encoding?: string; sha: string; size: number }
    >(
      `/repos/${this.owner}/${this.repo}/contents/${path}${query}`,
    );

    if (!result) return null;

    if (result.type !== 'file') {
      throw new PlsError(
        `Expected a file at "${path}"${ref ? ` on ${ref}` : ''}, found ` +
          `${Array.isArray(result) ? 'a directory' : `a ${result.type}`}. ` +
          `Point pls at a regular file.`,
        'GITHUB_NOT_A_FILE',
        { path, ref },
      );
    }

    let encoded = result.content ?? '';

    // The contents API carries no content for files above 1 MB: `content` is
    // empty and `encoding` is "none". The blob API serves files up to 100 MB.
    // Treating the empty content as the file would drop everything in it.
    if (result.encoding !== 'base64' || (encoded === '' && result.size > 0)) {
      const blob = await this.request<{ content: string; encoding: string }>(
        `/repos/${this.owner}/${this.repo}/git/blobs/${result.sha}`,
      );
      if (blob.encoding !== 'base64') {
        throw new PlsError(
          `GitHub returned "${path}" with encoding "${blob.encoding}"; expected base64. ` +
            `This is unexpected: please report it with the file size (${result.size} bytes).`,
          'GITHUB_UNEXPECTED_ENCODING',
          { path, ref, encoding: blob.encoding, size: result.size },
        );
      }
      encoded = blob.content;
    }

    return decodeBase64Text(encoded, path);
  }

  async fileExists(path: string, ref?: string): Promise<boolean> {
    const content = await this.readFile(path, ref);
    return content !== null;
  }

  /**
   * The contents API answers a directory with a list of its entries (up to
   * 1,000), a file with one object, and a path that does not exist with 404.
   */
  async listDirectories(path: string, ref?: string): Promise<string[]> {
    const query = ref ? `?ref=${ref}` : '';
    const result = await this.requestSafe<unknown>(
      `/repos/${this.owner}/${this.repo}/contents/${path}${query}`,
    );
    if (!Array.isArray(result)) return [];

    return result
      .filter((entry): entry is { type: string; name: string } =>
        typeof entry === 'object' && entry !== null && entry.type === 'dir' &&
        typeof entry.name === 'string'
      )
      .map((entry) => entry.name);
  }

  // --- Atomic Commit ---

  async commit(
    files: FileChanges,
    message: string,
    parentRev: string,
  ): Promise<string> {
    // 1. Get parent tree
    const parentCommit = await this.request<{ tree: { sha: string } }>(
      `/repos/${this.owner}/${this.repo}/git/commits/${parentRev}`,
    );

    // 2. Create blobs for each file. A file that exists keeps its mode: an
    // executable script must stay executable.
    const modes = await this.fileModes(parentCommit.tree.sha, [...files.keys()]);
    const treeItems: Array<{
      path: string;
      mode: string;
      type: string;
      sha: string;
    }> = [];

    for (const [path, content] of files) {
      const blob = await this.request<{ sha: string }>(
        `/repos/${this.owner}/${this.repo}/git/blobs`,
        {
          method: 'POST',
          body: JSON.stringify({
            content,
            encoding: 'utf-8',
          }),
        },
      );

      treeItems.push({
        path,
        mode: modes.get(path) === '100755' ? '100755' : '100644',
        type: 'blob',
        sha: blob.sha,
      });
    }

    // 3. Create tree
    const tree = await this.request<{ sha: string }>(
      `/repos/${this.owner}/${this.repo}/git/trees`,
      {
        method: 'POST',
        body: JSON.stringify({
          base_tree: parentCommit.tree.sha,
          tree: treeItems,
        }),
      },
    );

    // 4. Create commit
    const commitResult = await this.request<{ sha: string }>(
      `/repos/${this.owner}/${this.repo}/git/commits`,
      {
        method: 'POST',
        body: JSON.stringify({
          message,
          tree: tree.sha,
          parents: [parentRev],
        }),
      },
    );

    return commitResult.sha;
  }

  /**
   * File modes of `paths` in a tree. Paths that do not exist are left out.
   *
   * One recursive listing answers this for most repositories. GitHub
   * truncates that listing for very large trees; the paths it did not
   * return are then looked up directory by directory.
   */
  private async fileModes(treeSha: string, paths: string[]): Promise<Map<string, string>> {
    type Entry = { path: string; mode: string; type: string; sha: string };
    type Tree = { tree: Entry[]; truncated: boolean };
    const modes = new Map<string, string>();
    if (paths.length === 0) return modes;

    const wanted = new Set(paths);
    const listing = await this.request<Tree>(
      `/repos/${this.owner}/${this.repo}/git/trees/${treeSha}?recursive=1`,
    );
    for (const entry of listing.tree) {
      if (wanted.has(entry.path)) modes.set(entry.path, entry.mode);
    }
    if (!listing.truncated) return modes;

    for (const path of paths) {
      if (modes.has(path)) continue;
      const parts = path.split('/');
      let sha: string | null = treeSha;
      for (let depth = 0; depth < parts.length && sha; depth++) {
        const level: Tree | null = await this.requestSafe<Tree>(
          `/repos/${this.owner}/${this.repo}/git/trees/${sha}`,
        );
        const entry: Entry | undefined = level?.tree.find((e) => e.path === parts[depth]);
        if (!entry) break;
        if (depth === parts.length - 1) modes.set(path, entry.mode);
        sha = entry.type === 'tree' ? entry.sha : null;
      }
    }
    return modes;
  }

  // --- Branch Operations ---

  async getBranchRevision(branch: string): Promise<string | null> {
    const ref = await this.requestSafe<{ object: { sha: string } }>(
      `/repos/${this.owner}/${this.repo}/git/ref/heads/${branch}`,
    );
    return ref?.object.sha ?? null;
  }

  async pointBranch(branch: string, rev: string, force = false): Promise<void> {
    await this.request(
      `/repos/${this.owner}/${this.repo}/git/refs/heads/${branch}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ sha: rev, force }),
      },
    );
  }

  async createBranch(branch: string, rev: string): Promise<void> {
    await this.request(
      `/repos/${this.owner}/${this.repo}/git/refs`,
      {
        method: 'POST',
        body: JSON.stringify({
          ref: `refs/heads/${branch}`,
          sha: rev,
        }),
      },
    );
  }

  async branchExists(branch: string): Promise<boolean> {
    const rev = await this.getBranchRevision(branch);
    return rev !== null;
  }

  /**
   * Ensure branch exists, creating or updating as needed.
   */
  async ensureBranch(branch: string, rev: string): Promise<void> {
    const exists = await this.branchExists(branch);
    if (exists) {
      await this.pointBranch(branch, rev, true);
    } else {
      await this.createBranch(branch, rev);
    }
  }

  // --- Tag Operations ---

  async createTag(name: string, rev: string, message: string): Promise<void> {
    // Create annotated tag object
    const tagObject = await this.request<{ sha: string }>(
      `/repos/${this.owner}/${this.repo}/git/tags`,
      {
        method: 'POST',
        body: JSON.stringify({
          tag: name,
          message,
          object: rev,
          type: 'commit',
        }),
      },
    );

    // Create tag ref pointing to tag object
    await this.request(
      `/repos/${this.owner}/${this.repo}/git/refs`,
      {
        method: 'POST',
        body: JSON.stringify({
          ref: `refs/tags/${name}`,
          sha: tagObject.sha,
        }),
      },
    );
  }

  async getTag(name: string): Promise<ReleaseTag | null> {
    // Get tag ref
    const ref = await this.requestSafe<{ object: { sha: string; type: string } }>(
      `/repos/${this.owner}/${this.repo}/git/ref/tags/${name}`,
    );

    if (!ref) return null;

    let commitRev = ref.object.sha;
    let message: string | null = null;

    // If it's an annotated tag, get the tag object
    if (ref.object.type === 'tag') {
      const tagObject = await this.requestSafe<{ message: string; object: { sha: string } }>(
        `/repos/${this.owner}/${this.repo}/git/tags/${ref.object.sha}`,
      );

      if (tagObject) {
        message = tagObject.message;
        commitRev = tagObject.object.sha;
      }
    }

    const isPlsRelease = message ? hasReleaseMetadata(message) : false;
    const metadata = message ? parseReleaseMetadata(message) : null;

    return {
      name,
      rev: commitRev,
      message,
      isPlsRelease,
      metadata,
    };
  }

  // --- PR Operations ---

  async findPR(headBranch: string): Promise<PullRequest | null> {
    const prs = await this.request<
      Array<{
        number: number;
        title: string;
        body: string;
        head: { ref: string };
        html_url: string;
      }>
    >(
      `/repos/${this.owner}/${this.repo}/pulls?head=${this.owner}:${headBranch}&state=open`,
    );

    if (prs.length === 0) return null;

    const pr = prs[0];
    return {
      number: pr.number,
      title: pr.title,
      body: pr.body || '',
      branch: pr.head.ref,
      url: pr.html_url,
    };
  }

  async findMergedPR(headBranch: string): Promise<PullRequest | null> {
    // Search for recently merged PRs from this branch
    const prs = await this.request<
      Array<{
        number: number;
        title: string;
        body: string;
        head: { ref: string };
        html_url: string;
        merged_at: string | null;
      }>
    >(
      `/repos/${this.owner}/${this.repo}/pulls?head=${this.owner}:${headBranch}&state=closed&sort=updated&direction=desc`,
    );

    // Find the first one that was actually merged
    const merged = prs.find((pr) => pr.merged_at !== null);
    if (!merged) return null;

    return {
      number: merged.number,
      title: merged.title,
      body: merged.body || '',
      branch: merged.head.ref,
      url: merged.html_url,
    };
  }

  async getPR(number: number): Promise<PullRequest> {
    const pr = await this.request<{
      number: number;
      title: string;
      body: string;
      head: { ref: string };
      html_url: string;
    }>(`/repos/${this.owner}/${this.repo}/pulls/${number}`);

    return {
      number: pr.number,
      title: pr.title,
      body: pr.body || '',
      branch: pr.head.ref,
      url: pr.html_url,
    };
  }

  async createPR(options: CreatePROptions): Promise<PullRequest> {
    const pr = await this.request<{
      number: number;
      title: string;
      body: string;
      head: { ref: string };
      html_url: string;
    }>(
      `/repos/${this.owner}/${this.repo}/pulls`,
      {
        method: 'POST',
        body: JSON.stringify(options),
      },
    );

    return {
      number: pr.number,
      title: pr.title,
      body: pr.body || '',
      branch: pr.head.ref,
      url: pr.html_url,
    };
  }

  async updatePR(number: number, options: UpdatePROptions): Promise<void> {
    await this.request(
      `/repos/${this.owner}/${this.repo}/pulls/${number}`,
      {
        method: 'PATCH',
        body: JSON.stringify(options),
      },
    );
  }

  async commentOnPR(number: number, body: string): Promise<void> {
    // Pull request comments are issue comments in GitHub's API.
    await this.request(
      `/repos/${this.owner}/${this.repo}/issues/${number}/comments`,
      {
        method: 'POST',
        body: JSON.stringify({ body }),
      },
    );
  }

  async getCommitsAhead(base: string, head: string): Promise<HostCommit[]> {
    const comparison = await this.requestSafe<{
      commits: Array<{
        sha: string;
        commit: { message: string };
        parents: Array<{ sha: string }>;
      }>;
    }>(
      `/repos/${this.owner}/${this.repo}/compare/${encodeURIComponent(base)}...${
        encodeURIComponent(head)
      }`,
    );

    return (comparison?.commits ?? []).map((c) => ({
      rev: c.sha,
      message: c.commit.message,
      parents: c.parents.map((p) => p.sha),
    }));
  }

  // --- GitHub Releases ---

  async createRelease(
    tag: string,
    name: string,
    body: string,
    prerelease = false,
  ): Promise<string> {
    const release = await this.request<{ html_url: string }>(
      `/repos/${this.owner}/${this.repo}/releases`,
      {
        method: 'POST',
        body: JSON.stringify({
          tag_name: tag,
          name,
          body,
          prerelease,
        }),
      },
    );

    return release.html_url;
  }

  async releaseExists(tag: string): Promise<boolean> {
    const release = await this.requestSafe<{ id: number }>(
      `/repos/${this.owner}/${this.repo}/releases/tags/${tag}`,
    );
    return release !== null;
  }

  async getReleaseUrl(tag: string): Promise<string | null> {
    const release = await this.requestSafe<{ html_url: string }>(
      `/repos/${this.owner}/${this.repo}/releases/tags/${tag}`,
    );
    return release?.html_url ?? null;
  }
}
