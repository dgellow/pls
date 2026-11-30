/**
 * Git smart HTTP for simulated repositories.
 *
 * Requests are handed to the real `git http-backend` CGI program, so clone,
 * fetch (including shallow and partial), ls-remote and push behave exactly as
 * they do against any git server. This layer adds what GitHub adds: token
 * authentication, rulesets and the events a push produces.
 *
 * Rulesets apply to a push before git receives it: this layer reads the ref
 * updates at the start of the request, has the model judge them as it judges
 * API ref updates, and answers a push that breaks a rule as GitHub does,
 * without handing it to git.
 */

import process from 'node:process';
import { gunzipSync } from 'node:zlib';
import { ApiError, type Model, type RefUpdate, type Repo, type RuleViolation } from './model.ts';
import type { RequestContext } from './server.ts';
import { runProcess } from './subprocess.ts';

// GitHub serves a repository at /owner/repo.git and at /owner/repo; actions/checkout uses the
// latter.
const SMART_PATH = /^\/([^/]+)\/([^/]+?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/;

export function isSmartHttpPath(path: string): boolean {
  return /^\/[^/]+\/[^/]+\.git\//.test(path) ||
    /^\/(?!repos\/)[^/]+\/[^/]+\/(info\/refs|git-upload-pack|git-receive-pack)$/.test(path);
}

function indexOfDoubleNewline(bytes: Uint8Array): { headerEnd: number; bodyStart: number } | null {
  for (let i = 0; i < bytes.length - 1; i++) {
    if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) {
      return { headerEnd: i, bodyStart: i + 4 };
    }
    if (bytes[i] === 10 && bytes[i + 1] === 10) return { headerEnd: i, bodyStart: i + 2 };
  }
  return null;
}

export async function handleSmartHttp(ctx: RequestContext): Promise<Response> {
  const m = SMART_PATH.exec(ctx.path);
  if (!m) throw new ApiError(404, 'Not Found');
  const [, owner, name, endpoint] = m;
  const repo = ctx.model.repo(owner, name);
  ctx.route = `git:${endpoint}`;

  const service = endpoint === 'info/refs' ? ctx.url.searchParams.get('service') : endpoint;
  const isPush = service === 'git-receive-pack';
  ctx.route = `git:${service}${endpoint === 'info/refs' ? ':advertise' : ''}`;

  if (isPush) {
    if (!ctx.token) {
      return new Response('Authentication required', {
        status: 401,
        headers: { 'WWW-Authenticate': 'Basic realm="GitHub"' },
      });
    }
    if (!ctx.model.can(ctx.token, 'contents', 'write')) {
      return new Response(
        `remote: Permission to ${repo.full}.git denied to ${ctx.token.actor.login}.\n`,
        { status: 403 },
      );
    }
  }

  const body = new Uint8Array(await ctx.req.arrayBuffer());
  const receiving = isPush && endpoint !== 'info/refs';
  if (receiving) {
    const rejection = judgePush(ctx.model, repo, ctx, body);
    if (rejection) return rejection;
  }
  const before = receiving ? await repo.git.refs() : null;

  const env: Record<string, string> = {
    ...windowsEnv(),
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '/tmp',
    GIT_PROJECT_ROOT: ctx.model.root,
    GIT_HTTP_EXPORT_ALL: '1',
    GIT_CONFIG_NOSYSTEM: '1',
    REQUEST_METHOD: ctx.method,
    PATH_INFO: `/${owner}/${name}.git/${endpoint}`,
    QUERY_STRING: ctx.url.search.replace(/^\?/, ''),
    CONTENT_TYPE: ctx.req.headers.get('content-type') ?? '',
    CONTENT_LENGTH: String(body.length),
    REMOTE_ADDR: '127.0.0.1',
    REMOTE_USER: ctx.token?.actor.login ?? '',
  };
  const encoding = ctx.req.headers.get('content-encoding');
  if (encoding) env.HTTP_CONTENT_ENCODING = encoding;
  const protocol = ctx.req.headers.get('git-protocol');
  if (protocol) env.HTTP_GIT_PROTOCOL = protocol;

  const out = await runProcess('git', ['http-backend'], { env, clearEnv: true, stdin: body });

  const split = indexOfDoubleNewline(out.stdout);
  if (!split) {
    const err = new TextDecoder().decode(out.stderr);
    throw new ApiError(500, `git http-backend produced no headers: ${err}`);
  }
  const headerText = new TextDecoder().decode(out.stdout.subarray(0, split.headerEnd));
  const headers = new Headers();
  let status = 200;
  for (const line of headerText.split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i < 0) continue;
    const key = line.slice(0, i).trim();
    const value = line.slice(i + 1).trim();
    if (key.toLowerCase() === 'status') status = parseInt(value, 10);
    else headers.set(key, value);
  }

  if (before) {
    const after = await repo.git.refs();
    const names = new Set([...before.keys(), ...after.keys()]);
    for (const ref of [...names].sort()) {
      const oldSha = before.get(ref) ?? null;
      const newSha = after.get(ref) ?? null;
      if (oldSha === newSha) continue;
      if (!ref.startsWith('refs/heads/') && !ref.startsWith('refs/tags/')) continue;
      await ctx.model.refChanged(repo, ref, oldSha, newSha, ctx.cause);
    }
  }

  return new Response(out.stdout.subarray(split.bodyStart), { status, headers });
}

// --- rulesets on pushes ---

/** A push request: its ref updates and the capabilities the client asked for. */
interface PushRequest {
  updates: RefUpdate[];
  capabilities: Set<string>;
}

/**
 * GitHub's answer to a push whose ref updates break a ruleset, or null when
 * they break none and git may receive it.
 */
function judgePush(
  model: Model,
  repo: Repo,
  ctx: RequestContext,
  body: Uint8Array,
): Response | null {
  const gzipped = ctx.req.headers.get('content-encoding') === 'gzip';
  const push = parsePushRequest(gzipped ? gunzipSync(body) : body);
  const violations = model.pushViolations(repo, ctx.cause, push.updates);
  if (violations.length === 0) return null;
  return rejectPush(push, violations);
}

const decoder = new TextDecoder();
const encoder = new TextEncoder();

/**
 * The ref updates at the start of a git-receive-pack request
 * (gitprotocol-pack: "Reference Update Request"): optional "shallow" lines,
 * then one pkt-line per ref, "<old> <new> <ref>", the first followed by NUL
 * and the capabilities, then a flush-pkt. The pack follows; it is not read.
 */
function parsePushRequest(body: Uint8Array): PushRequest {
  const malformed = (why: string): ApiError =>
    new ApiError(400, `Malformed git-receive-pack request: ${why}`);
  const updates: RefUpdate[] = [];
  let capabilities = new Set<string>();
  let pos = 0;
  for (;;) {
    const header = decoder.decode(body.subarray(pos, pos + 4));
    if (!/^[0-9a-f]{4}$/.test(header)) throw malformed(`"${header}" is not a pkt-line length`);
    const length = parseInt(header, 16);
    if (length === 0) break; // flush-pkt: the end of the ref updates
    if (length < 4 || pos + length > body.length) {
      throw malformed(`a pkt-line of ${length} bytes at ${pos} does not fit`);
    }
    let line = decoder.decode(body.subarray(pos + 4, pos + length));
    pos += length;
    if (line.endsWith('\n')) line = line.slice(0, -1);
    if (line.startsWith('shallow ')) continue;
    if (line.startsWith('push-cert')) {
      throw new ApiError(501, 'Signed pushes (push certificates) are not simulated');
    }
    const nul = line.indexOf('\0');
    if (nul !== -1) {
      capabilities = new Set(line.slice(nul + 1).split(' ').filter((c) => c !== ''));
      line = line.slice(0, nul);
    }
    const [oldSha, newSha, ref, ...rest] = line.split(' ');
    if (ref === undefined || rest.length > 0) throw malformed(`"${line}" is not a ref update`);
    const sha = (id: string): string | null => /^0+$/.test(id) ? null : id;
    updates.push({ ref, oldSha: sha(oldSha), newSha: sha(newSha) });
  }
  return { updates, capabilities };
}

/** Why git push says a ref was rejected, as GitHub words it. */
const RULE_VIOLATION_REASON = 'push declined due to repository rule violations';

/**
 * GitHub's rejection of a push that breaks a ruleset: a "GH013" message per
 * ref, which git prints after "remote:", and every ref update rejected. The
 * push is all or nothing, as a pre-receive check is in git.
 */
function rejectPush(
  push: PushRequest,
  violations: Array<RuleViolation & RefUpdate>,
): Response {
  // report-status (gitprotocol-pack: "Report Status"): the pack is not unpacked at all.
  let report = pktLine('unpack ok\n');
  for (const update of push.updates) {
    report += pktLine(`ng ${update.ref} ${RULE_VIOLATION_REASON}\n`);
  }
  report += '0000';

  const message = violations
    .map((v) => `error: GH013: Repository rule violations found for ${v.ref}.\n- ${v.message}\n`)
    .join('\n');

  const reportStatus = push.capabilities.has('report-status') ||
    push.capabilities.has('report-status-v2');
  const chunks: Uint8Array[] = [];
  if (push.capabilities.has('side-band-64k') || push.capabilities.has('side-band')) {
    // Packets of at most 65520 bytes with side-band-64k, 1000 with side-band.
    const max = push.capabilities.has('side-band-64k') ? 65520 : 1000;
    chunks.push(...sideBand(2, encoder.encode(message), max));
    if (reportStatus) chunks.push(...sideBand(1, encoder.encode(report), max));
    chunks.push(encoder.encode('0000'));
  } else if (reportStatus) {
    chunks.push(encoder.encode(report));
  }
  return new Response(concatBytes(chunks), {
    status: 200,
    headers: {
      'content-type': 'application/x-git-receive-pack-result',
      'cache-control': 'no-cache, max-age=0, must-revalidate',
    },
  });
}

/** A pkt-line holding `text`, which is ASCII here. */
function pktLine(text: string): string {
  return (text.length + 4).toString(16).padStart(4, '0') + text;
}

/** `data` on side-band channel `band` (1: data, 2: messages), in packets of at most `max` bytes. */
function sideBand(band: 1 | 2, data: Uint8Array, max: number): Uint8Array[] {
  const packets: Uint8Array[] = [];
  const room = max - 5; // the length and the band byte
  for (let start = 0; start < data.length; start += room) {
    const part = data.subarray(start, start + room);
    const packet = new Uint8Array(part.length + 5);
    packet.set(encoder.encode((part.length + 5).toString(16).padStart(4, '0')));
    packet[4] = band;
    packet.set(part, 5);
    packets.push(packet);
  }
  return packets;
}

function concatBytes(chunks: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/**
 * On Windows, the variables a program needs to start at all, which an
 * environment built from nothing lacks. None elsewhere.
 */
function windowsEnv(): Record<string, string> {
  if (process.platform !== 'win32') return {};
  const env: Record<string, string> = {};
  for (const name of ['SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP']) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}
