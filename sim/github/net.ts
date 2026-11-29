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
 */

export interface TlsEndpoint {
  /** Host names the certificate is for. CONNECT is accepted for these, port 443. */
  hosts: string[];
  cert: string;
  key: string;
}

const CONNECT = new TextEncoder().encode('CONNECT ');
const HEAD_LIMIT = 16 * 1024;

export class Network {
  private listener: Deno.Listener | null = null;
  private tlsListener: Deno.TlsListener | null = null;
  private tlsPort = 0;
  /** upstream local port → client connection */
  private clients = new Map<number, Deno.Conn>();
  private open = new Set<Deno.Conn>();
  port = 0;
  /** Refuse service: connections are closed immediately. */
  down = false;
  /** Accept connections and never forward anything. */
  blackhole = false;
  /** Delay added to every chunk sent to the client. */
  latencyMs = 0;
  /** Called with `host:port` when a client asks to CONNECT to a host the simulator is not. */
  onRefusedConnect: (target: string) => void = () => {};

  constructor(private upstreamPort: number, private tls: TlsEndpoint | null = null) {}

  start(): void {
    this.listener = Deno.listen({ hostname: '127.0.0.1', port: 0 });
    this.port = (this.listener.addr as Deno.NetAddr).port;
    if (this.tls) {
      // Reached only through a CONNECT tunnel from the main port.
      this.tlsListener = Deno.listenTls({
        hostname: '127.0.0.1',
        port: 0,
        cert: this.tls.cert,
        key: this.tls.key,
      });
      this.tlsPort = (this.tlsListener.addr as Deno.NetAddr).port;
      this.acceptLoop(this.tlsListener, (conn) => this.forward(conn, null));
    }
    this.acceptLoop(this.listener, (conn) => this.serve(conn));
  }

  private async acceptLoop(
    listener: Deno.Listener,
    handle: (conn: Deno.Conn) => Promise<void>,
  ): Promise<void> {
    while (true) {
      let conn: Deno.Conn;
      try {
        conn = await listener.accept();
      } catch {
        return; // listener closed
      }
      this.open.add(conn);
      handle(conn).catch(() => this.closeQuietly(conn));
    }
  }

  private async serve(client: Deno.Conn): Promise<void> {
    if (this.down) {
      this.closeQuietly(client);
      return;
    }
    if (this.blackhole) return; // keep the socket open, say nothing
    // Enough of the request to tell a CONNECT from a plain HTTP request.
    let head: Uint8Array = new Uint8Array(0);
    while (head.length < CONNECT.length && agree(head, CONNECT)) {
      const chunk = await readChunk(client);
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
  private async forward(client: Deno.Conn, first: Uint8Array | null): Promise<void> {
    let upstream: Deno.TcpConn;
    try {
      upstream = await Deno.connect({ hostname: '127.0.0.1', port: this.upstreamPort });
    } catch {
      this.closeQuietly(client);
      return;
    }
    this.open.add(upstream);
    const key = (upstream.localAddr as Deno.NetAddr).port;
    this.clients.set(key, client);
    if (first && !(await writeAll(upstream, first))) {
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
  private async tunnel(client: Deno.Conn, head: Uint8Array): Promise<void> {
    let end = indexOfHeadEnd(head);
    while (end < 0 && head.length < HEAD_LIMIT) {
      const chunk = await readChunk(client);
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
      await writeAll(
        client,
        new TextEncoder().encode(
          'HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\n' +
            `content-length: ${text.length}\r\nconnection: close\r\n\r\n${text}`,
        ),
      );
      this.closeQuietly(client);
      return;
    }
    let inner: Deno.TcpConn;
    try {
      inner = await Deno.connect({ hostname: '127.0.0.1', port: this.tlsPort });
    } catch {
      this.closeQuietly(client);
      return;
    }
    this.open.add(inner);
    const established = new TextEncoder().encode('HTTP/1.1 200 Connection established\r\n\r\n');
    const rest = head.subarray(end + 4);
    if (!(await writeAll(client, established)) || !(await writeAll(inner, rest))) {
      this.closeQuietly(client);
      this.closeQuietly(inner);
      return;
    }
    // Latency is added on the decrypted side, by forward().
    await Promise.race([this.pump(client, inner, false), this.pump(inner, client, false)]);
    this.closeQuietly(client);
    this.closeQuietly(inner);
  }

  private async pump(from: Deno.Conn, to: Deno.Conn, delayed: boolean): Promise<void> {
    const buf = new Uint8Array(64 * 1024);
    try {
      while (true) {
        const n = await from.read(buf);
        if (n === null) return;
        if (delayed && this.latencyMs > 0) {
          await new Promise((r) => setTimeout(r, this.latencyMs));
        }
        let written = 0;
        while (written < n) written += await to.write(buf.subarray(written, n));
      }
    } catch {
      // either side went away
    }
  }

  /** Abort the client connection whose request the HTTP server sees from `upstreamPort`. */
  kill(upstreamPort: number): void {
    const client = this.clients.get(upstreamPort);
    if (client) this.closeQuietly(client);
  }

  private closeQuietly(conn: Deno.Conn): void {
    this.open.delete(conn);
    try {
      conn.close();
    } catch {
      // already closed
    }
  }

  close(): void {
    for (const listener of [this.listener, this.tlsListener]) {
      try {
        listener?.close();
      } catch {
        // already closed
      }
    }
    for (const conn of [...this.open]) this.closeQuietly(conn);
  }
}

async function readChunk(conn: Deno.Conn): Promise<Uint8Array | null> {
  const buf = new Uint8Array(64 * 1024);
  try {
    const n = await conn.read(buf);
    return n === null ? null : buf.slice(0, n);
  } catch {
    return null;
  }
}

async function writeAll(conn: Deno.Conn, bytes: Uint8Array): Promise<boolean> {
  try {
    let written = 0;
    while (written < bytes.length) written += await conn.write(bytes.subarray(written));
    return true;
  } catch {
    return false;
  }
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
