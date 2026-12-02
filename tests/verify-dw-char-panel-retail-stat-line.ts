/**
 * BUG.dw-stat-footer-title / BUG.dw-vital-row-colour - the character panel's attribute pane
 * against the owner's retail capture (2026-12-01): the selection footer reads
 * "Endurance: 420 (+80)", and a vital row's "cur/max" is green when buffs lift its maximum.
 * A real PlayerState (enchantments, vitae) through syncFromPlayerState into the real
 * renderVitalsOnly / statFooterModel, so the wiring is pinned, not only the pure helpers.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { AttributeId, VITAE_SPELL_ID } from '@ac/shared';
import { mountGameUI, type GameUIFixture } from './_harness/gameui.js';
import { PlayerState } from '../packages/renderer/src/player/PlayerState.js';
import { vitalFooterTitleRuns } from '../packages/renderer/src/ui/SkillDisplay.js';

let H: GameUIFixture;
beforeAll(async () => {
  H = await mountGameUI();
  H.ui.getTexURL = () => null;
}, 60_000);
afterAll(() => H?.teardown());

const WHITE = 0;
const GREEN = 1;
const RED = 2;

/** Endurance and Self at `attr`, every vital full. */
function player(attr: number): PlayerState {
  const ps = new PlayerState();
  for (const a of [AttributeId.Endurance, AttributeId.Self]) ps.attributes.setInnate(a, attr);
  ps.vitals.initToMax(ps.attributes);
  ps.xp.setXp(5000n, 5000n);
  return ps;
}

/** An additive attribute enchantment (statModType 0x9001 = Attribute | Additive | ...). */
function buffAttr(ps: PlayerState, key: AttributeId, amount: number, spellId = 2): void {
  ps.enchantments.upsertRegistryEntry({
    spellId, layer: 1, spellCategory: spellId, powerLevel: 1, startTime: 0, duration: -1, casterGuid: 0,
    statModType: 0x9001, statModKey: key, statModValue: amount,
  });
}

function vitae(ps: PlayerState, mult: number): void {
  ps.enchantments.upsertRegistryEntry({
    spellId: VITAE_SPELL_ID, layer: 0, spellCategory: 204, powerLevel: 1, startTime: 0, duration: -1, casterGuid: 0,
    statModType: 0, statModKey: 0, statModValue: mult,
  });
}

/**
 * The tone (0 white, 1 green, 2 red: the row value's DAT colour index) each vital row's value
 * was drawn with, health/stamina/mana. The text draws to a canvas, so the call is recorded.
 */
function vitalValueTones(): number[] {
  const tones: number[] = [];
  const orig = H.ui.statRowText;
  H.ui.statRowText = function (text: string, ref: string, colorIndex: number, fallback: string) {
    if (/^\d+\/\d+$/.test(text)) tones.push(colorIndex);
    return orig.call(this, text, ref, colorIndex, fallback);
  };
  try {
    H.ui.renderVitalsOnly(H.win.document.createElement('div'));
  } finally {
    H.ui.statRowText = orig;
  }
  return tones;
}

const runsText = (runs: Array<{ text: string }>): string => runs.map((r) => r.text).join('');

describe('BUG.dw-vital-row-colour - vital rows colour like the attribute rows', () => {
  it('unbuffed: white', () => {
    H.ui.syncFromPlayerState(player(100));
    expect(vitalValueTones()).toEqual([WHITE, WHITE, WHITE]);
  });

  it('a buffed Endurance lifts Health and Stamina max: green; Mana (Self) stays white', () => {
    const ps = player(100);
    buffAttr(ps, AttributeId.Endurance, 80);
    H.ui.syncFromPlayerState(ps);
    expect(vitalValueTones()).toEqual([GREEN, GREEN, WHITE]);
  });

  it('a lowered Self lowers Mana max: red', () => {
    const ps = player(100);
    buffAttr(ps, AttributeId.Self, -30);
    H.ui.syncFromPlayerState(ps);
    expect(vitalValueTones()[2]).toBe(RED);
  });

  it('vitae alone is not a buff or a debuff, even where its rounding differs from a truncation (Endurance 21, 95%)', () => {
    for (const end of [21, 100, 250]) {
      const ps = player(end);
      vitae(ps, 0.95);
      H.ui.syncFromPlayerState(ps);
      expect(H.ui.charInfo.vitals.stamina.max).toBeLessThan(H.ui.charInfo.vitals.stamina.baseMax);
      expect(vitalValueTones()).toEqual([WHITE, WHITE, WHITE]);
    }
  });
});

describe('BUG.dw-stat-footer-title - end of retail footer "Name: value (+delta)"', () => {
  it('a buffed attribute: "Endurance: 180 (+80)", the delta green', () => {
    const ps = player(100);
    buffAttr(ps, AttributeId.Endurance, 80);
    H.ui.syncFromPlayerState(ps);
    H.ui.selectedStatRow = { kind: 'attribute', id: AttributeId.Endurance };
    const model = H.ui.statFooterModel('attributes');
    expect(runsText(model.titleRuns)).toBe('Endurance: 180 (+80)');
    expect(model.titleRuns.map((r: { colorIndex: number }) => r.colorIndex)).toEqual([0, 1]);
  });

  it('a debuffed attribute: "Self: 70 (-30)", the delta red', () => {
    const ps = player(100);
    buffAttr(ps, AttributeId.Self, -30);
    H.ui.syncFromPlayerState(ps);
    H.ui.selectedStatRow = { kind: 'attribute', id: AttributeId.Self };
    const model = H.ui.statFooterModel('attributes');
    expect(runsText(model.titleRuns)).toBe('Self: 70 (-30)');
    expect(model.titleRuns.map((r: { colorIndex: number }) => r.colorIndex)).toEqual([0, 2]);
  });

  it('a buffed vital: "Health: 90 (+40)"', () => {
    const ps = player(100);
    buffAttr(ps, AttributeId.Endurance, 80);
    H.ui.syncFromPlayerState(ps);
    H.ui.selectedStatRow = { kind: 'vital', id: 1 };
    const model = H.ui.statFooterModel('attributes');
    expect(runsText(model.titleRuns)).toBe(`Health: ${H.ui.charInfo.vitals.health.max} (+40)`);
  });

  it('vitae alone on a vital shows only its own loss, no "(+n)" (Endurance 21, 95%)', () => {
    const ps = player(21);
    vitae(ps, 0.95);
    H.ui.syncFromPlayerState(ps);
    H.ui.selectedStatRow = { kind: 'vital', id: 3 } /* wire ids 1/3/5 */;
    const model = H.ui.statFooterModel('attributes');
    const v = H.ui.charInfo.vitals.stamina;
    expect(runsText(model.titleRuns)).toBe(`Stamina: ${v.max} (${v.max - v.baseMax})`);
    expect(model.titleRuns.map((r: { colorIndex: number }) => r.colorIndex)).toEqual([0, 3]);
  });

  it('vitalFooterTitleRuns: buffs and vitae together split exactly', () => {
    expect(runsText(vitalFooterTitleRuns('Health', 143, 150, 100))).toBe('Health: 143 (-7) (+50)');
  });
});
