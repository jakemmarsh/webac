// Types for tools/lib/ac1999-seed-freshness.mjs (is the live AC1999 server seed behind upstream?).
export const AC1999_UPSTREAM_PROJECT: string;
export const AC1999_MIGRATIONS_PATH: string;
export const PATCH_ITERATION_BASE: number;
export const AC1999_SEED_SERVER_ID: string;
export const AC1999_POINTER_URL: string;
export const AC1999_REFRESH_COMMAND: string;
export const AC1999_AUTOSYNC_COMMAND: string;
export const AC1999_AUTOSYNC_LOG: string;
export const AC1999_AUTOSYNC_HINT: string;
export interface UpstreamLevel { migration: number; name: string; iteration: number }
export interface SeedEntry { key?: string; iterations?: { portal?: number; cell?: number } }
export type Freshness = { state: 'current' | 'stale' | 'missing' | 'ahead'; line: string; live: { portal: number; cell: number } | null };
export type FetchLike = (url: string) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;
export function upstreamLevelFromMigrations(names: readonly string[]): UpstreamLevel | null;
export function seedFreshness(pointer: { serverSeeds?: Record<string, SeedEntry> }, upstream: UpstreamLevel, serverId?: string): Freshness;
export function fetchUpstreamMigrations(fetchFn?: FetchLike): Promise<string[]>;
export function fetchLivePointer(url?: string, fetchFn?: FetchLike): Promise<{ serverSeeds?: Record<string, SeedEntry> }>;
export function main(log?: (line: string) => void, fetchFn?: FetchLike): Promise<number>;
