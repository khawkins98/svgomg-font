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

const encoder = new TextEncoder();

/**
 * Compute exact UTF-8 byte length of a string.
 *
 * @param {string} str
 * @returns {number}
 */
export function utf8ByteLength(str) {
  return encoder.encode(str).byteLength;
}
