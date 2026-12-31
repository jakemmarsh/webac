/**
 * webac#46 sweep: what the agent tools and the routines read of an answer, on servers that word or send it another way
 * than ACE (Seedsow, ClassicDereth, AC1999, ClassicACE).
 *  - BUG.gdl-use-refusal-lost: ClassicDereth and AC1999 refuse with a WeenieError and then a UseDone of 0.
 *  - BUG.seedsow-fizzle-ends-repeat: Seedsow's UseDone carries the fizzle.
 *  - BUG.gdl-container-refusal-unread / BUG.gdl-locked-sound-only: chests and doors refused by a code, other words or a sound.
 *  - BUG.cast-outcome-transfer: "You gain 40 points of health due to casting …" on every server; ClassicACE's metaspells.
 *  - BUG.seedsow-mana-stone-words, BUG.gdl-death-lines.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentApi } from '../packages/renderer/src/agent/AgentApi.ts';
import { CAST_OUTCOME, plainCastLine } from '../packages/renderer/src/agent/castLines.ts';
import { parseDeathBroadcast, parseVictimDeathLine } from '../packages/renderer/src/agent/deathLines.ts';
import { TARGET_MISSING, castConfirmed, castTargetsNamed } from '../packages/renderer/src/agent/macro/castReply.ts';
import { itemCastLine } from '../packages/renderer/src/agent/macro/itemDebuffs.ts';
import { INVALID_TARGET } from '../packages/renderer/src/agent/macro/targetTracker.ts';
import type { AgentResult } from '../packages/renderer/src/agent/types.ts';
import { WeenieError, weenieErrorText } from '../packages/shared/src/index.ts';
import { FakeHost } from './_harness/agentFake.ts';

const SKULKER = 0x80000080, CHEST = 0x80000090;

let host: FakeHost;
let api: AgentApi;
let reply: (n: number) => void;
let casts: number;

beforeEach(() => {
  vi.useFakeTimers();
  host = new FakeHost();
  const t0 = Date.now();
  host.now = () => Date.now() - t0;
  api = new AgentApi(host);
  host.spells = () => [
    { id: 27, name: 'Flame Bolt I', school: 'War', level: 1, projectile: true, range: 20 },
    { id: 1237, name: 'Drain Health Other I', school: 'Life', level: 1, range: 20 },
    { id: 6, name: 'Heal Self I', school: 'Life', level: 1, self: true },
  ];
  (host as unknown as { lineOfFire: () => unknown }).lineOfFire = () => ({ dist: 8, blockedAt: null });
  host.add({ guid: SKULKER, name: 'Drudge Skulker', itemType: 0x10, objectDescFlags: 0x10, x: 80, y: 28 });
  host.me.mana = { current: 60, max: 60 };
  host.me.combatMode = 'magic';
  casts = 0;
  host.cast = (id, t) => {
    host.sent.push(`cast ${id} ${t === null ? 'self' : t.toString(16)}`);
    const n = ++casts;
    setTimeout(() => reply(n), 600);
    return true;
  };
});
afterEach(() => vi.useRealTimers());

async function settle(p: Promise<AgentResult>, ms = 90_000): Promise<{ r: AgentResult; took: number }> {
  let out: AgentResult | undefined;
  const from = Date.now();
  void p.then((r) => { out = r; });
  for (let t = 0; t < ms && out === undefined; t += 100) { await vi.advanceTimersByTimeAsync(100); api.tick(); }
  if (!out) throw new Error('never answered');
  return { r: out, took: Date.now() - from };
}

/** main.ts onWeenieError / onUseDone: the client's text (when its client has one), then the tap. */
const weenie = (code: number, shown = weenieErrorText(code) ?? null): void => { if (shown) api.pushChat(shown, 0x1a); api.pushWeenieError(code); };
const useDone = (code: number): void => {
  const text = code ? weenieErrorText(code) ?? null : null;
  if (text) api.pushChat(text, 0x1a);
  api.pushUseDone(code, AgentApi.weenieErrorName(code), text);
};
/** ClassicDereth / AC1999 CPlayerWeenie::NotifyUseDone. */
const gdleRefuse = (code: number, shown?: string | null): void => { weenie(code, shown === undefined ? weenieErrorText(code) ?? null : shown); useDone(0); };
const refusals = (): string[] => api.eventsSince().filter((e) => e.type === 'use-failed').map((e) => e.text);

describe('a refusal sent as WeenieError + UseDone 0 (ClassicDereth, AC1999)', () => {
  it('is one refusal, as UseDone(code) is on ACE and Seedsow', () => {
    gdleRefuse(WeenieError.MagicGeneralFailure);
    expect(refusals()).toEqual(['MagicGeneralFailure (no message shown)']);
    useDone(0); // a later use that worked
    expect(refusals()).toHaveLength(1);
  });

  it('a success code, a fizzle, or an error of long before is none (ACE sends those apart from its UseDone)', async () => {
    gdleRefuse(WeenieError.YouSuccessfullyLinkWithLifestone);
    gdleRefuse(WeenieError.YourSpellFizzled);
    weenie(WeenieError.ObjectGone);
    await vi.advanceTimersByTimeAsync(400);
    useDone(0);
    expect(refusals()).toEqual([]);
  });

  it('a spell the server refused with a code that has no words is not a cast that went out', async () => {
    reply = () => { api.pushChat('You say, "Malar Quavosh"', 0x11); host.me.mana.current -= 5; setTimeout(() => gdleRefuse(WeenieError.MagicGeneralFailure), 1000); };
    const { r, took } = await settle(api.cast('Heal Self I', 'self'));
    expect(r.ok).toBe(false);
    expect(r.message).toContain('the server refused it: MagicGeneralFailure');
    expect(took).toBeLessThan(4000);
  });

  it('a target the server does not have ends a repeat saying so, and is a miss for the macro', async () => {
    reply = () => gdleRefuse(WeenieError.ObjectGone);
    const { r } = await settle(api.cast('Flame Bolt I', 'Drudge Skulker', { repeat: true }));
    expect(casts).toBe(1);
    expect(r.message).toContain('the server has no Drudge Skulker where you are');
    expect(TARGET_MISSING.test(refusals()[0])).toBe(true);
  });

  it('"You\'re too busy!" once is waited out, by either way of sending it', async () => {
    for (const busy of [() => gdleRefuse(WeenieError.YoureTooBusy), () => useDone(WeenieError.YoureTooBusy)]) {
      casts = 0;
      host.dying.clear();
      reply = (n) => { if (n === 1) { busy(); return; } api.pushChat('You killed Drudge Skulker!', 0x16); host.dying.add(SKULKER); };
      const { r } = await settle(api.cast('Flame Bolt I', 'Drudge Skulker', { repeat: true }));
      expect(casts).toBe(2);
      expect(r.message).toMatch(/stopped: Drudge Skulker died/);
    }
  });
});

describe('a fizzle in the UseDone (Seedsow CSpellcastingManager::EndCast)', () => {
  it('does not end a repeated cast', async () => {
    reply = (n) => {
      if (n === 1) { useDone(WeenieError.YourSpellFizzled); return; }
      api.pushChat('You killed Drudge Skulker!', 0x16);
      host.dying.add(SKULKER);
    };
    const { r } = await settle(api.cast('Flame Bolt I', 'Drudge Skulker', { repeat: true }));
    expect(casts).toBe(2);
    expect(r.message).toMatch(/stopped: Drudge Skulker died/);
    expect(refusals()).toEqual([]);
  });
});

describe('a transfer spell (every server) and ClassicACE\'s metaspell words', () => {
  it('a drain that landed answers at once, not after 8 s', async () => {
    reply = () => { host.me.mana.current -= 10; api.pushChat('You gain 40 points of health due to casting Drain Health Other I on Drudge Skulker', 0x11); useDone(0); };
    const { r, took } = await settle(api.cast('Drain Health Other I', 'Drudge Skulker'));
    expect(r.ok).toBe(true);
    expect(took).toBeLessThan(3000);
  });

  it('one cast at you is no outcome of yours', () => {
    expect(CAST_OUTCOME.test('You lose 22 points of mana due to Tumerok Priest casting Drain Mana Other I on you')).toBe(false);
  });

  it('"You quickcast extended …" is an outcome and is read as the spell; "blocked by" names its target', () => {
    const line = 'You quickcast extended Imperil Other I on Drudge Skulker, but it is blocked by Imperil Other V.';
    expect(CAST_OUTCOME.test(line)).toBe(true);
    expect(plainCastLine(line)).toBe('You cast Imperil Other I on Drudge Skulker, but it is surpassed by Imperil Other V.');
    expect(plainCastLine('Drudge quickcasts empowered Harm Other I and drains 9 points of your health.')).toBe('Drudge casts Harm Other I and drains 9 points of your health.');
    expect(plainCastLine('You cast Strength Self I on yourself')).toBe('You cast Strength Self I on yourself');
    expect(castTargetsNamed({ ok: true, message: `casting\n  ${line}` }, 'Imperil Other I')).toEqual(['Drudge Skulker']);
    expect(itemCastLine(line)?.target).toBe('Drudge Skulker');
    expect(castConfirmed({ ok: true, message: 'casting\n  You cast Imperil Other I on X.\n  Your delayed Imperil Other I failed to cast!' }, 'Imperil Other I')).toBe(false);
  });
});

describe('a chest or corpse that will not open', () => {
  let answer: () => void;
  beforeEach(() => {
    host.me.combatMode = 'peace';
    host.add({ guid: CHEST, name: 'Chest', itemType: 0x200, objectDescFlags: 0, x: 81, y: 21 });
    host.use = (g: number) => { host.sent.push(`use ${g.toString(16)}`); setTimeout(() => answer(), 200); return true; };
  });
  const cases: Array<[string, () => void, RegExp]> = [
    ['somebody has it open (WERROR_CHEST_ALREADY_OPEN, Seedsow / ClassicDereth / AC1999 Container.cpp)', () => gdleRefuse(WeenieError.YouCannotLockWhatIsOpen), /someone else has it open/],
    ['the same code in the UseDone (Seedsow)', () => useDone(WeenieError.YouCannotLockWhatIsOpen), /won't open/],
    ['not your corpse', () => { api.pushChat('You do not have permission to loot that corpse!', 0); useDone(0); }, /do not have permission/],
    ['claimed', () => { api.pushChat('This chest is claimed by the person who lockpicked it.', 0); useDone(0); }, /claimed/],
    ['its quest wait', () => { api.pushChat('You cannot open this for another 0d 1h 2m 3s.', 0); useDone(0); }, /for another 0d 1h/],
    ['locked, said by a sound alone (0x94)', () => { api.pushObjectSound(CHEST, 0x94); useDone(0); }, /it is locked/],
    ['locked, in the 1999 sound numbering (0x7F)', () => { api.pushObjectSound(CHEST, 0x7f); useDone(0); }, /it is locked/],
  ];
  for (const [what, act, said] of cases) {
    it(`${what}: said at once, used once`, async () => {
      answer = act;
      const { r, took } = await settle(api.loot(CHEST, null));
      expect(r.ok).toBe(false);
      expect(r.message).toMatch(/won't open/);
      expect(r.message).toMatch(said);
      expect(host.sent.filter((s) => s.startsWith('use '))).toHaveLength(1);
      expect(took).toBeLessThan(5000);
    });
  }

  it('ac_use on a locked thing whose lock only sounds is a refusal, not "no reply"; with ACE\'s words the sound adds nothing', async () => {
    answer = () => { api.pushObjectSound(CHEST, 0x94); useDone(0); };
    const a = (await settle(api.use(CHEST))).r;
    expect(a.ok).toBe(false);
    expect(a.message).toContain('Chest is locked (its lock sounded, with no words)');
    answer = () => { api.pushObjectSound(CHEST, 0x94); api.pushChat('The Chest is locked', 0x1a); useDone(0); };
    const b = (await settle(api.use(CHEST))).r;
    expect(b.message).toContain('The Chest is locked');
    expect(b.message).not.toContain('its lock sounded');
  });
});

describe('words', () => {
  it('a take the GDL family refuses for a quest or a full pack is not picked again; the pack one is a full pack', () => {
    for (const l of ['You cannot complete this quest for another 0d 5h 1m 2s.', 'Not enough pack space!', weenieErrorText(WeenieError.ItemRequiresQuestToBePickedUp)!]) expect(AgentApi.TAKE_REFUSED.test(l), l).toBe(true);
    expect(AgentApi.PACKS_FULL.test('Not enough pack space!')).toBe(true);
    expect(AgentApi.PACKS_FULL.test('You cannot complete this quest for another 0d 5h 1m 2s.')).toBe(false);
  });

  it('WeenieError 0x3FF is an invalid target', () => {
    expect(INVALID_TARGET.test(weenieErrorText(WeenieError.IncorrectTargetType)!)).toBe(true);
  });

  it('a mana stone examined again after Seedsow\'s "gives 288 mana to"', () => {
    const asked: number[] = [];
    host.appraise = ((g: number) => { asked.push(g); return true; }) as typeof host.appraise;
    host.inv = [{ guid: 7, name: 'Mana Stone', where: 'pack' }] as typeof host.inv;
    (api as unknown as { lookAfterMana: (s: number, t: number, l: string[]) => void }).lookAfterMana(7, 9, ['The Mana Stone gives 288 mana to the Tower Shield.']);
    expect(asked).toEqual([7]);
  });

  it('the GDL family\'s and AC1999\'s own death lines', () => {
    expect(parseVictimDeathLine('Your death is preceded by a sharp, stabbing pain!')).toEqual({ killer: null });
    expect(parseVictimDeathLine('You were fatally punctured!')).toEqual({ killer: null });
    expect(parseVictimDeathLine("Drudge Slinker's thunder of crushing you is followed by the deafening silence of death!")).toEqual({ killer: 'Drudge Slinker' });
    for (const l of ['Drudge stops Bob cold!', "Drudge's electricity tears Bob apart!", 'Drudge slayed Bob!', "Blistered by Drudge's lightning, Bob falls!", "Drudge's thunder of crushing Bob is followed by the deafening silence of death!"]) {
      expect(parseDeathBroadcast(l, ['Bob']), l).toEqual({ victim: 'Bob', killer: 'Drudge' });
    }
  });
});
