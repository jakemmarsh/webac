/**
 * DreamWeave game files: incremental SHA-256 and mega AES-CTR decryption,
 * checked against node:crypto as the independent reference. Synthetic bytes
 * and a random test key only.
 */
import { describe, expect, it } from 'vitest';
import { createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { Sha256, sha256Hex } from '../packages/renderer/src/dreamweave/files/sha256.js';
import { MegaDecryptor, base64UrlDecode, counterBlockFor, deriveMegaKey, deriveMegaKeyFromFragment } from '../packages/renderer/src/dreamweave/files/megaCrypto.js';
import { MEGA_ARCHIVE } from '../packages/renderer/src/dreamweave/files/pins.js';
import { megaEncrypt, megaKeyParts, toBase64Url } from './_harness/dreamweave-files-fixtures.js';

const nodeSha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

describe('Sha256 (incremental)', () => {
  it('matches node:crypto at every padding boundary', () => {
    for (const n of [0, 1, 3, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 129, 1000]) {
      const b = new Uint8Array(randomBytes(n));
      expect(sha256Hex(b), `length ${n}`).toBe(nodeSha(b));
    }
  });

  it('gives the same digest however the input is split', () => {
    const b = new Uint8Array(randomBytes(300_001));
    const want = nodeSha(b);
    for (const step of [1, 7, 63, 64, 65, 4096, 99_999]) {
      const h = new Sha256();
      for (let i = 0; i < b.length; i += step) h.update(b.subarray(i, i + step));
      expect(h.digestHex(), `step ${step}`).toBe(want);
    }
    // Irregular splits too.
    const h = new Sha256();
    let i = 0;
    let s = 1;
    while (i < b.length) { h.update(b.subarray(i, i + s)); i += s; s = (s * 7 + 3) % 5000 + 1; }
    expect(h.digestHex()).toBe(want);
  });

  it('known vector: "abc"', () => {
    expect(sha256Hex(new TextEncoder().encode('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('refuses reuse after digest', () => {
    const h = new Sha256().update(new Uint8Array(3));
    h.digestHex();
    expect(() => h.update(new Uint8Array(1))).toThrow();
    expect(() => h.digest()).toThrow();
  });
});

describe('mega key derivation', () => {
  it('folds the 32-byte node key into the AES key and takes k[4..5] as the nonce', () => {
    const nodeKey = new Uint8Array(randomBytes(32));
    const { aes, nonce } = megaKeyParts(nodeKey);
    const k = deriveMegaKey(nodeKey);
    expect(Buffer.from(k.aesKey).equals(aes)).toBe(true);
    expect(Buffer.from(k.nonce).equals(nonce)).toBe(true);
    expect(deriveMegaKeyFromFragment(toBase64Url(nodeKey)).aesKey).toEqual(k.aesKey);
  });

  it('decodes the pinned link fragment as 32 bytes', () => {
    expect(base64UrlDecode(MEGA_ARCHIVE.key).length).toBe(32);
    expect(() => deriveMegaKey(new Uint8Array(16))).toThrow(/32 bytes/);
  });

  it('puts the block index in the low 64 bits, big-endian', () => {
    const nonce = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const at = (off: number) => Buffer.from(counterBlockFor(nonce, off)).toString('hex');
    expect(at(0)).toBe('0102030405060708' + '0000000000000000');
    expect(at(15)).toBe('0102030405060708' + '0000000000000000');
    expect(at(16)).toBe('0102030405060708' + '0000000000000001');
    // Past 2^32 blocks (64 GiB): the high word must carry.
    expect(at(16 * 0x1_0000_0001)).toBe('0102030405060708' + '0000000100000001');
  });
});

describe('MegaDecryptor.decryptAt (seek per range)', () => {
  const nodeKey = new Uint8Array(randomBytes(32));
  const plain = new Uint8Array(randomBytes(200_003));
  const cipher = megaEncrypt(plain, nodeKey);

  it('decrypts the whole buffer from offset 0', async () => {
    const d = await MegaDecryptor.create(deriveMegaKey(nodeKey));
    expect(Buffer.from(await d.decryptAt(cipher, 0)).equals(Buffer.from(plain))).toBe(true);
  });

  it('decrypts any mid-file slice on its own, aligned or not', async () => {
    const d = await MegaDecryptor.create(deriveMegaKey(nodeKey));
    for (const [s, e] of [[16, 32], [160_000, 200_003], [1, 2], [17, 4113], [104_129, 150_000], [65_535, 65_537], [199_999, 200_003]]) {
      const got = await d.decryptAt(cipher.slice(s, e), s);
      expect(Buffer.from(got).equals(Buffer.from(plain.subarray(s, e))), `${s}-${e}`).toBe(true);
    }
  });

  it('agrees with node:crypto seeking by counter, the way the spike did', async () => {
    const { aes, nonce } = megaKeyParts(nodeKey);
    const s = 48_000; // 16-aligned
    const iv = Buffer.alloc(16);
    nonce.copy(iv, 0);
    iv.writeBigUInt64BE(BigInt(s / 16), 8);
    const dec = createDecipheriv('aes-128-ctr', aes, iv);
    const ref = Buffer.concat([dec.update(cipher.subarray(s, s + 5000)), dec.final()]);
    const d = await MegaDecryptor.create(deriveMegaKey(nodeKey));
    expect(Buffer.from(await d.decryptAt(cipher.slice(s, s + 5000), s)).equals(ref)).toBe(true);
  });

  it('a wrong offset gives wrong bytes (the seek really matters)', async () => {
    const d = await MegaDecryptor.create(deriveMegaKey(nodeKey));
    const got = await d.decryptAt(cipher.slice(1600, 1700), 1616);
    expect(Buffer.from(got).equals(Buffer.from(plain.subarray(1600, 1700)))).toBe(false);
  });
});
