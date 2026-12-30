/**
 * AGENT.observe-pet-line (2026-12-30): ac_observe listed your own combat pet as "[npc]" with nothing saying it is yours.
 * ACE's CombatPet attacks the nearest monster and tells its owner nothing, so the line carries whose it is, how long the
 * client has had it in view, and the monster its server movement is aimed at. Real AgentApi and formatter, fake host.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { AgentApi, classify, type AgentHostObject } from '../packages/renderer/src/agent/AgentApi.ts';
import { formatObservation } from '../packages/renderer/src/agent/format.ts';
import { HOSTED_GUIDE } from '../tools/ac-agent/hostedGuide.ts';
import { FakeHost, HOLTBURG } from './_harness/agentFake.ts';

const PET = 0x80000abc, MON = 0x80000def, OTHER = 0x50000099;
const creature = (guid: number, name: string, over: Partial<AgentHostObject> = {}): AgentHostObject =>
  ({ guid, name, itemType: 0x10, objectDescFlags: 0, cell: HOLTBURG, x: 80, y: 24, z: 94, ...over });

let host: FakeHost, api: AgentApi;
const step = (ms: number): void => { for (let t = 0; t < ms; t += 200) { host.t += 200; api.tick(); } };
const mine = (over: Partial<AgentHostObject> = {}): void => { host.objs.set(PET, creature(PET, "Claude Test's Spectre", { petOwner: host.me.guid, ...over })); };
const monster = (over: Partial<AgentHostObject> = {}): void => { host.objs.set(MON, creature(MON, 'Drudge Skulker', { objectDescFlags: 0x10, y: 26, ...over })); };
const petOf = (g = PET) => api.observe().nearby.find((o) => o.guid === g)!;
const line = (name: string, opts = {}): string => formatObservation(api.observe(), opts).split('\n').find((l) => l.includes(name) && l.includes('['))!;
const events = (type: string) => api.eventsSince(0).filter((e) => e.type === type).map((e) => e.text);

beforeEach(() => { host = new FakeHost(); api = new AgentApi(host); step(400); });

describe('your own pet', () => {
  it('says it is yours, its age since the client first saw it, and what it is on', () => {
    monster();
    mine({ seeks: { guid: MON, kind: 'stick' } });
    step(12_200);
    expect(petOf()).toMatchObject({ kind: 'npc', pet: 'yours', petOutS: 12, petDoing: `on Drudge Skulker #${MON.toString(16)}` });
    expect(petOf().petOutAtLeast).toBeUndefined();
    expect(line('Spectre')).toMatch(/YOUR PET, summoned 12 s ago, on Drudge Skulker #80000def/);
  });

  it('one already out when the client began watching: at least', () => {
    host = new FakeHost(); mine(); api = new AgentApi(host);
    step(5200);
    expect(line('Spectre')).toMatch(/YOUR PET, summoned at least 5 s ago, no target seen/);
  });

  it('a chase says how far it has to go; a swing between moves keeps its target; an old, far or dead one is not named', () => {
    mine({ seeks: { guid: MON, kind: 'move' } });
    monster({ y: 40 });
    expect(petOf().petDoing).toBe('running at Drudge Skulker #80000def, 16 m from it');
    monster();
    mine({ lastAim: { guid: MON, kind: 'move', at: host.t } });
    step(5000);
    expect(petOf().petDoing).toBe('on Drudge Skulker #80000def');
    host.dying.add(MON);
    expect(petOf().petDoing).toBeUndefined();
    host.dying.clear();
    monster({ y: 60 });
    expect(petOf().petDoing).toBeUndefined();
    monster();
    step(AgentApi.AIM_MEMORY_MS);
    expect(petOf().petDoing).toBeUndefined();
  });

  it('a cosmetic pet running after you is following you', () => {
    mine({ seeks: { guid: host.me.guid, kind: 'move' } });
    expect(petOf().petDoing).toBe('following you');
  });

  it('is listed past max, in the full and the short answer', () => {
    for (let i = 0; i < 20; i++) host.objs.set(0x80001000 + i, creature(0x80001000 + i, `Rabbit ${i}`, { y: 21 }));
    mine({ y: 50 });
    const near = api.observe({ max: 3 }).nearby;
    expect(near).toHaveLength(4);
    expect(near[3].guid).toBe(PET);
    expect(line('Spectre', { short: true, max: 3 })).toContain('YOUR PET');
  });

  it('events when it appears and when it goes, with how long it was out', () => {
    mine();
    step(41_000);
    host.objs.delete(PET);
    step(400);
    expect(events('object-added')).toEqual(["your pet Claude Test's Spectre #80000abc is out"]);
    expect(events('object-removed')).toEqual([expect.stringMatching(/^your pet Claude Test's Spectre #80000abc is gone after 41 s$/)]);
  });

  it('one that died, and one left behind, say so', () => {
    mine(); step(1000);
    host.dying.add(PET); step(400);
    host.objs.delete(PET); step(400);
    host.dying.clear();
    mine(); step(1000);
    mine({ lost: true }); step(400);
    host.objs.delete(PET); step(400);
    expect(events('object-removed')).toEqual([expect.stringMatching(/ died after \d s$/), expect.stringMatching(/you left it behind$/)]);
  });

  it('asks the server nothing', () => {
    mine(); monster({ level: 5 });
    step(3000); petOf(); step(1000);
    expect(host.sent).toEqual([]);
    expect(host.appraised).not.toContain(PET);
  });
});

describe("somebody else's pet, and no pet", () => {
  it("another player's pet is marked theirs, with no age and no events", () => {
    host.objs.set(PET, creature(PET, "Other's Spectre", { petOwner: OTHER }));
    step(3000);
    expect(petOf()).toMatchObject({ kind: 'npc', pet: 'other' });
    expect(petOf().petOutS).toBeUndefined();
    expect(line('Spectre')).toMatch(/somebody else's pet$/);
    host.objs.delete(PET); step(400);
    expect([...events('object-added'), ...events('object-removed')]).toEqual([]);
  });

  it('without an owner (a plain NPC or monster, every era without pets) nothing changes', () => {
    monster();
    host.objs.set(PET, creature(PET, 'Town Crier'));
    step(3000);
    for (const o of api.observe().nearby) expect(Object.keys(o).filter((k) => k.startsWith('pet'))).toEqual([]);
    expect(formatObservation(api.observe())).not.toMatch(/\bpet\b/i);
    host.objs.delete(PET); step(400);
    expect(events('object-removed')).toEqual([]);
    expect(events('object-added')).toEqual([`Drudge Skulker [monster] #${MON.toString(16)}`]);
  });
});

describe('a pet is not taken for something else', () => {
  it('is never a monster, also where a free-PK flag makes everything attackable', () => {
    expect(classify(creature(PET, 'x', { petOwner: OTHER }), true)).toBe('npc');
    expect(classify(creature(PET, 'x'), true)).toBe('monster');
  });

  it("a monster's or owner's name finds them, not the nearer pet; its whole name or lack of a rival finds the pet", () => {
    mine({ y: 21 });
    monster({ name: 'Acid Spectre', y: 40 });
    expect(api.resolve('Spectre', 'world')).toBe(MON);
    expect(api.resolve("Claude Test's Spectre", 'world')).toBe(PET);
    host.objs.delete(MON);
    expect(api.resolve('Spectre', 'world')).toBe(PET);
  });

  it('is not remembered as a place to go back to; an NPC is', () => {
    mine();
    host.objs.set(OTHER, creature(OTHER, 'Town Crier'));
    step(1000);
    host.objs.get(PET)!.lost = true; host.objs.get(OTHER)!.lost = true;
    step(400);
    host.objs.clear(); step(400);
    const names = api.rememberedPlaces({}).map((p) => p.name);
    expect(names).toContain('Town Crier');
    expect(names).not.toContain("Claude Test's Spectre");
  });
});

it('the hosted guide tells how to use a combat pet', () => {
  expect(HOSTED_GUIDE).toMatch(/COMBAT PETS:.*does not follow you.*about 45 s.*YOUR PET/);
});
