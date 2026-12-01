/**
 * DreamWeave first-run screen (plan r2 step 6): where the player gets the original game files, on the boot
 * notice plate (boot/BootNotice.ts), the one pre-DAT screen style the client has. Production version of
 * dev/devPage.ts. The wording in FIRST_RUN_COPY is orchestrator-owned and verbatim.
 *
 * Consent: nothing is requested and no worker command is sent until the player ticks the box AND clicks
 * "Start download". Choosing their own files is the other route and needs no box.
 *
 * Where the browser has a directory picker, "Start download" first asks for the folder to save the files in, and
 * "Download into this browser instead" is the browser download as before (files/folderRoute.ts, shared with the front
 * door: this screen only renders its outcomes).
 */
import { BOOT_NOTICE_BUTTON_LABEL_ARGB, BOOT_NOTICE_FONT_STACK, BOOT_NOTICE_GEOMETRY, buttonFace, outlineTextShadow, showBootNotice, type BootNoticeHandle } from '../../boot/BootNotice.js';
import { cssFromArgb } from '../../ui/DatTextStyle.js';
import { DEFAULT_TEXT_OUTLINE_ARGB } from '../../ui/TextOutline.js';
import { pickGameFiles } from './GameFilesClient.js';
import { FOLDER_COPY } from './folderCopy.js';
import {
  allowAccess, bindPickedFolder, canRememberFolder, detectFolderScreen, pickDownloadFolder, startFolderDownload, useFolderFiles,
  type FolderDownloadOutcome, type FolderRouteDeps, type FolderScreen,
} from './folderRoute.js';
import type { FolderTargetHandle } from './outputTarget.js';
import { TODO_COPY, fill } from '../frontdoor/copy.js';
import { pickFromFolderList, pickGameFolder, type FolderPick } from '../frontdoor/folderPicker.js';
import { DATS_LOCK_NAME } from './pins.js';
import { bootReadiness } from './state.js';
import type { GameFilesClient } from './GameFilesClient.js';
import type { AcquisitionProgress, AcquisitionResult, LocalImportResult } from './types.js';
import type { FirstRunCreatorEntry } from '../onboarding/entry.js';

export const FIRST_RUN_COPY = {
  title: 'Get the game files',
  intro: 'DreamWeave plays in your browser using the original Asheron\'s Call game files. They are not part of DreamWeave, so you either download them once or use a copy you already have.',
  downloadHeading: 'Download them for me',
  downloadText: 'About 500 MB from the community archive of the original game files, hosted on mega.nz, not by DreamWeave. You need about 1.7 GB of free disk space while it downloads, and 1.3 GB once it is done.',
  consentLabel: 'Download the original game files from the community archive on mega.nz.',
  startButton: 'Start download',
  ownHeading: 'Use my own files',
  ...FOLDER_COPY, // ownText, ownTextNoMemory, chooseFolderButton, copyFilesButton, reconnect*, allowButton, otherFolderButton, folderProblemText, reasons
  pause: 'Pause',
  resume: 'Resume',
  cancel: 'Cancel',
  done: 'Game files ready.',
  persistRefused: 'Your browser may clear these files if your disk gets full.',
  continueButton: 'Continue',
} as const;

const MB = 1024 * 1024;
const fmtSize = (n: number): string => (n >= 1000 * MB ? `${(n / (1024 * MB)).toFixed(1)} GB` : `${Math.round(n / MB)} MB`);
function fmtEta(s: number): string {
  if (s < 90) return `${Math.max(1, Math.round(s))} seconds`;
  const m = Math.round(s / 60);
  return m === 1 ? '1 minute' : `${m} minutes`;
}

/** "Downloading game files: {percent}% ({done} of {total}), about {eta} left." (eta clause dropped while unknown). */
export function progressLine(p: AcquisitionProgress): string {
  const pct = p.bytesTotal > 0 ? Math.min(100, Math.floor((p.bytesDone / p.bytesTotal) * 100)) : 0;
  const sizes = `${fmtSize(p.bytesDone)} of ${fmtSize(p.bytesTotal)}`;
  if (p.source === 'local') return `Copying game files: ${pct}% (${sizes}).`;
  return p.etaSeconds === null
    ? `Downloading game files: ${pct}% (${sizes}).`
    : `Downloading game files: ${pct}% (${sizes}), about ${fmtEta(p.etaSeconds)} left.`;
}

export interface FirstRunOptions {
  /** How long "Game files ready." stays up before the boot continues. */
  doneDelayMs?: number;
  /** How often to re-read state.json while a 'busy' refusal shows (another tab holds the files). */
  busyPollMs?: number;
  /** Whether another tab still holds the files' lock: true/false, or null when the browser cannot say. */
  lockHeld?: () => Promise<boolean | null>;
  pick?: () => Promise<File[] | null>;
  /** The folder picker (frontdoor/folderPicker.ts); default = the browser's showDirectoryPicker. Test seam. */
  pickFolder?: (o: { onScan(): void }) => Promise<FolderPick>;
  /** Test seams of the folder route (files/folderRoute.ts). */
  route?: FolderRouteDeps;
  doc?: Document;
  /**
   * DreamWeave step 8: the character creator's entry (onboarding/entry.ts), offered while the player consents or
   * the files download. While it is open the screen does not leave, even once the files are ready.
   */
  creator?: FirstRunCreatorEntry | null;
}

type Parts = { text: string; kind?: 'heading' | 'error' | 'note' | 'status' };

/**
 * Show the screen; resolves when the game files are in place ("Game files ready." shown, then the boot
 * continues). Rejects never: every failure is shown on the screen and the player can try again.
 */
export function showFirstRunScreen(client: GameFilesClient, opts: FirstRunOptions = {}): Promise<void> {
  const doc = opts.doc ?? document;
  const doneDelay = opts.doneDelayMs ?? 1200;
  const busyPollMs = opts.busyPollMs ?? 3000;
  const lockHeld = opts.lockHeld ?? (async (): Promise<boolean | null> => {
    try {
      const q = await (navigator as { locks?: { query(): Promise<{ held?: Array<{ name?: string }> }> } }).locks?.query();
      return q ? !!q.held?.some((l) => l.name === DATS_LOCK_NAME) : null;
    } catch { return null; }
  });
  const pick = opts.pick ?? (() => pickGameFiles());
  const G = BOOT_NOTICE_GEOMETRY;

  return new Promise<void>((resolve) => {
    const notice: BootNoticeHandle = showBootNotice(doc, {
      id: 'dreamweave-first-run', title: FIRST_RUN_COPY.title, paragraphs: [{ text: FIRST_RUN_COPY.intro, className: 'first-run-intro' }],
      buttons: [],
    });
    const plate = notice.plate;
    plate.style.width = '560px';
    plate.style.maxHeight = '92vh';
    plate.style.overflowY = 'auto';
    plate.style.textAlign = 'left';
    const lead = plate.querySelector<HTMLElement>('.boot-notice-text');
    if (lead) lead.style.maxWidth = '530px'; // the plate's 370 px text column is too narrow for this screen
    const body = doc.createElement('div');
    body.className = 'first-run-body';
    Object.assign(body.style, { width: '100%', maxWidth: '530px', marginTop: `${G.lineHeight / 2}px` });
    plate.appendChild(body);

    const para = (p: Parts, cls: string): HTMLElement => {
      const el = doc.createElement(p.kind === 'heading' ? 'div' : 'p');
      el.className = cls;
      el.textContent = p.text;
      Object.assign(el.style, { margin: `${G.lineHeight / 2}px 0 0` });
      if (p.kind === 'heading') el.style.fontWeight = 'bold';
      return el;
    };
    const button = (label: string, cls: string, onClick: () => void): HTMLButtonElement => {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = `boot-notice-button ${cls}`;
      btn.textContent = label;
      const face = (pressed: boolean): void => {
        const f = buttonFace(pressed);
        btn.style.background = f.background;
        btn.style.boxShadow = f.boxShadow;
        btn.style.textShadow = pressed ? outlineTextShadow(DEFAULT_TEXT_OUTLINE_ARGB) : 'none';
        btn.dataset.pressed = pressed ? '1' : '0';
      };
      Object.assign(btn.style, {
        boxSizing: 'border-box', minWidth: `${G.buttonWidth}px`, height: `${G.buttonHeight}px`,
        padding: `0 ${G.buttonLabelMargin + 5}px`, border: 'none', borderRadius: '0', margin: `${G.lineHeight / 2}px ${G.lineHeight / 2}px 0 0`,
        font: `16px/${G.buttonHeight}px ${BOOT_NOTICE_FONT_STACK}`, color: cssFromArgb(BOOT_NOTICE_BUTTON_LABEL_ARGB),
        cursor: 'pointer', whiteSpace: 'nowrap',
      });
      face(false);
      btn.addEventListener('mousedown', () => face(true));
      btn.addEventListener('mouseup', () => face(false));
      btn.addEventListener('mouseleave', () => face(false));
      btn.addEventListener('keydown', (e) => { if (e.key === ' ' || e.key === 'Enter') face(true); });
      btn.addEventListener('keyup', () => face(false));
      btn.addEventListener('click', onClick);
      return btn;
    };
    const setDisabled = (btn: HTMLButtonElement, disabled: boolean): void => {
      btn.disabled = disabled;
      btn.style.opacity = disabled ? '0.5' : '1';
      btn.style.cursor = disabled ? 'default' : 'pointer';
    };

    // ── the choice view ──
    const choice = doc.createElement('div');
    choice.className = 'first-run-choice';
    choice.appendChild(para({ text: FIRST_RUN_COPY.downloadHeading, kind: 'heading' }, 'first-run-heading first-run-download-heading'));
    choice.appendChild(para({ text: FIRST_RUN_COPY.downloadText }, 'first-run-download-text'));
    const consentRow = doc.createElement('label');
    consentRow.className = 'first-run-consent';
    Object.assign(consentRow.style, { display: 'flex', gap: '8px', alignItems: 'flex-start', marginTop: `${G.lineHeight / 2}px`, cursor: 'pointer' });
    const consent = doc.createElement('input');
    consent.type = 'checkbox';
    consent.className = 'first-run-consent-box';
    consent.style.marginTop = '3px';
    const consentText = doc.createElement('span');
    consentText.textContent = FIRST_RUN_COPY.consentLabel;
    consentRow.append(consent, consentText);
    choice.appendChild(consentRow);
    // A browser with a directory picker saves the download into a folder the player picks (folderRoute.ts); the browser
    // download stays one click away. Elsewhere "Start download" is the browser download, as before.
    const win = doc.defaultView ?? globalThis;
    const toFolder = canRememberFolder(win);
    if (toFolder) choice.insertBefore(para({ text: FIRST_RUN_COPY.downloadFolderText }, 'first-run-download-folder-text'), consentRow);
    const start = button(FIRST_RUN_COPY.startButton, 'first-run-start', () => startClicked());
    const browserDl = button(FIRST_RUN_COPY.browserDownloadButton, 'first-run-browser-download', () => { if (consent.checked) void runMega(); });
    // A download into a folder that stopped for a folder reason: its line, and for a folder that already has game
    // files, "Use these files" (read them in place) or "Choose a different folder" (pick again, then download).
    const dlNotice = doc.createElement('div');
    dlNotice.className = 'first-run-download-notice';
    const useFilesBtn = button(FIRST_RUN_COPY.useTheseFilesButton, 'first-run-use-files', () => { void useDownloadFolderFiles(); });
    const otherDlBtn = button(FIRST_RUN_COPY.otherFolderButton, 'first-run-other-download-folder', () => startClicked());
    const consentButtons = toFolder ? [start, browserDl, otherDlBtn] : [start];
    for (const b of consentButtons) setDisabled(b, true);
    consent.addEventListener('change', () => { for (const b of consentButtons) setDisabled(b, !consent.checked); });
    choice.appendChild(start);
    if (toFolder) choice.appendChild(browserDl);
    choice.appendChild(dlNotice);

    choice.appendChild(para({ text: FIRST_RUN_COPY.ownHeading, kind: 'heading' }, 'first-run-heading first-run-own-heading'));
    const rememberFolders = canRememberFolder(doc.defaultView ?? globalThis);
    choice.appendChild(para({ text: rememberFolders ? FIRST_RUN_COPY.ownText : FIRST_RUN_COPY.ownTextNoMemory }, 'first-run-own-text'));
    const fileInput = doc.createElement('input');
    fileInput.type = 'file';
    fileInput.multiple = true;
    fileInput.accept = '.dat';
    fileInput.className = 'first-run-file-input';
    fileInput.style.display = 'none';
    fileInput.addEventListener('change', () => { const f = [...(fileInput.files ?? [])]; fileInput.value = ''; if (f.length) void runLocal(f); });
    // The folder input: where the browser has no directory picker (read for this session only).
    const folderInput = doc.createElement('input');
    folderInput.type = 'file';
    folderInput.className = 'first-run-folder-input';
    folderInput.style.display = 'none';
    folderInput.setAttribute('webkitdirectory', '');
    folderInput.addEventListener('change', () => { const f = [...(folderInput.files ?? [])]; folderInput.value = ''; void folderPicked(pickFromFolderList(f)); });
    const folderBtn = button(FIRST_RUN_COPY.chooseFolderButton, 'first-run-choose-folder', () => { void chooseFolder(); });
    const choose = button(FIRST_RUN_COPY.copyFilesButton, 'first-run-choose', () => {
      void (async () => {
        const files = await pick().catch(() => null);
        if (files === null) fileInput.click(); // no native picker
        else if (files.length) await runLocal(files); // [] = the player cancelled the picker
      })();
    });
    choice.append(fileInput, folderInput, folderBtn, choose);

    // ── a bound folder that is not in use: reconnect, or why its files could not be used (files/folderRoute.ts) ──
    const folderNotice = doc.createElement('div');
    folderNotice.className = 'first-run-folder-notice';
    choice.insertBefore(folderNotice, choice.firstChild);
    let reconnectScreen: Extract<FolderScreen, { kind: 'reconnect' }> | null = null;
    const allowBtn = button(FOLDER_COPY.allowButton, 'first-run-allow', () => {
      const s = reconnectScreen;
      if (!s || busy || finished) return;
      // allowAccess asks the browser for permission before anything else: this click is the user gesture.
      const asked = allowAccess(s, opts.route);
      setDisabled(allowBtn, true);
      void asked.then((next) => { setDisabled(allowBtn, false); showFolderScreen(next); }, () => setDisabled(allowBtn, false));
    });
    const otherBtn = button(FOLDER_COPY.otherFolderButton, 'first-run-other-folder', () => { void chooseFolder(); });

    const errors = doc.createElement('div');
    errors.className = 'first-run-errors';
    const note = doc.createElement('p');
    note.className = 'first-run-persist-note';
    Object.assign(note.style, { margin: `${G.lineHeight / 2}px 0 0`, opacity: '0.8', fontSize: '14px', display: 'none' });
    note.textContent = FIRST_RUN_COPY.persistRefused;

    // ── the progress view ──
    const progress = doc.createElement('div');
    progress.className = 'first-run-progress';
    progress.style.display = 'none';
    const line = para({ text: '' }, 'first-run-progress-line');
    line.setAttribute('role', 'status');
    const pauseBtn = button(FIRST_RUN_COPY.pause, 'first-run-pause', () => togglePause());
    const cancelBtn = button(FIRST_RUN_COPY.cancel, 'first-run-cancel', () => { void client.cancel(); });
    const controls = doc.createElement('div');
    controls.append(pauseBtn, cancelBtn);
    progress.append(line, controls);

    // -- the creator entry (step 8): beside both views, gone once the files are ready --
    const creatorRow = doc.createElement('div');
    creatorRow.className = 'first-run-creator';
    let creatorOpen: Promise<unknown> | null = null;
    if (opts.creator) {
      const entry = opts.creator;
      const openBtn = button(entry.label, 'first-run-create-character', () => {
        if (creatorOpen) return;
        creatorOpen = entry.open().then((r) => {
          if (r === 'created') creatorRow.style.display = 'none'; // one character from here; the launcher has the rest
        }, () => { /* the creator shows its own errors */ }).finally(() => {
          creatorOpen = null;
          if (!finished) { try { openBtn.focus(); } catch { /* detached */ } }
        });
      });
      creatorRow.appendChild(openBtn);
    }

    body.append(choice, progress, creatorRow, errors, note);
    try { consent.focus(); } catch { /* a detached or headless document */ }

    let busy = false;
    let paused = false;
    let finished = false;
    let lastAction: HTMLElement = start;
    function showFolderScreen(s: FolderScreen | null): void {
      reconnectScreen = null;
      folderNotice.replaceChildren();
      if (!s || finished) return;
      if (s.kind === 'ready') { succeed({ ok: true, status: 'complete', perFile: [], state: null }); return; }
      if (s.kind === 'problem') {
        const e = para({ text: s.text, kind: 'error' }, 'first-run-folder-problem');
        e.setAttribute('role', 'alert');
        folderNotice.append(e);
        return;
      }
      reconnectScreen = s;
      folderNotice.append(
        para({ text: FOLDER_COPY.reconnectTitle, kind: 'heading' }, 'first-run-heading first-run-reconnect-heading'),
        para({ text: fill(FOLDER_COPY.reconnectText, { name: s.folderName }) }, 'first-run-reconnect-text'),
        allowBtn, otherBtn);
    }
    const showChoice = (): void => {
      choice.style.display = ''; progress.style.display = 'none'; paused = false; pauseBtn.textContent = FIRST_RUN_COPY.pause;
      lastAction.focus();
    };
    const showProgress = (local: boolean): void => {
      choice.style.display = 'none'; progress.style.display = '';
      line.textContent = local ? 'Copying game files: 0%.' : 'Downloading game files: 0%.';
      pauseBtn.style.display = local ? 'none' : '';
      (local ? cancelBtn : pauseBtn).focus();
    };
    const togglePause = (): void => {
      paused = !paused;
      if (paused) client.pause(); else client.resume();
      pauseBtn.textContent = paused ? FIRST_RUN_COPY.resume : FIRST_RUN_COPY.pause;
    };
    const unsub = client.onProgress((p) => { if (progress.style.display !== 'none') line.textContent = progressLine(p); });

    const showErrors = (lines: string[]): void => {
      errors.replaceChildren(...lines.map((l) => { const e = para({ text: l, kind: 'error' }, 'first-run-error'); e.setAttribute('role', 'alert'); return e; }));
    };
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    const stopPoll = (): void => { if (pollTimer !== null) { clearInterval(pollTimer); pollTimer = null; } };
    /** Another tab holds the files: keep re-reading state.json and carry on when it turns ready. */
    const startPoll = (): void => {
      if (pollTimer !== null || finished) return;
      pollTimer = setInterval(() => {
        void client.readState().then((state) => {
          if (finished || busy) return;
          if (bootReadiness(state).ready) { succeed({ ok: true, status: 'complete', perFile: [], state }); return; }
          // Not ready and nothing holds the files any more: the other job ended without finishing. Stop
          // waiting, drop the busy message and let the player start again.
          void lockHeld().then((held) => {
            if (held === false && !finished && !busy && pollTimer !== null) { stopPoll(); showErrors([]); }
          });
        }, () => { /* try again next tick */ });
      }, busyPollMs);
    };
    const succeed = (r: AcquisitionResult): void => {
      stopPoll();
      finished = true;
      unsub();
      choice.style.display = 'none'; progress.style.display = 'none'; errors.replaceChildren();
      creatorRow.style.display = 'none';
      const done = para({ text: FIRST_RUN_COPY.done, kind: 'status' }, 'first-run-done');
      done.setAttribute('role', 'status');
      body.insertBefore(done, note);
      // A creator still open finishes first: the boot must not pull the screen out from under it.
      const leave = (): void => { void (creatorOpen ?? Promise.resolve()).then(() => { notice.close(); resolve(); }); };
      if (r.state?.storagePersisted === false) {
        // The browser may evict these files: keep the warning up until the player has seen it.
        note.style.display = '';
        const go = button(FIRST_RUN_COPY.continueButton, 'first-run-continue', leave);
        body.insertBefore(go, note.nextSibling);
        go.focus();
      } else {
        setTimeout(leave, doneDelay);
      }
    };
    const finish = (r: AcquisitionResult): void => {
      if (r.state?.storagePersisted === false) note.style.display = '';
      if (r.ok) { succeed(r); return; }
      showChoice();
      if (r.busy) startPoll();
    };

    /** "Choose folder": the directory picker (the folder is read where it is), or the folder input where there is none. */
    async function chooseFolder(): Promise<void> {
      if (busy || finished) return;
      if (!opts.pickFolder && !canRememberFolder(doc.defaultView ?? globalThis)) { folderInput.click(); return; }
      const onScan = (): void => { showErrors([]); setDisabled(folderBtn, true); setDisabled(choose, true); showErrors([]); errors.append(para({ text: TODO_COPY.folderScanning, kind: 'status' }, 'first-run-scanning')); };
      const r = await (opts.pickFolder ?? ((o) => pickGameFolder(doc.defaultView ?? globalThis, o)))({ onScan }).catch((): FolderPick => ({ kind: 'failed' }));
      setDisabled(folderBtn, false); setDisabled(choose, false);
      if (r.kind === 'unsupported') { showErrors([]); folderInput.click(); return; }
      await folderPicked(r);
    }
    async function folderPicked(r: FolderPick): Promise<void> {
      if (busy || finished) return;
      showErrors([]);
      if (r.kind === 'files') {
        busy = true;
        try {
          const outcome = await bindPickedFolder(r, opts.route);
          if (outcome.kind === 'bound') { showFolderScreen(null); succeed({ ok: true, status: 'complete', perFile: [], state: null }); }
          else showFolderScreen({ kind: 'problem', folderName: outcome.folderName, text: outcome.text });
        } finally { busy = false; }
        return;
      }
      if (r.kind === 'cancelled') return;
      showErrors([r.kind === 'missing' ? (r.truncated ? TODO_COPY.folderTooBig : fill(TODO_COPY.folderMissing, { names: r.missing.join(', ') }))
        : r.kind === 'duplicate' ? fill(TODO_COPY.folderDuplicate, { name: r.name, folders: r.folders.join(', ') })
          : r.kind === 'empty' ? TODO_COPY.folderEmpty : TODO_COPY.folderFailed]);
    }
    // A folder bound on an earlier visit that the browser needs permission for, or whose files are no longer usable.
    void detectFolderScreen(opts.route).then((s) => showFolderScreen(s), () => undefined);

    /** The download's result, shown the same way for the browser and a folder. */
    function megaDone(r: AcquisitionResult): void {
      if (r.status === 'cancelled') { showErrors([]); finish({ ...r, ok: false }); }
      else {
        if (!r.ok) showErrors(r.error ? [r.error] : []);
        finish(r);
      }
    }
    /** The browser download ("Start download" without a directory picker, or "Download into this browser instead"). */
    async function runMega(): Promise<void> {
      if (busy || finished || !consent.checked) return;
      busy = true; stopPoll(); lastAction = start; showErrors([]); dlNotice.replaceChildren(); showProgress(false);
      try {
        megaDone(await client.start({ source: 'mega', consent: true }));
      } finally { busy = false; }
    }
    /**
     * "Start download" (and "Choose a different folder" after a folder refusal). With a directory picker it opens FIRST,
     * inside the click (nothing is awaited before it); a cancelled picker changes nothing.
     */
    function startClicked(): void {
      if (busy || finished || !consent.checked) return;
      const picking = pickDownloadFolder(win);
      if (!picking) { void runMega(); return; }
      busy = true;
      void picking.then(async (p) => {
        busy = false;
        if (p.kind === 'cancelled') return;
        if (p.kind === 'failed') { showErrors([p.text]); return; }
        await runFolderMega(p.handle);
      });
    }
    let downloadFolder: FolderTargetHandle | null = null;
    async function runFolderMega(handle: FolderTargetHandle): Promise<void> {
      if (busy || finished) return;
      busy = true; stopPoll(); lastAction = start; showErrors([]); dlNotice.replaceChildren();
      let shown = false;
      let out: FolderDownloadOutcome;
      try {
        out = await startFolderDownload(client, handle, { deps: opts.route, onStarting: () => { shown = true; showProgress(false); } });
      } finally { busy = false; }
      if (out.kind === 'result') { megaDone(out.result); return; }
      if (shown) showChoice();
      downloadFolder = handle;
      const line = para({ text: out.notice.text, kind: 'error' }, 'first-run-error first-run-download-problem');
      line.setAttribute('role', 'alert');
      dlNotice.replaceChildren(line, ...(out.notice.useFiles ? [useFilesBtn, otherDlBtn] : []));
    }
    /** "Use these files": read the folder's own game files in place (folderRoute.useFolderFiles, the install route). */
    async function useDownloadFolderFiles(): Promise<void> {
      const handle = downloadFolder;
      if (!handle || busy || finished) return;
      busy = true;
      try {
        const outcome = await useFolderFiles(handle, opts.route);
        dlNotice.replaceChildren();
        if (outcome.kind === 'bound') { downloadFolder = null; succeed({ ok: true, status: 'complete', perFile: [], state: null }); }
        else showFolderScreen({ kind: 'problem', folderName: outcome.folderName, text: outcome.text });
      } finally { busy = false; }
    }
    async function runLocal(files: File[]): Promise<void> {
      if (busy || finished) return;
      busy = true; stopPoll(); lastAction = choose; showErrors([]); showProgress(true);
      try {
        const r: LocalImportResult = await client.start({ source: 'local', files });
        if (!r.ok) {
          const perFile = r.files.filter((f) => f.error).map((f) => f.error as string);
          showErrors(perFile.length ? perFile : r.error ? [r.error] : []);
        }
        finish(r);
      } finally { busy = false; }
    }
  });
}
