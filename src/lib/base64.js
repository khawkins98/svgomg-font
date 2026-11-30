/**
 * Shared binary/base64 and UTF-8 byte-length utilities.
 */

/**
 * Encode a Uint8Array to a base64 string using chunked conversion to avoid
 * call-stack overflow on large font binaries.
 *
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function bytesToBase64(bytes) {
  let bin = '';
  const CHUNK = 8192;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

/**
 * Decode a base64 string into a Uint8Array.
 *
 * @param {string} b64
 * @returns {Uint8Array}
 */
export function base64ToBytes(b64) {
  const bin = atob(b64);
  const buf = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return buf;
}

/**
 * Compute exact UTF-8 byte length of a string without allocating an encoded buffer.
 *
 * @param {string} str
 * @returns {number}
 */
export function utf8ByteLength(str) {
  let bytes = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
        continue;
      }
      // Lone high surrogate encodes as U+FFFD (3 UTF-8 bytes)
      bytes += 3;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}
