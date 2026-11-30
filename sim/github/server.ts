/**
 * Simulated github.com: one HTTP server for the REST API, the GraphQL API and
 * git smart HTTP, all backed by the same bare repositories.
 *
 * Besides routing, this layer provides what scenarios need to observe and
 * disturb traffic: a log of every call, fault injection, barriers that hold a
 * request until the scenario releases it, and per-token rate limits.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiError, type Cause, Model, type Token } from './model.ts';
import { handleRest } from './rest.ts';
import { handleGraphql } from './graphql.ts';
import { handleSmartHttp, isSmartHttpPath } from './smart_http.ts';
import { listenLocal, Network } from './net.ts';
import { makeTlsIdentity } from './tls.ts';

/** Hosts the simulator also answers for over HTTPS, through its proxy (net.ts). */
export const GITHUB_HOSTS = ['github.com', 'api.github.com'];

/**
 * Where a process finds GitHub, and the environment it needs to get there.
 *
 * - `simulator`: at the simulator's own address. GITHUB_API_URL and the other
 *   variables Actions sets point there.
 * - `github.com`: at https://github.com and https://api.github.com, for tools
 *   that hard-code those hosts or derive the API host from a github.com remote.
 *   HTTPS_PROXY sends their requests to the simulator, and the simulator's
 *   certificate authority is trusted for them.
 */
export type HostMode = 'simulator' | 'github.com';

export interface Endpoints {
  /** GITHUB_SERVER_URL */
  server: string;
  /** GITHUB_API_URL */
  api: string;
  /** GITHUB_GRAPHQL_URL */
  graphql: string;
  /** Remote URL of a repository, as actions/checkout sets it. */
  remote(owner: string, repo: string): string;
  /** Environment a process needs to reach the URLs above. */
  env: Record<string, string>;
}

export interface CallRecord {
  seq: number;
  at: number;
  method: string;
  path: string;
  /** REST route pattern or GraphQL operation, for grouping. */
  route: string;
  kind: 'rest' | 'graphql' | 'git';
  tokenKind: string;
  runId: string | null;
  status: number;
  ms: number;
  fault: string | null;
  unimplemented: boolean;
}

export type FaultAction =
  | { type: 'status'; status: number; body?: unknown; headers?: Record<string, string> }
  /** Close the connection without a response. */
  | { type: 'reset' }
  /** Never answer (until the server shuts down). */
  | { type: 'hang' }
  /** Add latency, then proceed normally. */
  | { type: 'delay'; ms: number }
  /** Apply the request, then lose the response. */
  | { type: 'lost-response' };

export interface Fault {
  name: string;
  method?: string;
  path?: RegExp;
  kind?: 'rest' | 'graphql' | 'git';
  runId?: string;
  /** Only calls made with a workflow run's token (not people pushing or the web UI). */
  fromRun?: boolean;
  /** Arbitrary predicate, combined with the fields above. */
  match?: (
    call: { kind: 'rest' | 'graphql' | 'git'; method: string; path: string; search: string },
  ) => boolean;
  /** Skip this many matching calls first. */
  skip?: number;
  /** Apply to this many calls, then expire. Default 1. Infinity for permanent. */
  times?: number;
  action: FaultAction;
  /** Filled in by the server. */
  hits?: number;
}

interface Barrier {
  match: (req: { method: string; path: string; runId: string | null }) => boolean;
  reached: () => void;
  release: Promise<void>;
  used: boolean;
}

export interface RequestContext {
  model: Model;
  req: Request;
  url: URL;
  method: string;
  /** Path with any /api/v3 prefix removed. */
  path: string;
  token: Token | null;
  cause: Cause;
  /** Base of API URLs in responses: the simulator, or https://api.github.com when asked there. */
  baseUrl: string;
  /** Base of web URLs (html_url and the like): the simulator, or https://github.com. */
  webUrl: string;
  /** Set by handlers so the call log can group by route. */
  route: string;
  unimplemented: boolean;
}

export class GitHubSim {
  readonly model: Model;
  calls: CallRecord[] = [];
  faults: Fault[] = [];
  private barriers: Barrier[] = [];
  private server: Server | null = null;
  /** Transport faults: see net.ts. */
  net: Network = new Network(0);
  private seq = 0;
  private hung: Array<() => void> = [];
  /** Requests being handled, which close() lets finish. */
  private inFlight = new Set<Promise<Response>>();
  port = 0;
  /** File holding the certificate authority of the simulator's github.com certificate. */
  caFile = '';
  /** Remaining requests per token value. Absent means unlimited. */
  rateRemaining = new Map<string, number>();
  /**
   * When set, every token a workflow run uses (its GITHUB_TOKEN, its copy of a PAT secret)
   * gets this many API requests.
   */
  rateBudgetPerRun: number | null = null;

  constructor(root: string) {
    this.model = new Model(root);
  }

  static async start(): Promise<GitHubSim> {
    const root = await mkdtemp(join(tmpdir(), 'pls-sim-github-'));
    const sim = new GitHubSim(root);
    const tls = await makeTlsIdentity(GITHUB_HOSTS);
    sim.caFile = join(root, 'ca.pem');
    await writeFile(sim.caFile, tls.caPem);
    // No time limits of the server's own: a request held by a barrier or a hang
    // fault waits until the scenario lets it go, and idle connections stay open
    // until the client closes them.
    sim.server = createServer(
      { requestTimeout: 0, requireHostHeader: false },
      (req, res) =>
        sim.serve(req, res).catch((e) => {
          console.error('sim: internal error', req.method, req.url, e);
          res.destroy();
        }),
    );
    sim.server.keepAliveTimeout = 0;
    sim.net = new Network(await listenLocal(sim.server), {
      hosts: GITHUB_HOSTS,
      cert: tls.certPem,
      key: tls.keyPem,
    });
    sim.net.onRefusedConnect = (target) => sim.recordRefusedConnect(target);
    await sim.net.start();
    sim.port = sim.net.port;
    sim.model.baseUrl = sim.url;
    return sim;
  }

  endpoints(mode: HostMode): Endpoints {
    if (mode === 'simulator') {
      return {
        server: this.url,
        api: this.url,
        graphql: `${this.url}/graphql`,
        remote: (owner, repo) => this.gitUrl(owner, repo),
        env: {},
      };
    }
    return {
      server: 'https://github.com',
      api: 'https://api.github.com',
      graphql: 'https://api.github.com/graphql',
      remote: (owner, repo) => `https://github.com/${owner}/${repo}`,
      env: {
        HTTPS_PROXY: this.url,
        https_proxy: this.url,
        // Go, rustls-native-certs and OpenSSL's default paths; git; the curl program;
        // Deno; Node.
        SSL_CERT_FILE: this.caFile,
        GIT_SSL_CAINFO: this.caFile,
        CURL_CA_BUNDLE: this.caFile,
        DENO_CERT: this.caFile,
        NODE_EXTRA_CA_CERTS: this.caFile,
      },
    };
  }

  /** A process asked the proxy for a host the simulator is not: reported as a gap. */
  private recordRefusedConnect(target: string): void {
    this.calls.push({
      seq: ++this.seq,
      at: Date.now(),
      method: 'CONNECT',
      path: target,
      route: `CONNECT ${target} (not simulated)`,
      kind: 'rest',
      tokenKind: 'none',
      runId: null,
      status: 403,
      ms: 0,
      fault: null,
      unimplemented: true,
    });
  }

  /** Base URL for both the API and git remotes. */
  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  /**
   * Where tool processes are told the npm registry is. No registry is simulated:
   * a request here is recorded as a gap instead of reaching registry.npmjs.org.
   */
  get npmRegistryUrl(): string {
    return `${this.url}/npm-registry/`;
  }

  gitUrl(owner: string, repo: string): string {
    return `${this.url}/${owner}/${repo}.git`;
  }

  async close(): Promise<void> {
    this.net.close();
    for (const release of this.hung) release();
    const server = this.server;
    if (server) {
      // Stop taking connections, let the requests in progress finish, then close what is left.
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeIdleConnections();
      await Promise.allSettled([...this.inFlight]);
      server.closeAllConnections();
      await closed;
    }
    await rm(this.model.root, { recursive: true, force: true }).catch(() => {});
  }

  // --- disturbance controls ---

  fault(fault: Fault): Fault {
    fault.hits = 0;
    this.faults.push(fault);
    return fault;
  }

  clearFaults(): void {
    this.faults = [];
  }

  /**
   * Hold the first request matching `match` until release() is called.
   * `reached` resolves when a request is being held.
   */
  barrier(
    match: (req: { method: string; path: string; runId: string | null }) => boolean,
  ): { reached: Promise<void>; release: () => void } {
    let reachedResolve = () => {};
    let releaseResolve = () => {};
    const reached = new Promise<void>((r) => (reachedResolve = r));
    const release = new Promise<void>((r) => (releaseResolve = r));
    this.barriers.push({ match, reached: reachedResolve, release, used: false });
    return { reached, release: releaseResolve };
  }

  callsFor(runId: string): CallRecord[] {
    return this.calls.filter((c) => c.runId === runId);
  }

  // --- request handling ---

  private authenticate(req: Request): { token: Token | null; bad: boolean } {
    const header = req.headers.get('authorization');
    if (!header) return { token: null, bad: false };
    let value = '';
    const [scheme, rest] = header.split(/\s+/, 2);
    if (/^basic$/i.test(scheme)) {
      const decoded = atob(rest ?? '');
      value = decoded.slice(decoded.indexOf(':') + 1);
    } else {
      value = rest ?? '';
    }
    const token = this.model.tokens.get(value);
    if (!token || token.revoked) return { token: null, bad: true };
    return { token, bad: false };
  }

  private matchFault(
    kind: CallRecord['kind'],
    method: string,
    path: string,
    runId: string | null,
    search: string,
  ): Fault | null {
    for (const f of this.faults) {
      if (f.kind && f.kind !== kind) continue;
      if (f.method && f.method !== method) continue;
      if (f.path && !f.path.test(path)) continue;
      if (f.runId && f.runId !== runId) continue;
      if (f.fromRun && runId === null) continue;
      if (f.match && !f.match({ kind, method, path, search })) continue;
      f.hits = (f.hits ?? 0) + 1;
      const skip = f.skip ?? 0;
      const times = f.times ?? 1;
      if (f.hits <= skip) continue;
      if (f.hits > skip + times) continue;
      return f;
    }
    return null;
  }

  /**
   * Hands a request of node:http to handle() as a Request, and writes the
   * Response it gets back. `connPort` identifies the connection for net.kill().
   */
  private async serve(message: IncomingMessage, res: ServerResponse): Promise<void> {
    const connPort = message.socket.remotePort ?? 0;
    const headers = new Headers();
    for (let i = 0; i + 1 < message.rawHeaders.length; i += 2) {
      headers.append(message.rawHeaders[i], message.rawHeaders[i + 1]);
    }
    const method = message.method ?? 'GET';
    const target = message.url ?? '/';
    const origin = `http://${message.headers.host ?? `127.0.0.1:${this.port}`}`;
    const init: RequestInit & { duplex: 'half' } = {
      method,
      headers,
      // The body streams in as the handler reads it.
      body: method === 'GET' || method === 'HEAD' ? null : ReadableStream.from(message),
      duplex: 'half',
    };
    const req = new Request(target.startsWith('/') ? origin + target : target, init);

    const handled = this.handle(req, connPort);
    this.inFlight.add(handled);
    let response: Response;
    try {
      response = await handled;
    } catch (e) {
      console.error('sim: internal error', method, target, e);
      response = Response.json({ message: `sim internal error: ${e}` }, { status: 500 });
    } finally {
      this.inFlight.delete(handled);
    }
    const body = new Uint8Array(await response.arrayBuffer());
    // The connection is gone when a fault closed it, or the simulator is closing.
    if (res.destroyed || message.socket.destroyed) return;
    res.statusCode = response.status;
    for (const [name, value] of response.headers) res.setHeader(name, value);
    const bodyless = response.status === 204 || response.status === 304;
    if (!bodyless) res.setHeader('content-length', body.length);
    res.end(bodyless ? undefined : body);
  }

  private async handle(req: Request, connPort: number): Promise<Response> {
    const started = performance.now();
    const url = new URL(req.url);
    const method = req.method;
    const rawPath = url.pathname;
    const isGit = isSmartHttpPath(rawPath);
    const isGraphql = /^(\/api)?\/graphql$/.test(rawPath);
    const kind: CallRecord['kind'] = isGit ? 'git' : isGraphql ? 'graphql' : 'rest';
    const path = rawPath.replace(/^\/api\/v3/, '');
    const { token, bad } = this.authenticate(req);
    const runId = token?.runId ?? null;

    const record: CallRecord = {
      seq: ++this.seq,
      at: Date.now(),
      method,
      path: path + url.search,
      route: path,
      kind,
      tokenKind: token ? token.kind : (bad ? 'invalid' : 'none'),
      runId,
      status: 0,
      ms: 0,
      fault: null,
      unimplemented: false,
    };
    this.calls.push(record);
    const finish = (res: Response): Response => {
      record.status = res.status;
      record.ms = Math.round(performance.now() - started);
      return res;
    };

    for (const b of this.barriers) {
      if (!b.used && b.match({ method, path, runId })) {
        b.used = true;
        b.reached();
        await b.release;
      }
    }

    const fault = this.matchFault(kind, method, path, runId, url.search);
    if (fault) {
      record.fault = fault.name;
      const a = fault.action;
      if (a.type === 'status') {
        return finish(Response.json(a.body ?? { message: 'Server Error' }, {
          status: a.status,
          headers: a.headers,
        }));
      }
      if (a.type === 'reset') {
        record.status = -1;
        this.net.kill(connPort);
        return new Response(null, { status: 503 });
      }
      if (a.type === 'hang') {
        record.status = -2;
        await new Promise<void>((resolve) => this.hung.push(resolve));
        return new Response(null, { status: 503 });
      }
      if (a.type === 'delay') await new Promise((r) => setTimeout(r, a.ms));
    }

    if (bad) {
      return finish(Response.json({ message: 'Bad credentials' }, { status: 401 }));
    }

    const headers: Record<string, string> = {};
    if (token && !isGit) {
      if (
        token.runId !== undefined && this.rateBudgetPerRun !== null &&
        !this.rateRemaining.has(token.value)
      ) {
        this.rateRemaining.set(token.value, this.rateBudgetPerRun);
      }
      const remaining = this.rateRemaining.get(token.value);
      if (remaining !== undefined) {
        const reset = String(Math.floor(Date.now() / 1000) + 3600);
        if (remaining <= 0) {
          return finish(Response.json(
            { message: `API rate limit exceeded for ${token.kind} token.` },
            {
              status: 403,
              headers: {
                'x-ratelimit-limit': '5000',
                'x-ratelimit-remaining': '0',
                'x-ratelimit-reset': reset,
              },
            },
          ));
        }
        this.rateRemaining.set(token.value, remaining - 1);
        headers['x-ratelimit-limit'] = '5000';
        headers['x-ratelimit-remaining'] = String(remaining - 1);
        headers['x-ratelimit-reset'] = reset;
      }
    }

    // A request that came through the proxy for github.com gets github.com's URLs back.
    const viaGitHubHost = GITHUB_HOSTS.includes(req.headers.get('host') ?? '');
    const ctx: RequestContext = {
      model: this.model,
      req,
      url,
      method,
      path,
      token,
      cause: { actor: token?.actor ?? this.model.user('anonymous'), token },
      baseUrl: viaGitHubHost ? 'https://api.github.com' : this.url,
      webUrl: viaGitHubHost ? 'https://github.com' : this.url,
      route: path,
      unimplemented: false,
    };

    let res: Response;
    try {
      if (isGit) res = await handleSmartHttp(ctx);
      else if (isGraphql) res = await handleGraphql(ctx);
      else res = await handleRest(ctx);
    } catch (e) {
      if (e instanceof ApiError) {
        const body: Record<string, unknown> = {
          message: e.message,
          documentation_url: 'https://docs.github.com/rest',
        };
        if (e.errors) body.errors = e.errors;
        res = Response.json(body, { status: e.status, headers: e.headers });
      } else {
        console.error('sim: internal error', method, path, e);
        res = Response.json({ message: `sim internal error: ${e}` }, { status: 500 });
      }
    }
    record.route = ctx.route;
    record.unimplemented = ctx.unimplemented;
    for (const [k, v] of Object.entries(headers)) res.headers.set(k, v);

    if (fault?.action.type === 'lost-response') {
      record.status = -1;
      record.ms = Math.round(performance.now() - started);
      this.net.kill(connPort);
      return new Response(null, { status: 503 });
    }
    return finish(res);
  }
}
