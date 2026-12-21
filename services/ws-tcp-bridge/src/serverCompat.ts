/**
 * Era / compatibility overlay for the launcher's world list (GET /servers).
 *
 * Servers.xml has no era field (docs/release-plan.md, "Server list"). ACE and
 * ClassicACE servers' eras are detected live from the login version they
 * accept (eraDetect.ts), and a detection result overrides an era named here
 * (serverDirectory.withDetection). An era here is the fallback until
 * detection answers (a known ClassicACE world that was offline), and the
 * only source for servers that can't be detected (GDL-Classic has no
 * version check) or whose era is a detected era's login on the world's own
 * DAT files (Dark Destiny: `loginEra`, which detection confirms). The client loads that era's DATs and login for them
 * (docs/dark-majesty-support.md); GDL/GDLE servers speak
 * the same EoL protocol but have not been played end to end yet
 * (RELEASE.gdle-e2e-session), so they carry a beta label.
 *
 * Keyed by Servers.xml id (case-insensitive). Evidence for each entry is the
 * listing's own description, 2026-10-04 snapshot of acresources/serverslist.
 * `registration` is a per-server note for worlds that do not create accounts
 * on first login, and `registrationUrl` the page where players register (the
 * launcher links it); add one only with a source (the server's site or Discord).
 */

export type Compat = 'ok' | 'beta' | 'incompatible';

export interface CompatEntry {
  compat: Compat;
  /**
   * The era profile the server needs (packages/renderer/src/era/EraProfiles.ts);
   * absent = end of retail. The client loads that era's DATs and login.
   */
  era?: string;
  /**
   * The era live detection finds for this world when `era` is that era's
   * login on the world's own DAT set (Dark Destiny: Infiltration's "i104" on
   * its operators' files). The login probe (eraDetect.ts) names a version
   * literal, so it can only ever answer `loginEra`; that answer confirms
   * `era` instead of replacing it (serverDirectory.withDetection). Any other
   * answer (the world moved to another ruleset) replaces it as usual.
   */
  loginEra?: string;
  /** Short reason shown as a chip in the launcher's world details. */
  note?: string;
  /**
   * compat 'incompatible' only: one sentence saying why nobody can play
   * there from webAC, shown in the world details and when ENTER is refused
   * (DirectoryEntry.compatReason). A page that predates it refuses ENTER
   * on `compat` alone.
   */
  reason?: string;
  /** One line telling a new player to register before the first login. */
  registration?: string;
  /** Where to register (http/https); the launcher links it. */
  registrationUrl?: string;
  /**
   * A short warning (at most the 2 lines the launcher's details box has, the
   * length of the Reefcull registration note) for a world players CAN enter
   * but where something they'd expect doesn't work from webAC. Shown in warn
   * colour where the new-player hint goes. Unlike `reason` it never refuses
   * ENTER.
   */
  warning?: string;
  /**
   * The world's per-address rules: it caps accounts created from, sessions
   * online at once from, or characters in the world at once from one IP
   * address. A world property, not an era's: every webAC player reaches it
   * from the bridge's single address, so the caps apply to all webAC players
   * together. The client reads the world's refusals in that light (a
   * ClientLogOnFailed is a refused new account, a ServerFull is the session
   * cap: renderer launcher/worldDirectory.ts loginFailureText; a
   * "character still in the world" on entering is another webAC player's
   * character: session/InWorldHolder.ts). An egress world
   * (BRIDGE_EGRESS_SERVERS) drops it: there the bridge applies the rules per
   * real player address (serverDirectory.buildDirectory). docs/per-ip-worlds.md.
   */
  perIpLimits?: PerIpLimits;
}

/** Per-address caps (0 = unlimited), as the server's own config names them where it has one. */
export interface PerIpLimits {
  /** Accounts ever created from one address (AC1999: max_accounts_per_ip). */
  accounts: number;
  /** Clients online at once from one address (AC1999: max_sessions_per_ip). */
  sessions: number;
  /**
   * Characters in the world at once from one address (DreamWeave): logins
   * pass, and the enter is refused with CharacterError 0x0D
   * (EnterGameCharacterInWorld). Absent = no such rule (0).
   */
  characters?: number;
}

export interface CompatOverlay {
  /** By server id (lower-cased on lookup). Wins over `byEmu`. */
  byId: Record<string, CompatEntry>;
  /** By Servers.xml `emu` value (upper-cased on lookup). */
  byEmu: Record<string, CompatEntry>;
}

/**
 * Classic (Dark Majesty) servers: the client loads the era's DAT set and
 * login (docs/dark-majesty-support.md). Beta until each has been played end
 * to end against the live server (only local GDL-Classic / ClassicACE so far).
 */
/**
 * The launcher chip for every classic (pre-Throne of Destiny) world, whatever
 * its data set (Classic Dereth, ClassicACE Infiltration or CustomDM): the era
 * players know by name, as the servers' own listings say ("A PVE Dark Majesty
 * server"). Jake, 2026-10-06: "Infiltration" (a Feb 2005 patch) meant nothing.
 */
export const CLASSIC_ERA_NOTE = 'Dark Majesty era';

/**
 * Classic Dereth 1.0 data (no Salvaging skill): the client serves the 1.1
 * set's SkillTable without it (renderer era/EraProfiles.ts
 * 'classic-dereth-1-0'). Both sets report the same DDD iterations, so only
 * the server's refusal tells them apart: Snowreap answered every 1.1 create
 * (Salvaging trained) with Corrupt (Jake, 2026-10-11), and so does Seedsow
 * (same host): on 2026-10-12 a create with Salvaging trained got Corrupt (5)
 * and the same create without it got Ok, one account, minutes apart
 * (tools/probe-gdl-chargen.ts). Classic Dereth 1.1 ('classic-dereth') stays
 * the era of a GDL-Classic server on its README's 1.1 set (our local one).
 */
const CLASSIC_DERETH_1_0: CompatEntry = { compat: 'beta', note: CLASSIC_ERA_NOTE, era: 'classic-dereth-1-0' };
const CLASSICACE_CUSTOMDM: CompatEntry = { compat: 'beta', note: CLASSIC_ERA_NOTE, era: 'classicace-customdm' };

/** The Nov 1999 launch world (AC1999 servers; docs/ac1999-support-scope.md). */
export const AC1999_ERA = 'ac1999-retail';
/**
 * The launcher chip for every AC1999 world, in player terms like
 * CLASSIC_ERA_NOTE ("Dark Majesty era"): the era as it launched.
 */
export const AC1999_ERA_NOTE = '1999 launch era';
/**
 * AC1999 servers are not in Servers.xml; the bridge lists them itself
 * (serverList.ac1999Overlay) with emu "AC1999". They speak the 1999 protocol
 * (one UDP port), so beta until one has been played end to end through us.
 */
export const AC1999_COMPAT: CompatEntry = { compat: 'beta', note: AC1999_ERA_NOTE, era: AC1999_ERA };

/**
 * The public AC1999 server (ac1999.cobradragon.com) since upstream commit
 * 11e7463f "Enforce a two account limit" (2026-10-12): max_accounts_per_ip=2
 * and max_sessions_per_ip=2 (Server/Bin/server.cfg.example; DatabaseIO.cpp
 * CreateAccount counts accounts.created_ip_address, Network.cpp
 * AcceptClientLogin counts live clients). The bridge's one egress address
 * used its two accounts long ago, so a new account through webAC is refused
 * with STR_LOGIN_FAILED (ClientLogOnFailed; a fresh account through the
 * production bridge, 2026-10-13), and a third webAC player online at once
 * gets STR_LOGIN_SERVER_FULL. Existing accounts still log in, so the world
 * stays enterable. An `ip_limit_overrides` row for the bridge's address lifts
 * both (docs/operators.md); drop `perIpLimits` and `warning` once it exists.
 * Only the public id: our local server (ac1999-local) keeps AC1999_COMPAT.
 */
export const AC1999_PUBLIC_COMPAT: CompatEntry = {
  ...AC1999_COMPAT,
  warning: "Existing accounts only: webAC can't create new ones here yet.",
  perIpLimits: { accounts: 2, sessions: 2 },
};

/**
 * DreamWeave (ACE, modified): one character in the world per source address.
 * Prod bridge logs 2026-11-02..07 (BUG.dreamweave-per-ip-enter, progress.md
 * 2026-11-07): every enter it refused with 0x0D outside a reconnect came
 * while another webAC session was in its world, every enter with none in got
 * in, and no two webAC characters were ever in at once. Logins are not capped:
 * two sessions from the bridge's one address reached the character list at
 * once (11-03 18:49 and 22:04, while a third was in the world), and new
 * accounts were made through webAC all week (char_list count=0, then
 * chargen). So accounts 0, sessions 0, characters 1. The client says another
 * webAC player is in the world instead of retail's "one of your characters".
 * Per-session egress (BRIDGE_EGRESS_SERVERS `1f069f0d-…:1`) drops both, as
 * for AC1999.
 */
export const DREAMWEAVE_COMPAT: CompatEntry = {
  compat: 'ok',
  // Fits the launcher's 2-line details note (shorter than Reefcull's registration line).
  warning: 'Only one webAC player can be in this world at a time.',
  perIpLimits: { accounts: 0, sessions: 0, characters: 1 },
};

/**
 * JawnTide (ACE, a DocTide fork; play.jawntide.com:9000): "Max 2 accounts per
 * person logged in at a time. No VPNs or proxies." (its login popup,
 * 2026-12-18; a chat line the same day says 3, so the stricter 2 is used).
 * From the old Railway address every webAC login was booted (prod logs
 * 2026-10-22..29: 9 login_refused, token boot_other, 0 char_list), so it was
 * refused as a VPN block (COMPAT.jawntide-vpn-block). From the AWS address,
 * 2026-12-18, tools/probe-world-access.ts --only JawnTide --recheck-blocked
 * made a fresh account and character and stayed in the world for the whole
 * listen with no boot, so it is enterable again (COMPAT.jawntide-open).
 * The per-person rule is counted per source address, which every webAC player
 * would share: sessions 2. No account-creation cap is known (accounts 0).
 * Per-session egress (BRIDGE_EGRESS_SERVERS `19c05a84-…:2`) drops the
 * warning and the limits, as for AC1999 and DreamWeave: the bridge then lets
 * two sessions in per real player address. If its boots return
 * (boot_vpn_blocked / boot_address_limit from this world: docs/monitoring.md),
 * refuse it again (REOPENED WORLDS, below).
 */
export const JAWNTIDE_COMPAT: CompatEntry = {
  compat: 'ok',
  // Fits the launcher's 2-line details note, like DreamWeave's.
  warning: 'Only two webAC players can be on this world at a time.',
  perIpLimits: { accounts: 0, sessions: 2 },
};

/**
 * Levistras (ACE, end of retail): three sessions online at once per source
 * address (BUG.levistras-per-ip-session-cap). Prod bridge logs 2026-12-20
 * 01:07-01:12Z: three webAC sessions (three accounts, three browsers) were in
 * its world; a fourth player's login was refused nine times in five minutes
 * with CharacterError 0x15 (LogonServerFull), and a fresh throwaway login
 * through playwebac.com at 01:14Z got the same refusal while the world list
 * showed 76 online, so the world itself was not full. ACE sends that code for
 * its per-address cap (NetworkManager.cs:119-143,
 * MaximumAllowedSessionsPerIPAddress: a login is let in while the address has
 * fewer sessions than the cap). The world's own description says "2 account
 * limit"; what was observed is three in and the fourth refused, so sessions 3.
 * No account-creation cap is known (accounts 0).
 * The client reads the 0x15 at login as the shared rule
 * (renderer launcher/worldDirectory.ts loginFailureText). Per-session egress
 * (BRIDGE_EGRESS_SERVERS `689438de-…:3`) would drop both, as for the others;
 * it is not set (docs/per-ip-worlds.md).
 */
export const LEVISTRAS_COMPAT: CompatEntry = {
  compat: 'ok',
  // Fits the launcher's 2-line details note, like DreamWeave's.
  warning: 'Only three webAC players can be on this world at a time.',
  perIpLimits: { accounts: 0, sessions: 3 },
};

/**
 * POLICY.no-automation-worlds — worlds whose operators forbid botting / macroing. On these everything of
 * webAC's that acts for the player is off for every account, whatever the account allowlists say
 * (BRIDGE_AUTOMATION_ACCOUNTS / BRIDGE_PREVIEW_ACCOUNTS / BRIDGE_MCP_ACCOUNTS): the bridge answers the
 * page's `routines` request with no token and the policy (server.ts), refuses the world's /routines store
 * (routines.ts), and the Claude connector refuses pairing, attaching and every tool call for a tab there
 * (mcpHttp.ts). The page keeps what only shows information (the plugin bar, maps, trackers, HUDs) and takes
 * down what acts (renderer agent/ServerAutomationPolicy.ts; Jake, 2026-12-21: "only forbid literal automation,
 * not informational stuff"). A world property, not an era's or an account's.
 *
 * Keyed by Servers.xml id (lower-case). An entry needs evidence from the server's own operators: its
 * server-list description, its site or Discord rules, or the operator asking (docs/operators.md), with
 * the date it was read. An operator's change can be applied without a code deploy:
 * BRIDGE_NO_AUTOMATION_SERVERS (parseNoAutomationServers). docs/automation-and-plugins.md, "Server policy".
 */
export interface NoAutomationWorld {
  /** The world's name, for readers of this list. */
  name: string;
  /** What the operators said, and where. */
  evidence: string;
  /** When it was read (YYYY-MM-DD). */
  date: string;
}

export const NO_AUTOMATION_WORLDS: Readonly<Record<string, NoAutomationWorld>> = {
  '689438de-0109-4a01-9d2b-d47c0b2bc0e9': {
    name: 'Levistras',
    evidence: 'Its own description in the public server list (acresources/serverslist Servers.xml): "A 100% Botting-Free PvE Server! Open access! 2 account limit"',
    date: '2026-12-21',
  },
};

/** The policy's closed token (the routines answer's `policy`, the page's `automation_offered` telemetry). */
export const NO_AUTOMATION_POLICY = 'no-automation';
/** The routines answer's `reason` and the /routines store's refusal. */
export const NO_AUTOMATION_REASON = 'this server does not allow automation';
/** The one line the page shows a player who reaches for something that acts there (the routines answer's `policyMessage`). */
export const NO_AUTOMATION_PAGE_LINE = "This server doesn't allow automation, so webAC's macros and Claude tools are off here.";
/** What the Claude connector answers for a tab on such a world (a pairing code, `/automation claude on`, every tool call, ac_status). */
export const NO_AUTOMATION_CONNECTOR_LINE = "This server does not allow automation; webAC's Claude tools are off here.";
/** The launcher's details note for such a world with no other warning (serverDirectory.buildDirectory). */
// Jake's wording (2026-12-21) was "No automation: macros and Claude tools are off here; information tools still work.";
// the note has two lines (about 64 characters on playwebac.com), and the chip beside it already says "No automation".
export const NO_AUTOMATION_LAUNCHER_LINE = 'No macros or Claude tools here; information tools still work.';
/** The launcher's meta-row chip for such a world. */
export const NO_AUTOMATION_NOTE = 'No automation';

/**
 * The worlds where automation is off: the committed list, changed by BRIDGE_NO_AUTOMATION_SERVERS, a
 * comma-separated list of server ids (the routines server key: a Servers.xml id, or `local-<era>` on a
 * pinned bridge). A bare id adds a world; `-<id>` takes a committed one off (its operators allow
 * automation again) until the list itself is edited. Unset or empty: the committed list. Lower-cased.
 */
export function parseNoAutomationServers(spec: string | undefined, committed: Readonly<Record<string, NoAutomationWorld>> = NO_AUTOMATION_WORLDS): Set<string> {
  const out = new Set(Object.keys(committed).map((k) => k.toLowerCase()));
  for (const part of (spec ?? '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean)) {
    if (part.startsWith('-')) out.delete(part.slice(1).trim());
    else out.add(part);
  }
  return out;
}

/** The server part of a relay / routines account key (`server:account`, relay.ts accountKey). */
export function serverOfAccountKey(key: string): string {
  const i = key.lastIndexOf(':');
  return (i < 0 ? key : key.slice(0, i)).toLowerCase();
}

/**
 * Eras the end-of-retail login probe (eraDetect.ts) must never touch: a 1999
 * server speaks another protocol and auto-creates an account for any login.
 */
export const NO_PROBE_ERAS: ReadonlySet<string> = new Set([AC1999_ERA]);

const GDLE_BETA: CompatEntry = { compat: 'beta', note: 'GDLE: beta' };

/**
 * GDLE worlds whose accounts exist only after a web-form registration (email
 * plus reCAPTCHA; first-login auto-create is off): a fresh account's login
 * just times out. Source: gdleac.com "Step 4: Account Creation" links each
 * world's form, and the forms say not to use capital letters
 * (docs/gdle-compat.md, "Public servers").
 */
function gdleWebRegistration(name: string, url: string): CompatEntry {
  return {
    ...GDLE_BETA,
    registration: `Register on the ${name} website first (lower-case names only).`,
    registrationUrl: url,
  };
}

/**
 * REOPENED WORLDS. No world is refused for a VPN / proxy check today.
 *
 * From 2026-10-12 three worlds' anti-VPN / IP-reputation checks refused the
 * hosted bridge's address (then Railway's), so every webAC player, and each
 * was listed `compat: 'incompatible'`, note "Blocks webAC", with the reason
 * "Its VPN check refuses webAC players. We're working on a fix." (the
 * launcher refused ENTER with it instead of leaving players held in portal
 * space or booted at login):
 * - Conquest (2d7bfb40-7726-4951-b65f-b4948807e602), blocked 2026-10-12: in
 *   the world, chat "VPN/Proxy connections are not permitted on this server.
 *   Please disconnect from your VPN and try again.", held in portal space.
 *   Still refused on the 2026-11-23 recheck. Reopened 2026-12-18.
 * - AChard (9d17ce44-7db5-40c1-b7bb-a01c9de21d00), blocked 2026-10-12: at
 *   login, "You have been booted from Asheron's Call Connections from VPN /
 *   proxy disallowed by server policy." Still refused on the 2026-11-23
 *   recheck. Reopened 2026-12-18.
 * - JawnTide, blocked 2026-10-29, reopened 2026-12-18 with a per-address rule
 *   (JAWNTIDE_COMPAT).
 * The 2026-12-18 survey (tools/probe-world-access.ts --recheck-blocked
 * through playwebac.com from the AWS address, a fresh account and character
 * on each) entered Conquest and AChard in about 45 s with no boot and no
 * VPN / proxy text; neither stated a per-address rule, so they have no entry
 * here and ride the default: compat ok on the shared address, no
 * perIpLimits (COMPAT.conquest-achard-open).
 *
 * If a world's check refuses webAC again (a boot_vpn_blocked /
 * boot_address_limit token from it, or a run of boot_other with no
 * char_list: docs/monitoring.md), list it in SERVER_COMPAT.byId again as an
 * `incompatible` entry with that note and reason (CompatEntry.reason;
 * serverDirectory.withDetection keeps the reason over era detection), and
 * take it out of BRIDGE_EGRESS_SERVERS if it is there. docs/operators.md,
 * "If your world blocks VPNs or proxies".
 */

/**
 * Dark Destiny (ClassicACE, Infiltration ruleset: "Hybrid classic/custom
 * experience. Diverts from Infiltration"): its operators publish their own
 * DAT releases, and its DDD handshake boots a client whose iterations differ
 * from the server's (ClassicACE DDDHandler.cs DDD_InterrogationResponse:
 * " because The location you are attempting to enter is not present in your
 * data files" for a client behind; prod 2026-11-03, telemetry token
 * boot_dat_location_missing). webAC hosts the release as the 'darkdestiny'
 * era's set (renderer era/EraProfiles.ts; Jake's OK, 2026-12-09), so the
 * world is entered on that era. It answers Infiltration's "i104", which
 * detection reads as 'classicace-infiltration' (`loginEra`): that confirms
 * this entry, never replaces it. When the operators ship a newer release the
 * boot returns until the new set is hosted: tools/monitor/check.sh names it
 * (docs/dark-majesty-support.md, "Publishing a new Dark Destiny release").
 */
export const DARK_DESTINY_ERA = 'darkdestiny';
export const DARK_DESTINY: CompatEntry = { compat: 'beta', note: CLASSIC_ERA_NOTE, era: DARK_DESTINY_ERA, loginEra: 'classicace-infiltration' };

export const SERVER_COMPAT: CompatOverlay = {
  byId: {
    // "A PVE Dark Majesty server must use classic AC .dats"
    '394c58d0-885d-466b-b17f-d7e0b96fe3e2': CLASSIC_DERETH_1_0, // Seedsow (1.0 data, 2026-10-12)
    // "A PVP Dark Majesty server must use classic AC .dats"
    'eea962c0-cf9f-481e-9736-0eb058acc1d8': CLASSIC_DERETH_1_0, // Snowreap
    // ClassicACE: detected live once they answer; until then, their listings'
    // own words. "ACE-Classic Dark Majesty era custom PVE server"
    '4db379b0-587a-4775-9b7f-879e0f15ba4b': CLASSICACE_CUSTOMDM, // Dekarutide
    // "... CustomDM Client ..." (its public fork expects "c111"; detection corrects it)
    '3f1f41ec-c7fd-4ed9-b47d-25b0d94219c1': CLASSICACE_CUSTOMDM, // Unfamiliar Shores
    // Web-form registration only (byId wins over byEmu, so these repeat GDLE_BETA).
    'a7502ac9-0cec-4caf-b81c-b3eb40a4689a': gdleWebRegistration('Reefcull', 'http://reefcull.gdleac.com/'),
    'f023fbf9-caab-4745-8205-81c4d7c061ad': gdleWebRegistration('Harvestbud', 'http://harvestbud.gdleac.com/'),
    // Conquest and AChard were refused here as VPN blocks 2026-10-12..12-18
    // (REOPENED WORLDS, above); they have no entry now.
    // Up to two accounts logged in per person (JAWNTIDE_COMPAT); its VPN check
    // no longer refuses the bridge (2026-12-18).
    '19c05a84-551c-428e-859e-9ea2fd06592e': JAWNTIDE_COMPAT, // JawnTide
    // Its own DAT releases, hosted as the 'darkdestiny' era (DARK_DESTINY).
    '0c4eec44-a1cc-44b9-84b3-9df3e283e54b': DARK_DESTINY, // Dark Destiny
    // Two accounts / two sessions per IP (AC1999_PUBLIC_COMPAT). serverList.AC1999_PUBLIC_SERVER.id.
    ac1999: AC1999_PUBLIC_COMPAT,
    // Three sessions online per address (LEVISTRAS_COMPAT).
    '689438de-0109-4a01-9d2b-d47c0b2bc0e9': LEVISTRAS_COMPAT, // Levistras
    // One character in the world per address (DREAMWEAVE_COMPAT).
    '1f069f0d-1b2a-421b-a723-297486a82cd7': DREAMWEAVE_COMPAT, // DreamWeave
  },
  byEmu: {
    GDL: GDLE_BETA,
    GDLE: GDLE_BETA,
    AC1999: AC1999_COMPAT,
  },
};

export function compatFor(id: string, emu: string, overlay: CompatOverlay = SERVER_COMPAT): CompatEntry {
  return overlay.byId[id.toLowerCase()] ?? overlay.byEmu[emu.toUpperCase()] ?? { compat: 'ok' };
}
