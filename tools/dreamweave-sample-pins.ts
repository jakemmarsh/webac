/**
 * Print DAT_SAMPLE_PINS (packages/renderer/src/dreamweave/files/pins.ts) from a directory of the pinned DAT files.
 *
 *   npx tsx tools/dreamweave-sample-pins.ts --dir <directory holding client_portal.dat, client_cell_1.dat, ...>
 *
 * Refuses (exit 1) unless every role that has a DAT_PINS entry is present at the pinned size AND its full SHA-256
 * equals the pin: a sample pin is only ever generated from the exact pinned bytes. A role with no DAT_PINS entry
 * (highres) gets no sample pin (null). Streams everything: the full hash reads each file in chunks, and the sample
 * reads its 32 blocks through fs.openAsBlob, so memory stays small even for the 900 MB portal.dat.
 */
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, openAsBlob, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ALL_ROLES, DAT_FILE_NAMES, DAT_PINS, type DatRole } from '../packages/renderer/src/dreamweave/files/pins.ts';
import { sampleFingerprint } from '../packages/renderer/src/dreamweave/files/sampleFingerprint.ts';

function sha256File(path: string): Promise<string> {
  return new Promise((res, rej) => {
    const h = createHash('sha256');
    createReadStream(path).on('data', (c) => h.update(c)).on('error', rej).on('end', () => res(h.digest('hex')));
  });
}

export interface SamplePinResult {
  pins: Partial<Record<DatRole, string | null>>;
  /** Why the run refused; empty when every pinned role matched. */
  refusals: string[];
}

/** Check every pinned role in `dir` against DAT_PINS and fingerprint the ones that match. */
export async function computeSamplePins(dir: string): Promise<SamplePinResult> {
  const pins: Partial<Record<DatRole, string | null>> = {};
  const refusals: string[] = [];
  for (const role of ALL_ROLES) {
    const pin = DAT_PINS[role];
    if (!pin) { pins[role] = null; continue; }
    const path = join(dir, DAT_FILE_NAMES[role]);
    if (!existsSync(path)) { refusals.push(`${DAT_FILE_NAMES[role]}: missing`); continue; }
    const size = statSync(path).size;
    if (size !== pin.size) { refusals.push(`${DAT_FILE_NAMES[role]}: ${size} bytes, the pin is ${pin.size}`); continue; }
    const sha = await sha256File(path);
    if (sha !== pin.sha256) { refusals.push(`${DAT_FILE_NAMES[role]}: sha256 ${sha} is not the pin ${pin.sha256}`); continue; }
    pins[role] = await sampleFingerprint(await openAsBlob(path));
    console.error(`${DAT_FILE_NAMES[role]}: sha256 ${sha} matches DAT_PINS`);
  }
  return { pins, refusals };
}

async function main(): Promise<void> {
  const i = process.argv.indexOf('--dir');
  const dir = i >= 0 ? process.argv[i + 1] : undefined;
  if (!dir) { console.error('usage: npx tsx tools/dreamweave-sample-pins.ts --dir <dat directory>'); process.exit(2); }
  const { pins, refusals } = await computeSamplePins(resolve(dir));
  if (refusals.length) {
    console.error('refused: these files are not the pinned files, so no sample pin is printed:');
    for (const r of refusals) console.error(`  ${r}`);
    process.exit(1);
  }
  console.log('export const DAT_SAMPLE_PINS: Readonly<Record<DatRole, string | null>> = {');
  for (const role of ALL_ROLES) console.log(`  ${role}: ${pins[role] ? `'${pins[role]}'` : 'null'},`);
  console.log('};');
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) void main();
