import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';

/**
 * Every sync message is gzip → AES-256-GCM with the key from the pairing code, so it needs no
 * TLS certificate: whoever hasn't scanned the code can't read or forge anything.
 * Wire format: iv(12) · ciphertext · tag(16).
 */

const MAX_PLAIN = 64 * 1024 * 1024;

export const newKey = (): Buffer => randomBytes(32);

const derive = (key: Buffer, label: string): Buffer => createHmac('sha256', key).update(label).digest();

/** Public name of a key: lets the server pick the right one without revealing it. */
export const keyId = (key: Buffer): string => createHash('sha256').update('bro-key-id').update(key).digest('hex').slice(0, 16);

export const REQUEST_AAD = 'bro-sync/1 req';
/** A response only fits the request it answers (its iv), so an old one can't be replayed. */
export const responseAad = (requestIv: Buffer): string => `bro-sync/1 res ${requestIv.toString('hex')}`;

export function seal(key: Buffer, aad: string, message: unknown, iv = randomBytes(12)): Buffer {
  const c = createCipheriv('aes-256-gcm', derive(key, 'enc'), iv);
  c.setAAD(Buffer.from(aad));
  const body = Buffer.concat([c.update(gzipSync(JSON.stringify(message))), c.final()]);
  return Buffer.concat([iv, body, c.getAuthTag()]);
}

export function open(key: Buffer, aad: string, data: Buffer): unknown {
  if (data.length < 28) throw new Error('message too short');
  const d = createDecipheriv('aes-256-gcm', derive(key, 'enc'), data.subarray(0, 12), { authTagLength: 16 });
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(data.subarray(data.length - 16));
  const plain = Buffer.concat([d.update(data.subarray(12, data.length - 16)), d.final()]);
  return JSON.parse(gunzipSync(plain, { maxOutputLength: MAX_PLAIN }).toString('utf8'));
}

/** Proof, in a "where are you?" broadcast reply, that the answer comes from the paired computer. */
export const discoveryProof = (key: Buffer, nonce: string, port: number): string =>
  createHmac('sha256', derive(key, 'disc')).update(`${nonce}:${port}`).digest('hex').slice(0, 32);

export const hashId = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 24);
