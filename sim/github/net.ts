/**
 * Network layer in front of the simulated GitHub server.
 *
 * A TCP proxy between clients and the HTTP server, so scenarios can produce
 * transport failures that an HTTP handler cannot: a connection closed with no
 * response, a host that accepts connections and never answers, a host that is
 * down, and added latency.
 *
 * The same port is also an HTTPS proxy for github.com and api.github.com. Some
 * tools hard-code those hosts, or derive the API host from a github.com remote,
 * and set no base URL. Such a tool is started with HTTPS_PROXY pointing here:
 * its `CONNECT api.github.com:443` is answered by a TLS server with a
 * certificate for those hosts (tls.ts), and the decrypted requests go to the
 * simulated GitHub like any other. CONNECT to any other host is refused and
 * reported, so nothing reaches the real host.
 *
 * Written against node:net and node:tls, which Node and Deno both provide.
 */

import { connect, createServer, type Server, type Socket } from 'node:net';
import { createServer as createTlsServer, type TLSSocket } from 'node:tls';

export interface TlsEndpoint {
  /** Host names the certificate is for. CONNECT is accepted for these, port 443. */
  hosts: string[];
  cert: string;
  key: string;
}

const CONNECT = new TextEncoder().encode('CONNECT ');
const HEAD_LIMIT = 16 * 1024;

/**
 * A socket read one chunk at a time and written with the write awaited, as
 * the relay below works. node:net delivers data as events; this turns them
 * back into reads.
 */
class Conn {
  readonly socket: Socket;
  private finished = false;
  private wake: (() => void) | null = null;

  constructor(socket: Socket) {
    this.socket = socket;
    const finish = () => {
      this.finished = true;
      this.notify();
    };
    socket.on('readable', () => this.notify());
    socket.on('end', finish);
    socket.on('close', finish);
    // An error ends the connection: reads return null and writes false.
    socket.on('error', finish);
  }

  private notify(): void {
    const wake = this.wake;
    this.wake = null;
    wake?.();
  }

  /** The next bytes from the peer; null once it closed the connection or it failed. */
  async read(): Promise<Uint8Array | null> {
    while (true) {
      const chunk: Uint8Array | null = this.socket.read();
      if (chunk !== null) return chunk;
      if (this.finished || this.socket.destroyed) return null;
      await new Promise<void>((resolve) => (this.wake = resolve));
    }
  }

  /** Write all of `bytes`, resolving once they are handed to the system; false when that failed. */
  write(bytes: Uint8Array): Promise<boolean> {
    return new Promise((resolve) => {
      if (this.socket.destroyed || !this.socket.writable) {
        resolve(false);
        return;
      }
      const closed = () => resolve(false);
      this.socket.once('close', closed);
      this.socket.write(bytes, (error) => {
        this.socket.off('close', closed);
        resolve(!error);
      });
    });
  }

  close(): void {
    this.socket.destroy();
  }
}

export class Network {
  private listener: Server | null = null;
  private tlsListener: Server | null = null;
  private tlsPort = 0;
  /** upstream local port → client connection */
  private clients = new Map<number, Conn>();
  private open = new Set<Conn>();
  private upstreamPort: number;
  private tls: TlsEndpoint | null;
  port = 0;
  /** Refuse service: connections are closed immediately. */
  down = false;
  /** Accept connections and never forward anything. */
  blackhole = false;
  /** Delay added to every chunk sent to the client. */
  latencyMs = 0;
  /** Called with `host:port` when a client asks to CONNECT to a host the simulator is not. */
  onRefusedConnect: (target: string) => void = () => {};

  constructor(upstreamPort: number, tls: TlsEndpoint | null = null) {
    this.upstreamPort = upstreamPort;
    this.tls = tls;
  }

  async start(): Promise<void> {
    this.listener = createServer((socket) => this.accept(socket, (conn) => this.serve(conn)));
    this.port = await listenLocal(this.listener);
    if (this.tls) {
      // Reached only through a CONNECT tunnel from the main port.
      this.tlsListener = createTlsServer({ cert: this.tls.cert, key: this.tls.key });
      this.tlsListener.on(
        'secureConnection',
        (socket: TLSSocket) => this.accept(socket, (conn) => this.forward(conn, null)),
      );
      this.tlsPort = await listenLocal(this.tlsListener);
    }
  }

  private accept(socket: Socket, handle: (conn: Conn) => Promise<void>): void {
    const conn = new Conn(socket);
    this.open.add(conn);
    handle(conn).catch(() => this.closeQuietly(conn));
  }

  private async serve(client: Conn): Promise<void> {
    if (this.down) {
      this.closeQuietly(client);
      return;
    }
    if (this.blackhole) return; // keep the socket open, say nothing
    // Enough of the request to tell a CONNECT from a plain HTTP request.
    let head: Uint8Array = new Uint8Array(0);
    while (head.length < CONNECT.length && agree(head, CONNECT)) {
      const chunk = await client.read();
      if (chunk === null) break;
      head = concat(head, chunk);
    }
    if (head.length === 0) {
      this.closeQuietly(client);
      return;
    }
    if (agree(head, CONNECT)) await this.tunnel(client, head);
    else await this.forward(client, head);
  }

  /** Relay a client connection to the HTTP server, `first` being bytes already read from it. */
  private async forward(client: Conn, first: Uint8Array | null): Promise<void> {
    const upstream = await dial(this.upstreamPort);
    if (upstream === null) {
      this.closeQuietly(client);
      return;
    }
    this.open.add(upstream);
    const key = upstream.socket.localPort ?? 0;
    this.clients.set(key, client);
    if (first && !(await upstream.write(first))) {
      this.closeQuietly(client);
      this.closeQuietly(upstream);
      this.clients.delete(key);
      return;
    }
    const toUpstream = this.pump(client, upstream, false);
    const toClient = this.pump(upstream, client, true);
    await Promise.race([toUpstream, toClient]);
    this.closeQuietly(client);
    this.closeQuietly(upstream);
    this.clients.delete(key);
  }

  /** Answer an HTTPS proxy request: tunnel to the TLS server, or refuse. */
  private async tunnel(client: Conn, head: Uint8Array): Promise<void> {
    let end = indexOfHeadEnd(head);
    while (end < 0 && head.length < HEAD_LIMIT) {
      const chunk = await client.read();
      if (chunk === null) break;
      head = concat(head, chunk);
      end = indexOfHeadEnd(head);
    }
    if (end < 0) {
      this.closeQuietly(client);
      return;
    }
    const requestLine = new TextDecoder().decode(head.subarray(0, end)).split('\r\n')[0];
    const target = requestLine.split(' ')[1] ?? '';
    const colon = target.lastIndexOf(':');
    const host = target.slice(0, colon).toLowerCase();
    const port = target.slice(colon + 1);
    if (!this.tls || !this.tls.hosts.includes(host) || port !== '443') {
      this.onRefusedConnect(target);
      const text = `The release simulator answers only for ${
        this.tls?.hosts.join(' and ') ?? 'no host'
      } on port 443. Nothing was sent to ${target}.\n`;
      await client.write(
        new TextEncoder().encode(
          'HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\n' +
            `content-length: ${text.length}\r\nconnection: close\r\n\r\n${text}`,
        ),
      );
      this.closeQuietly(client);
      return;
    }
    const inner = await dial(this.tlsPort);
    if (inner === null) {
      this.closeQuietly(client);
      return;
    }
    this.open.add(inner);
    const established = new TextEncoder().encode('HTTP/1.1 200 Connection established\r\n\r\n');
    const rest = head.subarray(end + 4);
    if (!(await client.write(established)) || !(await inner.write(rest))) {
      this.closeQuietly(client);
      this.closeQuietly(inner);
      return;
    }
    // Latency is added on the decrypted side, by forward().
    await Promise.race([this.pump(client, inner, false), this.pump(inner, client, false)]);
    this.closeQuietly(client);
    this.closeQuietly(inner);
  }

  private async pump(from: Conn, to: Conn, delayed: boolean): Promise<void> {
    while (true) {
      const chunk = await from.read();
      if (chunk === null) return;
      if (delayed && this.latencyMs > 0) {
        await new Promise((r) => setTimeout(r, this.latencyMs));
      }
      // false: the other side went away
      if (!(await to.write(chunk))) return;
    }
  }

  /** Abort the client connection whose request the HTTP server sees from `upstreamPort`. */
  kill(upstreamPort: number): void {
    const client = this.clients.get(upstreamPort);
    if (client) this.closeQuietly(client);
  }

  private closeQuietly(conn: Conn): void {
    this.open.delete(conn);
    conn.close();
  }

  close(): void {
    for (const listener of [this.listener, this.tlsListener]) listener?.close();
    // Deleting the entry being visited does not disturb a Set's iteration.
    for (const conn of this.open) this.closeQuietly(conn);
  }
}

/** Listen on a free port of 127.0.0.1 and return the port. */
export function listenLocal(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error(`sim: a server on 127.0.0.1 reports the address ${address}`));
      } else {
        resolve(address.port);
      }
    });
  });
}

/** A connection to a port of 127.0.0.1; null when it cannot be made. */
function dial(port: number): Promise<Conn | null> {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port });
    const failed = () => resolve(null);
    socket.on('error', failed);
    socket.once('connect', () => {
      socket.off('error', failed);
      resolve(new Conn(socket));
    });
  });
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

/** Whether `a` and `b` have the same bytes up to the length of the shorter one. */
function agree(a: Uint8Array, b: Uint8Array): boolean {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return false;
  return true;
}

function indexOfHeadEnd(bytes: Uint8Array): number {
  for (let i = 0; i + 3 < bytes.length; i++) {
    if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) {
      return i;
    }
  }
  return -1;
}
