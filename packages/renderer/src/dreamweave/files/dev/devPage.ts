/** Minimal dev page for the game-file API (dev/index.html). All wording is placeholder: TODO(owner-copy). */
import { GameFilesClient, pickGameFiles } from '../GameFilesClient.js';
import { bootReadiness } from '../state.js';
import type { AcquisitionProgress, AcquisitionResult } from '../types.js';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const out = $('out');
const client = new GameFilesClient();
const mb = (n: number) => `${(n / 1048576).toFixed(1)} MiB`;

function render(p: AcquisitionProgress): void {
  const lines = [
    `${p.source} ${p.status}: ${mb(p.bytesDone)} / ${mb(p.bytesTotal)}  ${(p.rateBps / 1048576).toFixed(2)} MiB/s  eta ${p.etaSeconds === null ? '?' : Math.round(p.etaSeconds) + ' s'}`,
    `network ${mb(p.networkBytes)}, resumed ${mb(p.resumedBytes)}`,
    ...p.perFile.map((f) => `  ${f.name}: ${f.phase} ${mb(f.bytesDone)}/${mb(f.bytesTotal)} written ${mb(f.written)}/${mb(f.writtenTotal)}${f.error ? ' ERROR ' + f.error : ''}`),
  ];
  out.textContent = lines.join('\n');
}

async function refreshReady(): Promise<void> {
  const s = await client.readState();
  const r = bootReadiness(s);
  $('ready').textContent = r.ready
    ? `Game files ready${r.unpinned.length ? ` (unpinned: ${r.unpinned.join(', ')})` : ''}${r.highres ? ', highres present' : ''}.`
    : `Missing: ${r.missing.join(', ')}`;
}

function showResult(r: AcquisitionResult): void {
  out.textContent += `\n\nRESULT ${r.ok ? 'ok' : 'failed'} (${r.status})${r.error ? '\n' + r.error : ''}`;
  void refreshReady();
}

client.onProgress(render);

$<HTMLInputElement>('consent').addEventListener('change', (e) => {
  $<HTMLButtonElement>('start').disabled = !(e.target as HTMLInputElement).checked;
});
$('start').addEventListener('click', async () => {
  if (!$<HTMLInputElement>('consent').checked) return;
  const cap = Number($<HTMLInputElement>('cap').value) * 1e6;
  showResult(await client.start({ source: 'mega', consent: true, concurrency: Number($<HTMLInputElement>('conc').value) || 6, maxBytesPerSecond: cap > 0 ? cap : null }));
});
$('apply').addEventListener('click', () => {
  const cap = Number($<HTMLInputElement>('cap').value) * 1e6;
  client.setThrottle({ concurrency: Number($<HTMLInputElement>('conc').value) || 6, maxBytesPerSecond: cap > 0 ? cap : null });
});
$('pause').addEventListener('click', () => client.pause());
$('resume').addEventListener('click', () => client.resume());
$('cancel').addEventListener('click', () => { void client.cancel(); });
$('discard').addEventListener('click', async () => { const r = await client.cancel({ discard: true }); if (!r.ok) out.textContent += `\n${r.error}`; void refreshReady(); });

async function importFiles(files: File[]): Promise<void> {
  if (files.length === 0) return;
  const r = await client.start({ source: 'local', files });
  showResult(r);
  out.textContent += '\n' + r.files.map((f) => `  ${f.role}: ${f.status}${f.pinned === false ? ' (unpinned)' : ''}${f.error ? ' - ' + f.error : ''}`).join('\n');
}
$<HTMLInputElement>('files').addEventListener('change', (e) => { void importFiles([...((e.target as HTMLInputElement).files ?? [])]); });
$('pick').addEventListener('click', async () => {
  const files = await pickGameFiles().catch(() => null);
  if (files === null) $<HTMLInputElement>('files').click(); // no native picker
  else await importFiles(files); // [] = the player cancelled the picker
});

// Handle for local automated checks of this dev page only.
(window as unknown as { __dwFilesDev: unknown }).__dwFilesDev = { client, refreshReady };
void client.sweep().then(() => refreshReady());
