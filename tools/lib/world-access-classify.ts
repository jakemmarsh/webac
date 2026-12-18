/**
 * world-access-classify — reads a world's server text (MOTD, chat lines, boot
 * reasons, the client's failure text) for tools/probe-world-access.ts: did the
 * world REFUSE us, or only state a rule?
 *
 * 2026-12-18 (COMPAT.jawntide-open): the probe reported JawnTide `in-world
 * BLOCKED` while the character stood in the world unbooted, because the old
 * single pattern matched the words "VPN" and "proxy" in its welcome notice
 * ("Max 2 accounts per person logged in at a time. No VPNs or proxies."). A
 * rules notice names what is forbidden; a refusal says it happened to this
 * connection. Only the second is a block.
 */

/**
 * Wording of a refusal: the server acted on this connection. Conquest's chat
 * line ("VPN/Proxy connections are not permitted on this server. Please
 * disconnect from your VPN and try again."), AChard's boot ("You have been
 * booted from Asheron's Call Connections from VPN / proxy disallowed by
 * server policy."), and per-address caps as servers word them.
 */
export const REFUSAL_PATTERN = new RegExp([
  'not (?:permitted|allowed)',
  'disallowed',
  'you (?:have been|were|are) (?:booted|banned|blocked|disconnected)',
  'has been (?:banned|blocked)',
  'disconnect from your vpn',
  'too many (?:connections|accounts|sessions|characters)',
  '(?:connection|login|access) (?:was |has been )?(?:refused|denied|rejected)',
].join('|'), 'i');

/** A rule the world states (worth reading, not a block): VPNs / proxies, or accounts per person / address. */
export const RULES_NOTICE_PATTERN = /vpn|prox(?:y|ies)|accounts? per (?:person|ip|address|household)|per ip\b|same ip|multiple accounts/i;

export type ServerTextKind = 'refusal' | 'rules-notice' | 'other';

export function classifyServerText(text: string): ServerTextKind {
  if (REFUSAL_PATTERN.test(text)) return 'refusal';
  return RULES_NOTICE_PATTERN.test(text) ? 'rules-notice' : 'other';
}

/** The probe's verdict over everything a world sent plus the client's failure text. */
export function classifyWorldAccess(serverText: readonly string[], failure?: string): { blocked: boolean; refusals: string[]; rules: string[] } {
  const refusals = serverText.filter((s) => classifyServerText(s) === 'refusal');
  const rules = serverText.filter((s) => classifyServerText(s) === 'rules-notice');
  return { blocked: refusals.length > 0 || (failure !== undefined && REFUSAL_PATTERN.test(failure)), refusals, rules };
}
