/**
 * A certificate authority and a server certificate, made fresh for each
 * simulated GitHub, so that tools which only talk HTTPS to github.com and
 * api.github.com can be pointed at the simulator (see net.ts).
 *
 * The certificates are built with WebCrypto (ECDSA P-256) and a minimal DER
 * encoder: no key or certificate is committed, and no external program is
 * needed. Both are valid for two days.
 */

import type { webcrypto } from 'node:crypto';

export interface TlsIdentity {
  /** PEM of the authority. Clients trust it through SSL_CERT_FILE and the like. */
  caPem: string;
  /** PEM of the server certificate, for the given host names. */
  certPem: string;
  /** PEM (PKCS #8) of the server certificate's private key. */
  keyPem: string;
}

// --- DER ---

function len(n: number): number[] {
  if (n < 0x80) return [n];
  const bytes: number[] = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff);
  return [0x80 | bytes.length, ...bytes];
}

function tlv(tag: number, ...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const body = concat(...parts);
  return concat(new Uint8Array([tag, ...len(body.length)]), body);
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

const seq = (...parts: Uint8Array[]) => tlv(0x30, ...parts);
const set = (...parts: Uint8Array[]) => tlv(0x31, ...parts);
const octets = (bytes: Uint8Array) => tlv(0x04, bytes);
const utf8 = (text: string) => tlv(0x0c, new TextEncoder().encode(text));
const bool = (value: boolean) => tlv(0x01, new Uint8Array([value ? 0xff : 0]));
const explicit = (n: number, inner: Uint8Array) => tlv(0xa0 + n, inner);

/** Unsigned big-endian integer, minimally encoded. */
function integer(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start++;
  const trimmed = bytes.subarray(start);
  return tlv(0x02, trimmed[0] & 0x80 ? concat(new Uint8Array([0]), trimmed) : trimmed);
}

function bits(bytes: Uint8Array, unused = 0): Uint8Array<ArrayBuffer> {
  return tlv(0x03, new Uint8Array([unused]), bytes);
}

function oid(dotted: string): Uint8Array<ArrayBuffer> {
  const [a, b, ...rest] = dotted.split('.').map(Number);
  const out = [40 * a + b];
  for (const arc of rest) {
    const chunk = [arc & 0x7f];
    for (let v = Math.floor(arc / 128); v > 0; v = Math.floor(v / 128)) {
      chunk.unshift(0x80 | (v & 0x7f));
    }
    out.push(...chunk);
  }
  return tlv(0x06, new Uint8Array(out));
}

function utcTime(date: Date): Uint8Array<ArrayBuffer> {
  const two = (n: number) => String(n).padStart(2, '0');
  const text = two(date.getUTCFullYear() % 100) + two(date.getUTCMonth() + 1) +
    two(date.getUTCDate()) + two(date.getUTCHours()) + two(date.getUTCMinutes()) +
    two(date.getUTCSeconds()) + 'Z';
  return tlv(0x17, new TextEncoder().encode(text));
}

function name(commonName: string): Uint8Array<ArrayBuffer> {
  return seq(set(seq(oid('2.5.4.3'), utf8(commonName))));
}

function extension(id: string, critical: boolean, value: Uint8Array): Uint8Array<ArrayBuffer> {
  return seq(oid(id), ...(critical ? [bool(true)] : []), octets(value));
}

const ECDSA_SHA256 = seq(oid('1.2.840.10045.4.3.2'));

function pem(label: string, der: Uint8Array): string {
  let binary = '';
  for (const b of der) binary += String.fromCharCode(b);
  const lines = btoa(binary).match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

// --- certificates ---

type KeyPair = webcrypto.CryptoKeyPair & { spki: Uint8Array; keyId: Uint8Array };

async function keyPair(): Promise<KeyPair> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ]);
  const spki = new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey));
  const point = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  // RFC 5280 4.2.1.2, method 1: SHA-1 of the public key bits.
  const keyId = new Uint8Array(await crypto.subtle.digest('SHA-1', point));
  return { ...pair, spki, keyId };
}

/** WebCrypto returns r || s; X.509 wants SEQUENCE { INTEGER r, INTEGER s }. */
function derSignature(raw: Uint8Array): Uint8Array<ArrayBuffer> {
  const half = raw.length / 2;
  return seq(integer(raw.subarray(0, half)), integer(raw.subarray(half)));
}

async function certificate(opts: {
  subject: string;
  issuer: string;
  key: KeyPair;
  signer: KeyPair;
  extensions: Uint8Array[];
}): Promise<Uint8Array<ArrayBuffer>> {
  const serial = crypto.getRandomValues(new Uint8Array(16));
  serial[0] = (serial[0] & 0x7f) | 0x01;
  const now = Date.now();
  const tbs = seq(
    explicit(0, integer(new Uint8Array([2]))),
    integer(serial),
    ECDSA_SHA256,
    name(opts.issuer),
    seq(utcTime(new Date(now - 86_400_000)), utcTime(new Date(now + 86_400_000))),
    name(opts.subject),
    opts.key.spki,
    explicit(3, seq(...opts.extensions)),
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      opts.signer.privateKey,
      tbs,
    ),
  );
  return seq(tbs, ECDSA_SHA256, bits(derSignature(signature)));
}

/** A new authority, and a certificate it issued for `hosts`. */
export async function makeTlsIdentity(hosts: string[]): Promise<TlsIdentity> {
  const ca = await keyPair();
  const server = await keyPair();
  const caName = 'pls release simulator CA';
  const caCert = await certificate({
    subject: caName,
    issuer: caName,
    key: ca,
    signer: ca,
    extensions: [
      extension('2.5.29.19', true, seq(bool(true))),
      // keyCertSign and cRLSign
      extension('2.5.29.15', true, bits(new Uint8Array([0x06]), 1)),
      extension('2.5.29.14', false, octets(ca.keyId)),
    ],
  });
  const serverCert = await certificate({
    subject: hosts[0],
    issuer: caName,
    key: server,
    signer: ca,
    extensions: [
      extension('2.5.29.19', true, seq()),
      // digitalSignature
      extension('2.5.29.15', true, bits(new Uint8Array([0x80]), 7)),
      extension('2.5.29.37', false, seq(oid('1.3.6.1.5.5.7.3.1'))),
      extension(
        '2.5.29.17',
        false,
        seq(...hosts.map((h) => tlv(0x82, new TextEncoder().encode(h)))),
      ),
      extension('2.5.29.14', false, octets(server.keyId)),
      extension('2.5.29.35', false, seq(tlv(0x80, ca.keyId))),
    ],
  });
  const key = new Uint8Array(await crypto.subtle.exportKey('pkcs8', server.privateKey));
  return {
    caPem: pem('CERTIFICATE', caCert),
    certPem: pem('CERTIFICATE', serverCert),
    keyPem: pem('PRIVATE KEY', key),
  };
}
