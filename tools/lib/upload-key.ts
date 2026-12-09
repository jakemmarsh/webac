/**
 * The R2 uploader Worker's key (tools/r2-uploader), for tools/upload-stream-set-r2.ts and the
 * AC1999 seed refresh (tools/ac1999-seed-refresh.sh).
 *
 * UPLOAD_KEY from the environment wins; otherwise, on macOS, the login keychain's generic password
 * service "webac-upload-key", account "webac" (docs/dat-streaming.md "The upload key"). The value
 * stays in memory: it is read through a pipe (never the terminal), never logged, and the errors
 * here never include it.
 *
 * One-time setup (prompts for the value, so it never lands in shell history):
 *   security add-generic-password -s webac-upload-key -a webac -w
 */
import { execFileSync } from 'node:child_process';

export const UPLOAD_KEY_SERVICE = 'webac-upload-key';
export const UPLOAD_KEY_ACCOUNT = 'webac';
export const UPLOAD_KEY_SETUP = `security add-generic-password -s ${UPLOAD_KEY_SERVICE} -a ${UPLOAD_KEY_ACCOUNT} -w`;

/** execFileSync's shape, narrowed to what this needs (tests inject a fake). */
export type ExecFile = (file: string, args: readonly string[]) => string;

const realExec: ExecFile = (file, args) =>
  execFileSync(file, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

export interface UploadKeySource {
  env?: Record<string, string | undefined>;
  platform?: string;
  exec?: ExecFile;
}

export type UploadKeyResult = { ok: true; key: string; from: 'env' | 'keychain' } | { ok: false; reason: string };

/** The key and where it came from, or why there is none (the reason never holds a key). */
export function resolveUploadKey(src: UploadKeySource = {}): UploadKeyResult {
  const env = src.env ?? process.env;
  const fromEnv = env.UPLOAD_KEY;
  if (fromEnv) return { ok: true, key: fromEnv, from: 'env' };
  const platform = src.platform ?? process.platform;
  if (platform !== 'darwin') {
    return { ok: false, reason: 'no UPLOAD_KEY in the environment (the keychain fallback is macOS only)' };
  }
  let out: string;
  try {
    out = (src.exec ?? realExec)('security', ['find-generic-password', '-s', UPLOAD_KEY_SERVICE, '-a', UPLOAD_KEY_ACCOUNT, '-w']);
  } catch {
    // security's own stderr names the item, not its value; it is dropped all the same.
    return { ok: false, reason: `no UPLOAD_KEY in the environment and no keychain item "${UPLOAD_KEY_SERVICE}" (account ${UPLOAD_KEY_ACCOUNT}). One-time setup: ${UPLOAD_KEY_SETUP}` };
  }
  const key = out.replace(/\r?\n$/, '');
  if (!key) return { ok: false, reason: `the keychain item "${UPLOAD_KEY_SERVICE}" is empty. Replace it: ${UPLOAD_KEY_SETUP} -U` };
  return { ok: true, key, from: 'keychain' };
}

/** Whether a key is available, without reading its value (no -w: security prints only the item's attributes). */
export function uploadKeyAvailable(src: UploadKeySource = {}): boolean {
  const env = src.env ?? process.env;
  if (env.UPLOAD_KEY) return true;
  if ((src.platform ?? process.platform) !== 'darwin') return false;
  try {
    (src.exec ?? realExec)('security', ['find-generic-password', '-s', UPLOAD_KEY_SERVICE, '-a', UPLOAD_KEY_ACCOUNT]);
    return true;
  } catch {
    return false;
  }
}
