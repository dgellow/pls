import { assertEquals, assertThrows } from '@std/assert';
import { withoutAuthenticode } from './authenticode.ts';

const PE = 0x40;
const ENTRY = PE + 24 + 112 + 32;

/** A minimal PE32+ file with `certificate` appended and recorded as its signature. */
function executable(certificate: Uint8Array, options: { magic?: number } = {}): Uint8Array {
  const body = 0x200;
  const file = new Uint8Array(body + certificate.length);
  const view = new DataView(file.buffer);
  view.setUint16(0, 0x5a4d, true); // "MZ"
  view.setUint32(0x3c, PE, true);
  view.setUint32(PE, 0x00004550, true); // "PE\0\0"
  view.setUint16(PE + 24, options.magic ?? 0x20b, true);
  file.fill(0xab, ENTRY + 8, body); // the rest of the image
  file.set(certificate, body);
  if (certificate.length > 0) {
    view.setUint32(ENTRY, body, true);
    view.setUint32(ENTRY + 4, certificate.length, true);
  }
  return file;
}

Deno.test('withoutAuthenticode: cuts the certificates and clears the directory entry', () => {
  const signed = executable(new Uint8Array(24).fill(0xcc));
  const unsigned = withoutAuthenticode(signed, 'node.exe');
  assertEquals(unsigned.length, 0x200);
  const view = new DataView(unsigned.buffer, unsigned.byteOffset, unsigned.byteLength);
  assertEquals(view.getUint32(ENTRY, true), 0);
  assertEquals(view.getUint32(ENTRY + 4, true), 0);
  // Everything before the certificates is unchanged.
  assertEquals(unsigned.subarray(ENTRY + 8), signed.subarray(ENTRY + 8, 0x200));
  // The input is left as it was.
  assertEquals(new DataView(signed.buffer).getUint32(ENTRY + 4, true), 24);
});

Deno.test('withoutAuthenticode: returns an unsigned file unchanged', () => {
  const unsigned = executable(new Uint8Array(0));
  assertEquals(withoutAuthenticode(unsigned, 'node.exe'), unsigned);
});

Deno.test('withoutAuthenticode: refuses what it cannot cut safely', () => {
  const signed = executable(new Uint8Array(24));
  const trailing = new Uint8Array(signed.length + 8);
  trailing.set(signed);
  assertThrows(
    () => withoutAuthenticode(trailing, 'node.exe'),
    Error,
    'node.exe: the certificate table (24 bytes at 512) is not at the end of the file (544 bytes)',
  );
  assertThrows(
    () => withoutAuthenticode(executable(new Uint8Array(24), { magic: 0x10b }), 'node.exe'),
    Error,
    'node.exe is not a 64-bit (PE32+) executable',
  );
  assertThrows(
    () => withoutAuthenticode(new Uint8Array(0x200), 'node.exe'),
    Error,
    'node.exe is not a Windows executable: no "MZ" header',
  );
});
