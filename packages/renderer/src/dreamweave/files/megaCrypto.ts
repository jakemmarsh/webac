/**
 * Mega file decryption: AES-128-CTR with a key and nonce derived from the
 * 32-byte node key in the link fragment.
 *
 *   k = the fragment as 8 big-endian 32-bit words
 *   AES key = [k0^k4, k1^k5, k2^k6, k3^k7]
 *   counter block for file offset `off` = k4 || k5 || (off / 16 as a 64-bit big-endian integer)
 *
 * Because the low 64 bits are the block index, any byte range can be decrypted
 * on its own ("seek per range"): the counter is computed from the range's file
 * offset, no earlier bytes needed. A range that does not start on a 16-byte
 * boundary is decrypted from the enclosing block and the head trimmed.
 */

export interface MegaKey {
  /** The 16-byte AES key. */
  aesKey: Uint8Array;
  /** The 8-byte nonce (high half of every counter block). */
  nonce: Uint8Array;
}

export function base64UrlDecode(s: string): Uint8Array {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Fold a 32-byte mega file node key into its AES key and CTR nonce. */
export function deriveMegaKey(nodeKey: Uint8Array): MegaKey {
  if (nodeKey.length !== 32) throw new Error(`mega file key must be 32 bytes, got ${nodeKey.length}`);
  const dv = new DataView(nodeKey.buffer, nodeKey.byteOffset, 32);
  const aesKey = new Uint8Array(16);
  const out = new DataView(aesKey.buffer);
  for (let i = 0; i < 4; i++) out.setUint32(i * 4, (dv.getUint32(i * 4) ^ dv.getUint32(16 + i * 4)) >>> 0);
  return { aesKey, nonce: nodeKey.slice(16, 24) };
}

export function deriveMegaKeyFromFragment(fragment: string): MegaKey {
  return deriveMegaKey(base64UrlDecode(fragment));
}

/** The 16-byte counter block for the AES block containing file offset `offset`. */
export function counterBlockFor(nonce: Uint8Array, offset: number): Uint8Array {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error(`bad offset ${offset}`);
  const ctr = new Uint8Array(16);
  ctr.set(nonce, 0);
  const block = Math.floor(offset / 16);
  const dv = new DataView(ctr.buffer);
  dv.setUint32(8, Math.floor(block / 0x1_0000_0000));
  dv.setUint32(12, block >>> 0);
  return ctr;
}

/** A mega decryptor bound to one key (the AES key is imported once). */
export class MegaDecryptor {
  private constructor(private readonly cryptoKey: CryptoKey, private readonly nonce: Uint8Array, private readonly subtle: SubtleCrypto) {}

  static async create(key: MegaKey, subtle: SubtleCrypto = globalThis.crypto.subtle): Promise<MegaDecryptor> {
    const ck = await subtle.importKey('raw', key.aesKey as BufferSource, { name: 'AES-CTR' }, false, ['decrypt']);
    return new MegaDecryptor(ck, key.nonce, subtle);
  }

  /** Decrypt `cipher`, which are the archive's bytes starting at file offset `offset`. */
  async decryptAt(cipher: Uint8Array, offset: number): Promise<Uint8Array> {
    const skew = offset % 16;
    let input = cipher;
    if (skew !== 0) {
      // Prefix the partial block so the keystream lines up, then drop it.
      input = new Uint8Array(skew + cipher.length);
      input.set(cipher, skew);
    }
    const counter = counterBlockFor(this.nonce, offset - skew);
    const plain = new Uint8Array(await this.subtle.decrypt({ name: 'AES-CTR', counter: counter as BufferSource, length: 64 }, this.cryptoKey, input as BufferSource));
    return skew === 0 ? plain : plain.subarray(skew);
  }
}
