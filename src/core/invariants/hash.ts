import { assert } from "../../manifest.ts";
import { INVARIANT_PROFILE_BYTES_MAX, PROFILE_HASH_CHARS_MAX } from "./limits.ts";

const K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
  0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
  0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
  0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
  0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
  0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
  0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
];

function rotateRight(value: number, bits: number): number {
  assert(bits > 0 && bits < 32, "rotation bits must be bounded");
  return (value >>> bits) | (value << (32 - bits));
}

function paddedBytes(message: Uint8Array): Uint8Array {
  assert(message.length <= INVARIANT_PROFILE_BYTES_MAX * 4, "hash input must stay bounded");
  const bitLength = message.length * 8;
  const total = Math.ceil((message.length + 9) / 64) * 64;
  assert(total >= 64 && total <= INVARIANT_PROFILE_BYTES_MAX * 4 + 64, "padded size bounded");
  const padded = new Uint8Array(total);
  padded.set(message);
  padded[message.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(total - 8, Math.floor(bitLength / 0x1_0000_0000), false);
  view.setUint32(total - 4, bitLength >>> 0, false);
  assert(view.getUint8(total - 1) === (bitLength & 0xff), "length suffix must be big endian");
  return padded;
}

function messageWords(padded: Uint8Array, offset: number): Uint32Array {
  assert(offset >= 0 && offset + 64 <= padded.length, "block offset must be in bounds");
  const words = new Uint32Array(64);
  const view = new DataView(padded.buffer, padded.byteOffset + offset, 64);
  for (let index = 0; index < 16; index += 1) {
    words[index] = view.getUint32(index * 4, false);
  }
  for (let index = 16; index < 64; index += 1) {
    const w15 = words[index - 15] ?? 0;
    const w2 = words[index - 2] ?? 0;
    const s0 = rotateRight(w15, 7) ^ rotateRight(w15, 18) ^ (w15 >>> 3);
    const s1 = rotateRight(w2, 17) ^ rotateRight(w2, 19) ^ (w2 >>> 10);
    words[index] = ((words[index - 16] ?? 0) + s0 + (words[index - 7] ?? 0) + s1) >>> 0;
  }
  assert(words.length === 64, "message schedule must have 64 words");
  return words;
}

function compressBlock(state: Uint32Array, words: Uint32Array): void {
  assert(state.length === 8 && words.length === 64, "hash state sizes must match");
  let a = state[0] ?? 0;
  let b = state[1] ?? 0;
  let c = state[2] ?? 0;
  let d = state[3] ?? 0;
  let e = state[4] ?? 0;
  let f = state[5] ?? 0;
  let g = state[6] ?? 0;
  let h = state[7] ?? 0;
  for (let index = 0; index < 64; index += 1) {
    const s1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25);
    const choice = (e & f) ^ (~e & g);
    const temp1 = (h + s1 + choice + (K[index] ?? 0) + (words[index] ?? 0)) >>> 0;
    const s0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22);
    const majority = (a & b) ^ (a & c) ^ (b & c);
    const temp2 = (s0 + majority) >>> 0;
    h = g;
    g = f;
    f = e;
    e = (d + temp1) >>> 0;
    d = c;
    c = b;
    b = a;
    a = (temp1 + temp2) >>> 0;
  }
  state[0] = ((state[0] ?? 0) + a) >>> 0;
  state[1] = ((state[1] ?? 0) + b) >>> 0;
  state[2] = ((state[2] ?? 0) + c) >>> 0;
  state[3] = ((state[3] ?? 0) + d) >>> 0;
  state[4] = ((state[4] ?? 0) + e) >>> 0;
  state[5] = ((state[5] ?? 0) + f) >>> 0;
  state[6] = ((state[6] ?? 0) + g) >>> 0;
  state[7] = ((state[7] ?? 0) + h) >>> 0;
  assert(state[0] !== undefined && state[7] !== undefined, "hash state must remain populated");
}

export function sha256Hex(input: string): string {
  assert(typeof input === "string", "hash input must be a string");
  const bytes = new TextEncoder().encode(input);
  const padded = paddedBytes(bytes);
  const state = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  for (let offset = 0; offset < padded.length; offset += 64) {
    const words = messageWords(padded, offset);
    compressBlock(state, words);
  }
  let output = "";
  for (let index = 0; index < state.length; index += 1) {
    output += (state[index] ?? 0).toString(16).padStart(8, "0");
  }
  assert(output.length === PROFILE_HASH_CHARS_MAX, "sha256 output must be 64 hex chars");
  assert(/^[0-9a-f]{64}$/.test(output), "sha256 output must be lowercase hex");
  return output;
}
