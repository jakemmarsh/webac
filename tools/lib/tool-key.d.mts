// Types for tools/lib/tool-key.mjs (the tool key our non-browser tools send the production bridge).
export const TOOL_KEY_HEADER: 'x-webac-tool-key';
export function toolKeyHeaders(url: string | URL, env?: Record<string, string | undefined>): Record<string, string>;
