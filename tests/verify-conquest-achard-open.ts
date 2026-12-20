/**
 * COMPAT.conquest-achard-open (2026-12-18) — Conquest and AChard are playable
 * again, as plain ACE worlds on the shared bridge address.
 *
 * Both were refused as VPN blocks from 2026-10-12, when their anti-VPN checks
 * caught the hosted bridge's old Railway address (Conquest: a chat line and a
 * hold in portal space; AChard: a boot at login), and both still refused on
 * the 2026-11-23 recheck. The 2026-12-18 survey
 * (tools/probe-world-access.ts --recheck-blocked through playwebac.com from
 * the AWS address, a fresh account and character on each) entered both in
 * about 45 s with no boot and no VPN / proxy text, and neither stated a
 * per-address rule. Their overlay entries are gone, and so is the shared
 * VPN-block entry, which no world used any more.
 *
 * World data only: the rows ride the same shared paths in every era
 * (serverCompat.compatFor, serverDirectory.buildDirectory, the launcher's
 * World). The other worlds' notes and rules are pinned unchanged here: a
 * removed block must not take anything else with it.
 */
import { describe, it, expect } from 'vitest';
import {
  compatFor, SERVER_COMPAT, JAWNTIDE_COMPAT, DREAMWEAVE_COMPAT, AC1999_PUBLIC_COMPAT, DARK_DESTINY,
} from '../services/ws-tcp-bridge/src/serverCompat';
import { buildDirectory, withDetection } from '../services/ws-tcp-bridge/src/serverDirectory';
import type { ServerEntry } from '../services/ws-tcp-bridge/src/serverList';
import { worldFromEntry, worldEnterBlock, type World } from '../packages/renderer/src/launcher/worldDirectory';
import { matchUrlWorld } from '../packages/renderer/src/launcher/urlLogin';
import { classifyServerText, classifyWorldAccess } from '../tools/lib/world-access-classify';
// @ts-expect-error -- a plain .mjs tool without type declarations
import { worksLabel } from '../tools/site/facts.mjs';

const CONQUEST_ID = '2d7bfb40-7726-4951-b65f-b4948807e602';
const ACHARD_ID = '9D17CE44-7DB5-40C1-B7BB-A01C9DE21D00'; // Servers.xml spells it upper-case
const JAWNTIDE_ID = '19c05a84-551c-428e-859e-9ea2fd06592e';
const DREAMWEAVE_ID = '1f069f0d-1b2a-421b-a723-297486a82cd7';
const DARK_DESTINY_ID = '0c4eec44-a1cc-44b9-84b3-9df3e283e54b';
const REEFCULL_ID = 'a7502ac9-0cec-4caf-b81c-b3eb40a4689a';
const HARVESTBUD_ID = 'f023fbf9-caab-4745-8205-81c4d7c061ad';
const COLDEVE_ID = 'a94b42cb-898c-4209-9246-82d21211aac1';

const entry = (id: string, name: string, emu = 'ACE'): ServerEntry => ({ id, name, emu, host: `${name.toLowerCase().replace(/\W/g, '')}.example`, port: 9000, source: 'list' });
const LIST: ServerEntry[] = [
  entry(CONQUEST_ID, 'Conquest'), entry(ACHARD_ID, 'AChard'), entry(COLDEVE_ID, 'Coldeve'),
  entry(JAWNTIDE_ID, 'JawnTide'), entry(DREAMWEAVE_ID, 'DreamWeave'), entry(DARK_DESTINY_ID, 'Dark Destiny'),
  entry(REEFCULL_ID, 'Reefcull', 'GDLE'), entry(HARVESTBUD_ID, 'Harvestbud', 'GDLE'),
  entry('ac1999', 'AC1999', 'AC1999'),
];

/** The bridge's rows for LIST, through the JSON GET /servers sends. */
function feedRows(egressWorlds?: Set<string>): Record<string, any> {
  const rows = JSON.parse(JSON.stringify(buildDirectory(LIST, new Map(), new Map(), { now: 0, egressWorlds }))) as Array<Record<string, any>>;
  return Object.fromEntries(rows.map((r) => [r.name, r]));
}
/** The launcher's Worlds for those rows. */
function launcherWorlds(): World[] {
  return Object.values(feedRows()).map((r) => worldFromEntry(r)).filter((w): w is World => w !== null);
}

describe('COMPAT.conquest-achard-open — the overlay', () => {
  it('neither world has an entry: each reads as any ACE world, in either id casing', () => {
    for (const id of [CONQUEST_ID, CONQUEST_ID.toUpperCase(), ACHARD_ID, ACHARD_ID.toLowerCase()]) {
      expect(SERVER_COMPAT.byId[id.toLowerCase()]).toBeUndefined();
      expect(compatFor(id, 'ACE')).toEqual(compatFor(COLDEVE_ID, 'ACE'));
      expect(compatFor(id, 'ACE')).toEqual({ compat: 'ok' });
    }
  });

  it('no world is refused, and none carries a refusal reason', () => {
    const all = [...Object.values(SERVER_COMPAT.byId), ...Object.values(SERVER_COMPAT.byEmu)];
    expect(all.filter((c) => c.compat === 'incompatible')).toEqual([]);
    expect(all.filter((c) => c.reason !== undefined)).toEqual([]);
  });

  it('nothing else lost its note or rule', () => {
    expect(compatFor(JAWNTIDE_ID, 'ACE')).toBe(JAWNTIDE_COMPAT);
    expect(JAWNTIDE_COMPAT).toEqual({
      compat: 'ok', warning: 'Only two webAC players can be on this world at a time.', perIpLimits: { accounts: 0, sessions: 2 },
    });
    expect(compatFor(DREAMWEAVE_ID, 'ACE')).toBe(DREAMWEAVE_COMPAT);
    expect(DREAMWEAVE_COMPAT).toMatchObject({
      compat: 'ok', warning: 'Only one webAC player can be in this world at a time.', perIpLimits: { accounts: 0, sessions: 0, characters: 1 },
    });
    expect(compatFor('ac1999', 'AC1999')).toBe(AC1999_PUBLIC_COMPAT);
    expect(AC1999_PUBLIC_COMPAT.perIpLimits).toEqual({ accounts: 2, sessions: 2 });
    expect(compatFor(DARK_DESTINY_ID, 'ACE')).toBe(DARK_DESTINY);
    expect(DARK_DESTINY).toMatchObject({ compat: 'beta', era: 'darkdestiny', loginEra: 'classicace-infiltration' });
    expect(compatFor(REEFCULL_ID, 'GDLE')).toEqual({
      compat: 'beta', note: 'GDLE: beta',
      registration: 'Register on the Reefcull website first (lower-case names only).', registrationUrl: 'http://reefcull.gdleac.com/',
    });
    expect(compatFor(HARVESTBUD_ID, 'GDLE')).toEqual({
      compat: 'beta', note: 'GDLE: beta',
      registration: 'Register on the Harvestbud website first (lower-case names only).', registrationUrl: 'http://harvestbud.gdleac.com/',
    });
    // The same ids as before the change, minus the two reopened worlds; plus Levistras's
    // per-address session rule since (BUG.levistras-per-ip-session-cap, 2026-12-20).
    expect(Object.keys(SERVER_COMPAT.byId)).toHaveLength(11);
    expect(SERVER_COMPAT.byId['689438de-0109-4a01-9d2b-d47c0b2bc0e9']).toMatchObject({ compat: 'ok', perIpLimits: { accounts: 0, sessions: 3 } });
    expect(Object.keys(SERVER_COMPAT.byEmu).sort()).toEqual(['AC1999', 'GDL', 'GDLE']);
  });
});

describe('COMPAT.conquest-achard-open — /servers rows and the launcher', () => {
  it('both rows are open end-of-retail worlds on the shared address, with no chip, reason, warning or rule', () => {
    const rows = feedRows();
    for (const n of ['Conquest', 'AChard']) {
      expect(rows[n]).toMatchObject({
        compat: 'ok', compatNote: null, compatReason: null, compatWarning: null, perIpLimits: null,
        registration: null, registrationUrl: null, era: null,
      });
      // The same row shape as a world that was never refused.
      for (const k of ['compat', 'compatNote', 'compatReason', 'compatWarning', 'perIpLimits', 'registration', 'registrationUrl', 'era']) {
        expect(rows[n][k], `${n}.${k}`).toEqual(rows.Coldeve[k]);
      }
    }
    // Per-session egress for other worlds changes nothing for them.
    const withEgress = feedRows(new Set(['ac1999', DREAMWEAVE_ID, JAWNTIDE_ID]));
    for (const n of ['Conquest', 'AChard']) expect(withEgress[n]).toEqual(rows[n]);
  });

  it('the other worlds\' rows keep their notes and rules', () => {
    const rows = feedRows();
    expect(rows.JawnTide).toMatchObject({ compat: 'ok', compatWarning: 'Only two webAC players can be on this world at a time.', perIpLimits: { accounts: 0, sessions: 2 } });
    expect(rows.DreamWeave).toMatchObject({ compat: 'ok', compatWarning: 'Only one webAC player can be in this world at a time.', perIpLimits: { accounts: 0, sessions: 0, characters: 1 } });
    expect(rows.AC1999).toMatchObject({ compat: 'beta', perIpLimits: { accounts: 2, sessions: 2 } });
    expect(rows['Dark Destiny']).toMatchObject({ compat: 'beta', era: 'darkdestiny' });
    expect(rows.Reefcull).toMatchObject({ compat: 'beta', registration: 'Register on the Reefcull website first (lower-case names only).', registrationUrl: 'http://reefcull.gdleac.com/' });
    expect(rows.Harvestbud).toMatchObject({ compat: 'beta', registrationUrl: 'http://harvestbud.gdleac.com/' });
    expect(rows.Coldeve).toMatchObject({ compat: 'ok', compatWarning: null, perIpLimits: null });
  });

  it('the launcher lets ENTER through on both, and a ?world= link finds them', () => {
    const worlds = launcherWorlds();
    for (const n of ['Conquest', 'AChard']) {
      const w = worlds.find((x) => x.name === n)!;
      expect(w.compat).toBe('ok');
      expect(w.perIpLimits).toBeNull();
      expect(worldEnterBlock(w)).toBeNull();
      expect(matchUrlWorld(worlds, n)).toBe(w);
    }
    // The refusal path itself is unchanged for a row that is refused (a world relisted later).
    const conquest = worlds.find((x) => x.name === 'Conquest')!;
    const relisted: World = { ...conquest, compat: 'incompatible', compatNote: 'Blocks webAC', compatReason: "Its VPN check refuses webAC players. We're working on a fix." };
    expect(worldEnterBlock(relisted))
      .toBe("Conquest can't be played from webAC yet: its VPN check refuses webAC players. We're working on a fix. Pick another world for now.");
    expect(matchUrlWorld([relisted], 'Conquest')).toBeNull();
  });

  it('live era detection decides for them now, as for any ACE world', () => {
    const open = compatFor(CONQUEST_ID, 'ACE');
    expect(withDetection(open, { kind: 'era', era: null, version: '1802', note: null, at: 0 })).toMatchObject({ compat: 'ok' });
    expect(withDetection(open, { kind: 'unsupported', classicAce: false, at: 0 }))
      .toEqual({ compat: 'incompatible', note: 'Unsupported client version' });
  });

  it('the servers page reads them as playable', () => {
    const rows = feedRows();
    for (const n of ['Conquest', 'AChard']) expect(worksLabel({ ...rows[n], online: true })).toEqual({ key: 'yes', text: 'Yes', detail: '' });
  });
});

describe('COMPAT.conquest-achard-open — what the survey read, and what would relist them', () => {
  // 2026-12-18, in the world on a fresh character.
  const CONQUEST_MOTD = 'Welcome to Conquest! Please check out our rules on discord';
  // 2026-10-12, the refusals that had them listed.
  const CONQUEST_CHAT = 'VPN/Proxy connections are not permitted on this server. Please disconnect from your VPN and try again.';
  const ACHARD_BOOT = "You have been booted from Asheron's Call Connections from VPN / proxy disallowed by server policy.";

  it('a welcome line is neither a refusal nor a rules notice', () => {
    expect(classifyServerText(CONQUEST_MOTD)).toBe('other');
    expect(classifyWorldAccess(['You have entered the world.', CONQUEST_MOTD])).toEqual({ blocked: false, refusals: [], rules: [] });
  });

  it('the October refusals still read as blocks if they come back', () => {
    expect(classifyWorldAccess([CONQUEST_MOTD, CONQUEST_CHAT]).blocked).toBe(true);
    expect(classifyWorldAccess([], ACHARD_BOOT).blocked).toBe(true);
  });
});
