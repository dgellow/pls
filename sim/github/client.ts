/**
 * Requests to https URLs through an HTTPS proxy whose certificate authority
 * is trusted for them: how tests reach the simulator as api.github.com, the
 * way the processes they start do with `endpoints('github.com').env`.
 *
 * Node's fetch takes neither a proxy nor a certificate authority per request,
 * so the tunnel is made here: CONNECT to the proxy (node:net), TLS through it
 * (node:tls), and the request over that (node:http).
 */

import { request } from 'node:http';
import { connect } from 'node:net';
import { connect as connectTls, type TLSSocket } from 'node:tls';

export interface RequestInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}

export class ProxyClient {
  private proxy: URL;
  private ca: string;

  /** `proxy` is the proxy's http:// URL; `ca` the PEM certificate authority to trust. */
  constructor(proxy: string, ca: string) {
    this.proxy = new URL(proxy);
    this.ca = ca;
  }

  /**
   * Send one request on a connection of its own. Rejects when the proxy refuses
   * the host, or the connection fails before the response is complete.
   */
  async fetch(url: string, init: RequestInit = {}): Promise<Response> {
    const target = new URL(url);
    if (target.protocol !== 'https:') {
      throw new Error(`ProxyClient sends https requests only, not ${url}`);
    }
    const port = Number(target.port || 443);
    const socket = await this.tunnel(target.hostname, port);
    return await new Promise<Response>((resolve, reject) => {
      const body = init.body === undefined ? undefined : new TextEncoder().encode(init.body);
      const req = request({
        host: target.hostname,
        port,
        method: init.method ?? 'GET',
        path: target.pathname + target.search,
        headers: {
          ...init.headers,
          // Without the port: node:http would add 443, the default port of https, not http.
          host: target.host,
          ...(body === undefined ? {} : { 'content-length': String(body.length) }),
          connection: 'close',
        },
        createConnection: () => socket,
      });
      req.on('error', reject);
      req.on('response', (res) => {
        const chunks: Uint8Array[] = [];
        res.on('data', (chunk: Uint8Array) => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => {
          const headers = new Headers();
          for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) {
            headers.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
          }
          const status = res.statusCode ?? 0;
          const bodyless = status === 204 || status === 304;
          resolve(new Response(bodyless ? null : concat(chunks), { status, headers }));
          socket.destroy();
        });
      });
      req.end(body);
    });
  }

  /** A TLS connection to host:port through the proxy. */
  private tunnel(host: string, port: number): Promise<TLSSocket> {
    return new Promise((resolve, reject) => {
      const raw = connect({ host: this.proxy.hostname, port: Number(this.proxy.port || 80) });
      raw.on('error', reject);
      raw.once('connect', () => {
        raw.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`);
      });
      let head = '';
      const onData = (chunk: Uint8Array) => {
        head += new TextDecoder('latin1').decode(chunk);
        const end = head.indexOf('\r\n\r\n');
        if (end < 0) return;
        raw.off('data', onData);
        raw.pause();
        const statusLine = head.slice(0, head.indexOf('\r\n'));
        if (!/^HTTP\/1\.[01] 200 /.test(statusLine)) {
          raw.destroy();
          reject(new Error(`${this.proxy.origin} refused CONNECT ${host}:${port}: ${statusLine}`));
          return;
        }
        const tls = connectTls({ socket: raw, servername: host, ca: this.ca });
        tls.once('secureConnect', () => {
          tls.off('error', reject);
          resolve(tls);
        });
        tls.on('error', reject);
      };
      raw.on('data', onData);
      raw.on('close', () => reject(new Error(`${this.proxy.origin} closed the connection`)));
    });
  }
}

function concat(chunks: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}
