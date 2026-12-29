/**
 * BUG.spent-emitters-pile-up (2026-12-29): an effect played on an object past its
 * draw distance counts emissions it never makes (ParticleEmitter::RecordParticleEmission
 * @ 0051c870), so num_particles never reaches 0 and the emitter stays with its object,
 * drawing nothing. Ours frees it once nothing of it can show again and keeps only its
 * hold on the emitter id. TELEM.fx-emitter-holders: who holds the live emitters.
 */
import { describe, it, expect, vi } from 'vitest';
import * as THREE from 'three';
import { PhysicsScriptPlayer } from '../packages/renderer/src/effects/PhysicsScriptPlayer.js';
import { fallbackParticleGfx } from '../packages/renderer/src/effects/ParticleGfx.js';
import { SpellEffects } from '../packages/renderer/src/effects/SpellEffects.js';
import { AnimationHookType } from '../packages/dat-parser/src/file-types/AnimationHook.js';
import type { ParticleEmitterInfo } from '../packages/dat-parser/src/file-types/ParticleEmitterInfo.js';

const BURST = 0x32000001, GLOW = 0x32000002, TRAIL = 0x32000003;
function info(id: number): ParticleEmitterInfo {
  return {
    id, emitterType: id === TRAIL ? 2 : 1, particleType: 1, gfxObjId: 0, hwGfxObjId: 0x01000001,
    birthrate: 0.1, maxParticles: 50, initialParticles: id === TRAIL ? 0 : 1, totalParticles: id === BURST ? 4 : 0, totalSeconds: 0,
    lifespan: 0.5, lifespanRand: 0, offsetDir: { x: 0, y: 0, z: 0 }, minOffset: 0, maxOffset: 0,
    a: { x: 0, y: 0, z: 0 }, minA: 0, maxA: 0, b: { x: 0, y: 0, z: 0 }, minB: 0, maxB: 0,
    c: { x: 0, y: 0, z: 0 }, minC: 0, maxC: 0, startScale: 1, finalScale: 1, scaleRand: 0,
    startTrans: 0, finalTrans: 0, transRand: 0, isParentLocal: 0,
  } as unknown as ParticleEmitterInfo;
}
const hook = (hookType: number, emitterInfoId: number, emitterId = 0) => ({
  hookType, direction: 0, emitterInfoId, partIndex: 0xffffffff, emitterId,
  offset: { origin: { x: 0, y: 0, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } },
}) as never;

function rig(viewerX: number) {
  const scene = new THREE.Scene();
  const effects = new SpellEffects(scene);
  effects.setParticleView({ viewer: new THREE.Vector3(viewerX, 0, 0) } as never);
  const player = new PhysicsScriptPlayer({
    spellEffects: effects,
    soundPlayer: { playPositionalSound: vi.fn().mockResolvedValue(undefined) } as never,
    loadEmitterInfo: info,
    getListenerPos: () => ({ x: 0, y: 0, z: 0 }),
    resolveEmitterSprite: () => ({ gfx: { ...fallbackParticleGfx(1), degrades: [] } }) as never, // drawn to 100 m
  });
  const monster = new THREE.Group();
  monster.name = 'server_80001234_Drudge';
  scene.add(monster);
  const run = (seconds: number) => { for (let t = 0; t < seconds; t += 0.1) effects.update(0.1); };
  return { scene, effects, player, monster, run };
}
const { CreateParticle, CreateBlockingParticle } = AnimationHookType;

describe('BUG.spent-emitters-pile-up', () => {
  it('bursts played on a monster out of range leave nothing behind while it lives', () => {
    const { scene, effects, player, monster, run } = rig(1000);
    for (let i = 0; i < 20; i++) { player.executeHook(hook(CreateParticle, BURST), monster); run(2); }
    expect(effects.activeCount).toBe(0);
    expect(scene.children).toEqual([monster]);
  });

  it('a burst in range still plays all its particles out before it goes', () => {
    const { effects, player, monster, run } = rig(1);
    player.executeHook(hook(CreateParticle, BURST), monster);
    run(0.4);
    expect(effects.activeCount).toBe(1);
    run(2);
    expect(effects.activeCount).toBe(0);
  });

  it('endless emitters out of range stay for when the viewer comes back', () => {
    const { effects, player, monster, run } = rig(1000);
    player.executeHook(hook(CreateParticle, GLOW), monster);
    run(5);
    expect(effects.activeCount).toBe(1);
  });

  it('a freed one still holds its id against CreateBlockingParticle, as in retail (0051b8a0); one that finished in range does not', () => {
    const far = rig(1000);
    far.player.executeHook(hook(CreateBlockingParticle, BURST, 7), far.monster);
    far.run(3);
    far.player.executeHook(hook(CreateBlockingParticle, BURST, 7), far.monster);
    expect(far.effects.activeCount).toBe(0);
    far.player.executeHook(hook(CreateParticle, BURST, 7), far.monster); // the plain hook replaces it
    expect(far.effects.activeCount).toBe(1);

    const near = rig(1);
    near.player.executeHook(hook(CreateBlockingParticle, BURST, 7), near.monster);
    near.run(3);
    near.player.executeHook(hook(CreateBlockingParticle, BURST, 7), near.monster);
    expect(near.effects.activeCount).toBe(1);
  });
});

describe('TELEM.fx-emitter-holders', () => {
  it('names the busiest object by kind and commonest emitter, never by name', () => {
    const { player, scene, monster, run } = rig(1);
    expect(player.fxHolders()).toEqual({ idle: 0, most: 0, mostAt: null });
    const scenery = new THREE.Group();
    scenery.name = 'scenery_script_200058e';
    scene.add(scenery);
    player.executeHook(hook(CreateParticle, GLOW), scenery);
    const hand = new THREE.Group();
    monster.add(hand);
    for (let i = 0; i < 3; i++) player.executeHook(hook(CreateParticle, TRAIL), hand);
    player.executeHook(hook(CreateParticle, GLOW), hand);
    run(1); // each trail makes one particle at once, which then dies
    // The three trails wait for the hand to move: nothing drawn.
    expect(player.fxHolders()).toEqual({ idle: 3, most: 4, mostAt: 'server:32000003x3' });
    monster.name = 'server_5000abcd_Somebody';
    expect(player.fxHolders().mostAt).toBe('player:32000003x3');
  });
});
