// Types for tools/lib/r2-direct-upload.mjs (a small staged set straight to R2 with wrangler@4).
export const R2_BUCKET: string;
export const CDN_BASE: string;
export const WRANGLER: string[];
export const LOGIN_COMMAND: string;
export const OBJECT_CACHE_CONTROL: string;
export const POINTER_CACHE_CONTROL: string;
export interface StagedKey { key: string; file: string }
export interface Stage { objects: StagedKey[]; pointer: StagedKey }
export type Exec = (file: string, args: string[]) => { code: number; out: string } | Promise<{ code: number; out: string }>;
export type FetchBytes = (url: string) => { status: number; bytes: Uint8Array } | Promise<{ status: number; bytes: Uint8Array }>;
export interface UploadDeps { exec?: Exec; fetch?: FetchBytes; read?: (file: string) => Uint8Array | Promise<Uint8Array>; log?: (line: string) => void }
export interface UploadResult { ok: boolean; step: 'whoami' | 'exists' | 'put' | 'verify' | 'pointer-put' | 'pointer-verify' | 'done'; written: string[]; skipped: string[]; message: string }
export function putArgs(key: string, file: string, kind: 'object' | 'pointer'): string[];
export function stagedKeys(stageDir: string, readdir?: (dir: string) => string[]): Stage;
export function defaultExec(file: string, args: string[]): { code: number; out: string };
export function curlFetch(url: string): { status: number; bytes: Uint8Array };
export function directUpload(stage: Stage, deps?: UploadDeps): Promise<UploadResult>;
export function wranglerLoggedIn(exec?: Exec): Promise<boolean>;
export function main(argv?: string[], deps?: UploadDeps & { readdir?: (dir: string) => string[] }): Promise<number>;
