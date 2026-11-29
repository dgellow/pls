/**
 * Removing the Authenticode signature from a Windows executable (PE32+), as
 * `signtool remove /s` does.
 *
 * The official node.exe is signed. Node's single executable build adds a
 * resource to it, after which the signature no longer matches the file, and
 * the certificate table entry points into the added resource. Removing the
 * signature first gives a cleanly unsigned executable instead.
 */

/** Offset of the PE header's offset in the DOS header. */
const E_LFANEW = 0x3c;
/** "PE\0\0" + the COFF header: where the optional header starts. */
const OPTIONAL_HEADER = 4 + 20;
/** The optional header's magic number for PE32+ (64-bit). */
const PE32_PLUS = 0x20b;
/** Data directory 4, the certificate table, in a PE32+ optional header. */
const CERTIFICATE_TABLE = 112 + 4 * 8;

/**
 * A copy of `data` without its signature: the certificate table directory
 * entry zeroed and the certificates, which sit at the end of the file, cut
 * off. An unsigned file comes back unchanged.
 */
export function withoutAuthenticode(data: Uint8Array, name: string): Uint8Array {
  const copy = data.slice();
  const view = new DataView(copy.buffer);
  if (copy.length < 0x40 || view.getUint16(0, true) !== 0x5a4d) {
    throw new Error(`${name} is not a Windows executable: no "MZ" header`);
  }
  const pe = view.getUint32(E_LFANEW, true);
  if (pe + OPTIONAL_HEADER + CERTIFICATE_TABLE + 8 > copy.length) {
    throw new Error(`${name} is not a Windows executable: its PE header is past the end`);
  }
  if (view.getUint32(pe, true) !== 0x00004550) {
    throw new Error(`${name} is not a Windows executable: no "PE" signature`);
  }
  if (view.getUint16(pe + OPTIONAL_HEADER, true) !== PE32_PLUS) {
    throw new Error(`${name} is not a 64-bit (PE32+) executable`);
  }

  const entry = pe + OPTIONAL_HEADER + CERTIFICATE_TABLE;
  const offset = view.getUint32(entry, true);
  const size = view.getUint32(entry + 4, true);
  if (size === 0) return copy;
  if (offset + size !== copy.length) {
    throw new Error(
      `${name}: the certificate table (${size} bytes at ${offset}) is not at the end of the ` +
        `file (${copy.length} bytes), so it cannot be removed safely`,
    );
  }
  view.setUint32(entry, 0, true);
  view.setUint32(entry + 4, 0, true);
  return copy.subarray(0, offset);
}
