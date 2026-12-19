// Types for tools/lib/tool-key.mjs (the tool key our non-browser tools send the production bridge).
type Env = Record<string, string | undefined>;
export const TOOL_KEY_HEADER: 'x-webac-tool-key';
export function toolKeyFilePath(env?: Env): string | null;
export function readToolKey(env?: Env, warn?: (line: string) => void): string;
export function isOwnBridge(url: string | URL, env?: Env): boolean;
export function toolKeyHeaders(url: string | URL, env?: Env, warn?: (line: string) => void): Record<string, string>;
