/**
 * DreamWeave perf (HUD build split, PR 3): the stepped HUD build.
 *
 * GameUI.showGame / renderHUD became generators (showGameSteps /
 * renderHUDSteps) with a `yield` only between existing top-level statements,
 * in source order; showGame() and renderHUD() drain them at once.
 *
 * (a) GOLDEN DOM: a structural dump of #game-hud after showGame(), captured
 *     from origin/main's code (4ce7f83, before the conversion; re-captured
 *     byte-identical at ce61a7b) with the fixture below, pinned literally. The synchronous drain and the stepped
 *     driver (HudFirstBuild, fake clock, several slices) must both equal it.
 * (b) Panel by panel: after the first slices the early panels are on screen
 *     and the later ones are not yet built (owner ruling: no hide-until-complete).
 * (c) The driver: the budget groups steps per slice (at least one step per
 *     slice), the deadline drains the rest, a reset mid-build stops it, and a
 *     throwing step still resolves.
 * (f) The hold releases a frame AFTER the last slice (real GatedEventQueue).
 * (g) A throwing step runs onBuildFailed: the chat log is picked up, queued
 *     lines are flushed, and the recovery tail runs.
 * (h) A toolbar click between slices does not persist the half-built layout;
 *     a throwing step (a bare generator drain, as GameplayUiShow.enter())
 *     lifts that hold again.
 * (i) GameplayUiShow.reset() mid-build: no further step, the login released.
 * (e) A re-login: a system line raised between steps lands in the NEW log,
 *     and the previous session's log node is never written to.
 * (d) GameplayUiShow.enterSteps: steps run by the caller, enter() drains.
 *
 * happy-dom, a layout-renderer double (no dats), no renderer.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { loadDomWindow, installDomGlobals } from './_harness/dom.js';
import { GameplayUiShow } from '../packages/renderer/src/session/GameplayUiShow.js';
import { GatedEventQueue } from '../packages/renderer/src/dat/streaming/PortalSpaceGate.js';
import {
  HudFirstBuild, HUD_SLICE_BUDGET_MS, HUD_BUILD_DEADLINE_MS, type HudFirstDeps,
} from '../packages/renderer/src/dreamweave/ui/HudFirstBuild.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const domWindow: any = await loadDomWindow({ innerWidth: 1024, innerHeight: 768 });
const DOM_GLOBALS = ['window', 'document', 'localStorage', 'HTMLElement', 'Node', 'Event', 'MouseEvent', 'KeyboardEvent', 'MutationObserver'] as const;

/** #game-hud after showGame() on origin/main 4ce7f83 and ce61a7b (this file's fixture; see the header). */
const GOLDEN_HUD = [
  'div#game-hud {position: fixed; top: 0px; left: 0px; width: 1024px; height: 768px; z-index: 500; pointer-events: none; display: block; transform-origin: left top;}',
  '  div#hud-vitals {position: absolute; top: 0px; left: 432px; width: 160px; height: 58px; pointer-events: auto; z-index: 10;}',
  '    div[data-layout=2100006c:100005f9] {width: 160px; height: 58px;}',
  '      div[data-el=100000e6]',
  '      div[data-el=100000ec]',
  '      div[data-el=100000ee]',
  '      div[data-el=100000eb]',
  '      div[data-el=100000ed]',
  '      div[data-el=100000ef]',
  '  div#hud-indicators {position: absolute; top: 0px; left: 0px; width: 150px; height: 30px; pointer-events: auto; z-index: 11;}',
  '    div[data-layout=21000071]',
  '      div#hud-indicator-connection[data-el=100000f8] {background: center center / 20px 20px no-repeat transparent; pointer-events: auto;}',
  '      div#hud-indicator-effects-beneficial[data-el=100000f5] {background: center center / 20px 20px no-repeat transparent; pointer-events: auto;}',
  '      div#hud-indicator-effects-harmful[data-el=100000f6] {background: center center / 20px 20px no-repeat transparent; pointer-events: auto;}',
  '      div#hud-indicator-vitae[data-el=100000f4] {background: center center / 20px 20px no-repeat transparent; pointer-events: auto;}',
  '      div#hud-indicator-burden[data-el=100000f7] {background: center center / 20px 20px no-repeat transparent; pointer-events: auto;}',
  '      div#hud-indicator-minigame[data-el=100000f3] {background: center center / 20px 20px no-repeat transparent; pointer-events: auto;}',
  '      div[data-el=10000610]',
  '      div#hud-indicator-logout[data-el=100000fa] {background: center center / 20px 20px no-repeat transparent; cursor: pointer; pointer-events: auto;}',
  '  div#hud-spew-box {position: absolute; top: 20px; left: 287px; width: 450px; height: 72px; overflow: hidden; pointer-events: none; z-index: 1;}',
  '  div#hud-radar {position: absolute; top: 0px; right: 0px; width: 120px; height: 140px; pointer-events: auto; z-index: 11; background-size: 120px 120px; background-repeat: no-repeat; background-position: 0px 0px; image-rendering: pixelated;}',
  '    canvas#radar-canvas {width: 120px; height: 120px; position: absolute; left: 0px; top: 0px; image-rendering: pixelated;}',
  '    canvas#radar-coord {position: absolute; left: 0px; top: 120px; image-rendering: pixelated; width: 120px; height: 18px; background: rgba(0, 0, 0, 0.41);}',
  '    div#radar-lock-button {position: absolute; left: 6px; top: 6px; width: 27px; height: 27px; cursor: pointer; image-rendering: pixelated; z-index: 12;}',
  '    div#radar-drag-button {position: absolute; left: 87px; top: 6px; width: 27px; height: 27px; cursor: move; image-rendering: pixelated; z-index: 12; pointer-events: auto;}',
  '    div#radar-compass-n {position: absolute; left: 55px; top: 1px; width: 10px; height: 9px; image-rendering: pixelated; pointer-events: none; z-index: 12;}',
  '    div#radar-compass-e {position: absolute; left: 110px; top: 55px; width: 10px; height: 9px; image-rendering: pixelated; pointer-events: none; z-index: 12;}',
  '    div#radar-compass-s {position: absolute; left: 55px; top: 110px; width: 10px; height: 9px; image-rendering: pixelated; pointer-events: none; z-index: 12;}',
  '    div#radar-compass-w {position: absolute; left: 0px; top: 55px; width: 10px; height: 9px; image-rendering: pixelated; pointer-events: none; z-index: 12;}',
  '  div {position: absolute; top: 32px; left: 10px; background: rgba(10, 10, 30, 0.95); padding: 6px 10px; border: 1px solid #603010; display: none; z-index: 11;}',
  '    canvas {image-rendering: pixelated; width: 120px; height: 18px;}',
  '    canvas {image-rendering: pixelated; width: 220px; height: 18px;}',
  '    span {color: #706850; margin-top: 3px;} "WASD = move | Mouse = look | F3 = debug"',
  '  div#hud-chat {position: absolute; bottom: 0px; left: 0px; width: 410px; height: 100px; font-size: 11px; pointer-events: auto; z-index: 8;}',
  '    div[data-layout=2100006f:10000600] {width: 100%; height: 100px; transition: opacity 333ms linear; opacity: 1;}',
  '      div[data-el=1000046f] {pointer-events: auto; cursor: pointer;}',
  '      div[data-el=10000019]',
  '        span {color: #603010; position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%); pointer-events: none;} "Send"',
  '      div[data-el=10000010]',
  '      div[data-el=10000013]',
  '      div[data-el=1000048c] {display: none; pointer-events: auto; cursor: pointer;}',
  '      div[data-el=10000522] {pointer-events: auto; cursor: pointer;}',
  '      div[data-el=10000523] {pointer-events: auto; cursor: pointer;}',
  '      div[data-el=10000524] {pointer-events: auto; cursor: pointer;}',
  '      div[data-el=10000525] {pointer-events: auto; cursor: pointer;}',
  '      div[data-el=10000011] {position: relative;}',
  '        div#chat-messages.layout-scroll-content {position: absolute; top: 0px; left: 0px; width: 100%; height: 100%; overflow-y: auto; overflow-x: hidden; padding: 0px 2px; box-sizing: border-box; color: #a09878; font-size: 11px; line-height: 1.4; scrollbar-width: none; pointer-events: auto;}',
  '      div[data-el=10000012] {pointer-events: auto; overflow: hidden;}',
  '        div {position: absolute; left: 0px; width: 16px; height: 16px; top: 0px; background-size: 16px 16px; background-repeat: no-repeat; image-rendering: pixelated; cursor: pointer;}',
  '        div {position: absolute; left: 0px; width: 16px; height: 16px; bottom: 0px; background-size: 16px 16px; background-repeat: no-repeat; image-rendering: pixelated; cursor: pointer;}',
  '        div {position: absolute; left: 0px; width: 16px; height: 36px; cursor: pointer; top: 16px;}',
  '          div {position: absolute; left: 0px; top: 0px; width: 16px; height: 3px; background-size: 16px 100%; background-repeat: no-repeat; image-rendering: pixelated;}',
  '          div {position: absolute; left: 0px; top: 3px; width: 16px; height: 30px; background-size: 16px 100%; background-repeat: no-repeat; image-rendering: pixelated;}',
  '          div {position: absolute; left: 0px; top: 33px; width: 16px; height: 3px; background-size: 16px 100%; background-repeat: no-repeat; image-rendering: pixelated;}',
  '      div[data-el=10000016] {position: relative; pointer-events: auto;}',
  '        input#chat-input {position: absolute; top: 0px; left: 0px; width: 100%; height: 100%; padding: 0px 8px; background: transparent; box-sizing: border-box; border: none none; color: #d4c8a0; font-size: 11px; pointer-events: auto; outline-color: none; outline-style: none; outline-width: initial;}',
  '  div {position: absolute; left: 0px; top: 35px; width: 250px; height: 104px; z-index: 1000; display: none; pointer-events: none; transition: opacity 333ms linear; opacity: 0.5;}',
  '    div[data-layout=21000005:10000505]',
  '      div[data-el=10000529] {pointer-events: auto; cursor: move;}',
  '      div[data-el=10000011] {position: relative; overflow: visible;}',
  '        div.layout-scroll-content {position: absolute; top: 0px; left: 0px; width: 100%; height: 100%; overflow-y: auto; overflow-x: hidden; padding: 0px 2px; box-sizing: border-box; color: #a09878; font-size: 11px; line-height: 1.4; pointer-events: auto; scrollbar-width: none;}',
  '      div[data-el=10000012] {pointer-events: auto; overflow: hidden;}',
  '        div {position: absolute; left: 0px; width: 16px; height: 16px; top: 0px; background-size: 16px 16px; background-repeat: no-repeat; image-rendering: pixelated; cursor: pointer;}',
  '        div {position: absolute; left: 0px; width: 16px; height: 16px; bottom: 0px; background-size: 16px 16px; background-repeat: no-repeat; image-rendering: pixelated; cursor: pointer;}',
  '        div {position: absolute; left: 0px; width: 16px; height: 36px; cursor: pointer; top: 16px;}',
  '          div {position: absolute; left: 0px; top: 0px; width: 16px; height: 3px; background-size: 16px 100%; background-repeat: no-repeat; image-rendering: pixelated;}',
  '          div {position: absolute; left: 0px; top: 3px; width: 16px; height: 30px; background-size: 16px 100%; background-repeat: no-repeat; image-rendering: pixelated;}',
  '          div {position: absolute; left: 0px; top: 33px; width: 16px; height: 3px; background-size: 16px 100%; background-repeat: no-repeat; image-rendering: pixelated;}',
  '      div[data-el=1000048c] {display: none; pointer-events: auto; cursor: pointer;}',
  '      div[data-el=10000010] {overflow: visible;}',
  '      div[data-el=10000016] {position: relative; pointer-events: auto;}',
  '        input {position: absolute; top: 0px; left: 0px; width: 100%; height: 100%; padding: 0px 4px; background: transparent; box-sizing: border-box; border: none none; color: #d4c8a0; font-size: 11px; pointer-events: auto; outline-color: none; outline-style: none; outline-width: initial;}',
  '      div[data-el=1000052b] {display: none;}',
  '      div[data-el=10000019]',
  '        span {color: #603010; position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%); pointer-events: none;} "Send"',
  '  div {position: absolute; left: 0px; top: 145px; width: 250px; height: 104px; z-index: 1000; display: none; pointer-events: none; transition: opacity 333ms linear; opacity: 0.5;}',
  '    div[data-layout=21000005:1000050e]',
  '      div[data-el=10000529] {pointer-events: auto; cursor: move;}',
  '      div[data-el=10000011] {position: relative; overflow: visible;}',
  '        div.layout-scroll-content {position: absolute; top: 0px; left: 0px; width: 100%; height: 100%; overflow-y: auto; overflow-x: hidden; padding: 0px 2px; box-sizing: border-box; color: #a09878; font-size: 11px; line-height: 1.4; pointer-events: auto; scrollbar-width: none;}',
  '      div[data-el=10000012] {pointer-events: auto; overflow: hidden;}',
  '        div {position: absolute; left: 0px; width: 16px; height: 16px; top: 0px; background-size: 16px 16px; background-repeat: no-repeat; image-rendering: pixelated; cursor: pointer;}',
  '        div {position: absolute; left: 0px; width: 16px; height: 16px; bottom: 0px; background-size: 16px 16px; background-repeat: no-repeat; image-rendering: pixelated; cursor: pointer;}',
  '        div {position: absolute; left: 0px; width: 16px; height: 36px; cursor: pointer; top: 16px;}',
  '          div {position: absolute; left: 0px; top: 0px; width: 16px; height: 3px; background-size: 16px 100%; background-repeat: no-repeat; image-rendering: pixelated;}',
  '          div {position: absolute; left: 0px; top: 3px; width: 16px; height: 30px; background-size: 16px 100%; background-repeat: no-repeat; image-rendering: pixelated;}',
  '          div {position: absolute; left: 0px; top: 33px; width: 16px; height: 3px; background-size: 16px 100%; background-repeat: no-repeat; image-rendering: pixelated;}',
  '      div[data-el=1000048c] {display: none; pointer-events: auto; cursor: pointer;}',
  '      div[data-el=10000010] {overflow: visible;}',
  '      div[data-el=10000016] {position: relative; pointer-events: auto;}',
  '        input {position: absolute; top: 0px; left: 0px; width: 100%; height: 100%; padding: 0px 4px; background: transparent; box-sizing: border-box; border: none none; color: #d4c8a0; font-size: 11px; pointer-events: auto; outline-color: none; outline-style: none; outline-width: initial;}',
  '      div[data-el=1000052b] {display: none;}',
  '      div[data-el=10000019]',
  '        span {color: #603010; position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%); pointer-events: none;} "Send"',
  '  div {position: absolute; left: 0px; top: 255px; width: 250px; height: 104px; z-index: 1000; display: none; pointer-events: none; transition: opacity 333ms linear; opacity: 0.5;}',
  '    div[data-layout=21000005:1000050f]',
  '      div[data-el=10000529] {pointer-events: auto; cursor: move;}',
  '      div[data-el=10000011] {position: relative; overflow: visible;}',
  '        div.layout-scroll-content {position: absolute; top: 0px; left: 0px; width: 100%; height: 100%; overflow-y: auto; overflow-x: hidden; padding: 0px 2px; box-sizing: border-box; color: #a09878; font-size: 11px; line-height: 1.4; pointer-events: auto; scrollbar-width: none;}',
  '      div[data-el=10000012] {pointer-events: auto; overflow: hidden;}',
  '        div {position: absolute; left: 0px; width: 16px; height: 16px; top: 0px; background-size: 16px 16px; background-repeat: no-repeat; image-rendering: pixelated; cursor: pointer;}',
  '        div {position: absolute; left: 0px; width: 16px; height: 16px; bottom: 0px; background-size: 16px 16px; background-repeat: no-repeat; image-rendering: pixelated; cursor: pointer;}',
  '        div {position: absolute; left: 0px; width: 16px; height: 36px; cursor: pointer; top: 16px;}',
  '          div {position: absolute; left: 0px; top: 0px; width: 16px; height: 3px; background-size: 16px 100%; background-repeat: no-repeat; image-rendering: pixelated;}',
  '          div {position: absolute; left: 0px; top: 3px; width: 16px; height: 30px; background-size: 16px 100%; background-repeat: no-repeat; image-rendering: pixelated;}',
  '          div {position: absolute; left: 0px; top: 33px; width: 16px; height: 3px; background-size: 16px 100%; background-repeat: no-repeat; image-rendering: pixelated;}',
  '      div[data-el=1000048c] {display: none; pointer-events: auto; cursor: pointer;}',
  '      div[data-el=10000010] {overflow: visible;}',
  '      div[data-el=10000016] {position: relative; pointer-events: auto;}',
  '        input {position: absolute; top: 0px; left: 0px; width: 100%; height: 100%; padding: 0px 4px; background: transparent; box-sizing: border-box; border: none none; color: #d4c8a0; font-size: 11px; pointer-events: auto; outline-color: none; outline-style: none; outline-width: initial;}',
  '      div[data-el=1000052b] {display: none;}',
  '      div[data-el=10000019]',
  '        span {color: #603010; position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%); pointer-events: none;} "Send"',
  '  div {position: absolute; left: 0px; top: 365px; width: 250px; height: 104px; z-index: 1000; display: none; pointer-events: none; transition: opacity 333ms linear; opacity: 0.5;}',
  '    div[data-layout=21000005:10000510]',
  '      div[data-el=10000529] {pointer-events: auto; cursor: move;}',
  '      div[data-el=10000011] {position: relative; overflow: visible;}',
  '        div.layout-scroll-content {position: absolute; top: 0px; left: 0px; width: 100%; height: 100%; overflow-y: auto; overflow-x: hidden; padding: 0px 2px; box-sizing: border-box; color: #a09878; font-size: 11px; line-height: 1.4; pointer-events: auto; scrollbar-width: none;}',
  '      div[data-el=10000012] {pointer-events: auto; overflow: hidden;}',
  '        div {position: absolute; left: 0px; width: 16px; height: 16px; top: 0px; background-size: 16px 16px; background-repeat: no-repeat; image-rendering: pixelated; cursor: pointer;}',
  '        div {position: absolute; left: 0px; width: 16px; height: 16px; bottom: 0px; background-size: 16px 16px; background-repeat: no-repeat; image-rendering: pixelated; cursor: pointer;}',
  '        div {position: absolute; left: 0px; width: 16px; height: 36px; cursor: pointer; top: 16px;}',
  '          div {position: absolute; left: 0px; top: 0px; width: 16px; height: 3px; background-size: 16px 100%; background-repeat: no-repeat; image-rendering: pixelated;}',
  '          div {position: absolute; left: 0px; top: 3px; width: 16px; height: 30px; background-size: 16px 100%; background-repeat: no-repeat; image-rendering: pixelated;}',
  '          div {position: absolute; left: 0px; top: 33px; width: 16px; height: 3px; background-size: 16px 100%; background-repeat: no-repeat; image-rendering: pixelated;}',
  '      div[data-el=1000048c] {display: none; pointer-events: auto; cursor: pointer;}',
  '      div[data-el=10000010] {overflow: visible;}',
  '      div[data-el=10000016] {position: relative; pointer-events: auto;}',
  '        input {position: absolute; top: 0px; left: 0px; width: 100%; height: 100%; padding: 0px 4px; background: transparent; box-sizing: border-box; border: none none; color: #d4c8a0; font-size: 11px; pointer-events: auto; outline-color: none; outline-style: none; outline-width: initial;}',
  '      div[data-el=1000052b] {display: none;}',
  '      div[data-el=10000019]',
  '        span {color: #603010; position: absolute; top: 50%; left: 50%; transform: translate(-50%, -50%); pointer-events: none;} "Send"',
  '  div#hud-toolbar-window {position: absolute; right: 0px; bottom: 0px; width: 310px; height: 100px; pointer-events: auto; z-index: 901;}',
  '    div[data-layout=21000070:10000602] {width: 310px; height: 100px;}',
  '      div[data-el=1000001b] {display: none;}',
  '    div#hud-toolbar-viewport {position: absolute; left: 5px; top: 5px; width: 300px; height: 90px; overflow: hidden; pointer-events: auto;}',
  '      div#hud-toolbar {position: absolute; left: 0px; top: 0px; width: 300px; height: 122px; pointer-events: auto; background: repeat rgba(10, 8, 4, 0.92);}',
  '        div#combat-mode-btn {position: absolute; left: 0px; top: 0px; width: 55px; height: 58px; display: flex; align-items: center; justify-content: center; cursor: pointer; background: rgba(30, 24, 16, 0.8);}',
  '          div {position: absolute; left: 11px; top: 13px; width: 32px; height: 32px; pointer-events: none; background-size: 32px 32px; background-repeat: no-repeat; image-rendering: pixelated;}',
  '        div {position: absolute; left: 55px; top: 0px; width: 7px; height: 27px; z-index: 2; background: rgba(30, 24, 16, 0.8);}',
  '        div#tb-social {position: absolute; left: 55px; top: 0px; width: 35px; height: 27px; cursor: pointer; z-index: 1; background: rgba(30, 24, 16, 0.8);}',
  '        div#tb-magic {position: absolute; left: 85px; top: 0px; width: 34px; height: 27px; cursor: pointer; z-index: 1; background: rgba(30, 24, 16, 0.8);}',
  '        div#tb-char {position: absolute; left: 115px; top: 0px; width: 34px; height: 27px; cursor: pointer; z-index: 1; background: rgba(30, 24, 16, 0.8);}',
  '        div#tb-journal {position: absolute; left: 145px; top: 0px; width: 34px; height: 27px; cursor: pointer; z-index: 1; background: rgba(30, 24, 16, 0.8);}',
  '        div#tb-map {position: absolute; left: 175px; top: 0px; width: 34px; height: 27px; cursor: pointer; z-index: 1; background: rgba(30, 24, 16, 0.8);}',
  '        div#tb-opt {position: absolute; left: 204px; top: 0px; width: 34px; height: 27px; cursor: pointer; z-index: 1; background: rgba(30, 24, 16, 0.8);}',
  '        div {position: absolute; left: 236px; top: 0px; width: 10px; height: 27px; z-index: 2; background: rgba(30, 24, 16, 0.8);}',
  '        div#tb-inv {position: absolute; left: 238px; top: 0px; width: 63px; height: 58px; cursor: pointer; background: rgba(30, 24, 16, 0.8);}',
  '          div {position: absolute; left: 31px; top: 0px; width: 32px; height: 32px; pointer-events: none; background-size: 32px 32px; background-repeat: no-repeat; image-rendering: pixelated;}',
  '        div#tb-use {position: absolute; left: 55px; top: 27px; width: 23px; height: 31px; cursor: pointer; background: rgba(30, 24, 16, 0.8);}',
  '        div {position: absolute; left: 78px; top: 27px; width: 140px; height: 31px; background: rgba(20, 18, 30, 0.7); overflow: hidden;}',
  '          div {position: absolute; left: 0px; top: 0px; width: 140px; height: 31px; background: transparent; display: none; pointer-events: none;}',
  '          div {position: absolute; left: 0px; top: 0px; width: 140px; height: 31px; background: transparent; display: none; pointer-events: none;}',
  '            div {position: absolute; left: 0px; top: 0px; width: 0px; height: 31px; overflow: hidden;}',
  '              div {position: absolute; left: 0px; top: 0px; width: 140px; height: 31px; background: transparent;}',
  '          div#tb-mana-meter {position: absolute; left: 0px; top: 0px; width: 140px; height: 31px; background: transparent; display: none; pointer-events: none; overflow: hidden;}',
  '            div {position: absolute; left: 0px; top: 0px; width: 0px; height: 31px; overflow: hidden;}',
  '              div {position: absolute; left: 0px; top: 0px; width: 146px; height: 31px; background: transparent;}',
  '          div {position: absolute; left: 0px; top: 0px; width: 140px; height: 14px; display: flex; align-items: flex-start; justify-content: center; overflow: hidden; pointer-events: none;}',
  '          div {position: absolute; left: 0px; top: 13px; width: 50px; height: 14px; background: rgba(20, 18, 30, 0.8); display: none;}',
  '            input#tb-stack-entry {position: absolute; left: 0px; top: 0px; width: 100%; height: 100%; box-sizing: border-box; background: transparent; border: none none; padding: 0px 2px 0px 0px; color: #ffffff; font-size: 10px; line-height: 14px; text-align: right; z-index: 5; outline-color: none; outline-style: none; outline-width: initial;}',
  '          div#tb-stack-slider {position: absolute; left: 50px; top: 13px; width: 90px; height: 14px; background: rgba(20, 18, 30, 0.8); display: none; cursor: pointer;}',
  '            div {position: absolute; left: 0px; top: 0px; width: 16px; height: 14px; background: rgba(60, 54, 40, 0.9); pointer-events: none;}',
  '        div#tb-examine {position: absolute; left: 218px; top: 27px; width: 22px; height: 31px; cursor: pointer; background: rgba(30, 24, 16, 0.8);}',
  '        div {position: absolute; left: 0px; top: 0px; width: 300px; height: 122px; pointer-events: none;}',
  '          div {position: absolute; left: 0px; top: 58px; width: 6px; height: 32px; background: rgba(20, 18, 30, 0.5);}',
  '          div {position: absolute; left: 6px; top: 58px; width: 32px; height: 32px; box-sizing: border-box; display: flex; align-items: center; justify-content: center; cursor: pointer; pointer-events: auto; background: no-repeat rgba(8, 12, 34, 0.85); image-rendering: pixelated;}',
  '          div {position: absolute; left: 38px; top: 58px; width: 32px; height: 32px; box-sizing: border-box; display: flex; align-items: center; justify-content: center; cursor: pointer; pointer-events: auto; background: no-repeat rgba(8, 12, 34, 0.85); image-rendering: pixelated;}',
  '          div {position: absolute; left: 70px; top: 58px; width: 32px; height: 32px; box-sizing: border-box; display: flex; align-items: center; justify-content: center; cursor: pointer; pointer-events: auto; background: no-repeat rgba(8, 12, 34, 0.85); image-rendering: pixelated;}',
  '          div {position: absolute; left: 102px; top: 58px; width: 32px; height: 32px; box-sizing: border-box; display: flex; align-items: center; justify-content: center; cursor: pointer; pointer-events: auto; background: no-repeat rgba(8, 12, 34, 0.85); image-rendering: pixelated;}',
  '          div {position: absolute; left: 134px; top: 58px; width: 32px; height: 32px; box-sizing: border-box; display: flex; align-items: center; justify-content: center; cursor: pointer; pointer-events: auto; background: no-repeat rgba(8, 12, 34, 0.85); image-rendering: pixelated;}',
  '          div {position: absolute; left: 166px; top: 58px; width: 32px; height: 32px; box-sizing: border-box; display: flex; align-items: center; justify-content: center; cursor: pointer; pointer-events: auto; background: no-repeat rgba(8, 12, 34, 0.85); image-rendering: pixelated;}',
  '          div {position: absolute; left: 198px; top: 58px; width: 32px; height: 32px; box-sizing: border-box; display: flex; align-items: center; justify-content: center; cursor: pointer; pointer-events: auto; background: no-repeat rgba(8, 12, 34, 0.85); image-rendering: pixelated;}',
  '          div {position: absolute; left: 230px; top: 58px; width: 32px; height: 32px; box-sizing: border-box; display: flex; align-items: center; justify-content: center; cursor: pointer; pointer-events: auto; background: no-repeat rgba(8, 12, 34, 0.85); image-rendering: pixelated;}',
  '          div {position: absolute; left: 262px; top: 58px; width: 32px; height: 32px; box-sizing: border-box; display: flex; align-items: center; justify-content: center; cursor: pointer; pointer-events: auto; background: no-repeat rgba(8, 12, 34, 0.85); image-rendering: pixelated;}',
  '          div {position: absolute; left: 294px; top: 58px; width: 6px; height: 32px; background: rgba(20, 18, 30, 0.5);}',
  '          div {position: absolute; left: 0px; top: 90px; width: 6px; height: 32px; background: rgba(20, 18, 30, 0.5);}',
  '          div {position: absolute; left: 6px; top: 90px; width: 32px; height: 32px; box-sizing: border-box; display: flex; align-items: center; justify-content: center; cursor: pointer; pointer-events: auto; background: no-repeat rgba(8, 12, 34, 0.85); image-rendering: pixelated;}',
  '          div {position: absolute; left: 38px; top: 90px; width: 32px; height: 32px; box-sizing: border-box; display: flex; align-items: center; justify-content: center; cursor: pointer; pointer-events: auto; background: no-repeat rgba(8, 12, 34, 0.85); image-rendering: pixelated;}',
  '          div {position: absolute; left: 70px; top: 90px; width: 32px; height: 32px; box-sizing: border-box; display: flex; align-items: center; justify-content: center; cursor: pointer; pointer-events: auto; background: no-repeat rgba(8, 12, 34, 0.85); image-rendering: pixelated;}',
  '          div {position: absolute; left: 102px; top: 90px; width: 32px; height: 32px; box-sizing: border-box; display: flex; align-items: center; justify-content: center; cursor: pointer; pointer-events: auto; background: no-repeat rgba(8, 12, 34, 0.85); image-rendering: pixelated;}',
  '          div {position: absolute; left: 134px; top: 90px; width: 32px; height: 32px; box-sizing: border-box; display: flex; align-items: center; justify-content: center; cursor: pointer; pointer-events: auto; background: no-repeat rgba(8, 12, 34, 0.85); image-rendering: pixelated;}',
  '          div {position: absolute; left: 166px; top: 90px; width: 32px; height: 32px; box-sizing: border-box; display: flex; align-items: center; justify-content: center; cursor: pointer; pointer-events: auto; background: no-repeat rgba(8, 12, 34, 0.85); image-rendering: pixelated;}',
  '          div {position: absolute; left: 198px; top: 90px; width: 32px; height: 32px; box-sizing: border-box; display: flex; align-items: center; justify-content: center; cursor: pointer; pointer-events: auto; background: no-repeat rgba(8, 12, 34, 0.85); image-rendering: pixelated;}',
  '          div {position: absolute; left: 230px; top: 90px; width: 32px; height: 32px; box-sizing: border-box; display: flex; align-items: center; justify-content: center; cursor: pointer; pointer-events: auto; background: no-repeat rgba(8, 12, 34, 0.85); image-rendering: pixelated;}',
  '          div {position: absolute; left: 262px; top: 90px; width: 32px; height: 32px; box-sizing: border-box; display: flex; align-items: center; justify-content: center; cursor: pointer; pointer-events: auto; background: no-repeat rgba(8, 12, 34, 0.85); image-rendering: pixelated;}',
  '          div {position: absolute; left: 292px; top: 90px; width: 8px; height: 32px; background: rgba(20, 18, 30, 0.5);}',
  '  div {position: absolute; width: 610px; height: 90px; pointer-events: none; z-index: 960; left: 50%; margin-left: -305px; bottom: 110px; display: none;}',
  '    div {position: absolute; left: 0px; top: 0px; width: 610px; height: 90px; pointer-events: none;}',
  '      div[data-layout=21000073:100006a4]',
  '        div[data-el=100006a4]',
  '    div {position: absolute; left: 5px; top: 5px; width: 600px; height: 80px; pointer-events: none; overflow: hidden;}',
  '      div[data-layout=21000010:1000009f]',
  '        div[data-el=100000a0]',
  '        div[data-el=1000048b]',
  '        div[data-el=100000a3] {pointer-events: auto; cursor: pointer;}',
  '        div[data-el=100000a4] {pointer-events: auto; cursor: pointer;}',
  '        div[data-el=100000a5] {pointer-events: auto; cursor: pointer;}',
  '        div[data-el=100000a6] {pointer-events: auto; cursor: pointer;}',
  '        div[data-el=100000a7] {pointer-events: auto; cursor: pointer;}',
  '        div[data-el=100000a8] {pointer-events: auto; cursor: pointer;}',
  '        div[data-el=100000a9] {pointer-events: auto; cursor: pointer;}',
  '        div[data-el=100005c2] {pointer-events: auto; cursor: pointer;}',
  '        div[data-el=100000aa] {pointer-events: auto;}',
  '        div[data-el=100000ab] {display: none; pointer-events: auto;}',
  '        div[data-el=100000ac] {display: none; pointer-events: auto;}',
  '        div[data-el=100000ad] {display: none; pointer-events: auto;}',
  '        div[data-el=100000ae] {display: none; pointer-events: auto;}',
  '        div[data-el=100000af] {display: none; pointer-events: auto;}',
  '        div[data-el=100000b0] {display: none; pointer-events: auto;}',
  '        div[data-el=100005c3] {display: none; pointer-events: auto;}',
  '        div[data-el=100000b1] {display: none; pointer-events: auto; cursor: pointer;}',
  '        div[data-el=10000452] {pointer-events: none;}',
  '        div[data-el=10000453] {pointer-events: none;}',
  '        div[data-el=10000454] {pointer-events: none;}',
  '        div[data-el=100000b2] {pointer-events: auto; cursor: pointer;}',
  '  div {position: absolute; width: 610px; height: 90px; pointer-events: none; z-index: 960; left: 50%; margin-left: -305px; bottom: 110px; display: none;}',
  '    div {position: absolute; left: 0px; top: 0px; width: 610px; height: 90px; pointer-events: none;}',
  '      div[data-layout=21000073:100006a4]',
  '        div[data-el=100006a4]',
  '    div {position: absolute; left: 5px; top: 5px; width: 600px; height: 80px; pointer-events: auto; overflow: hidden;}',
  '      div[data-layout=21000007:1000004b]',
  '        div[data-el=10000053] {overflow: visible; pointer-events: auto; cursor: pointer;}',
  '          div.layout-text {position: absolute; left: 18px; top: 0px; height: 100%; display: flex; align-items: center; white-space: nowrap; pointer-events: none; z-index: 5;}',
  '            span {color: #e8c87a;} "Repeat Attacks"',
  '        div[data-el=10000054] {overflow: visible; pointer-events: auto; cursor: pointer;}',
  '          div.layout-text {position: absolute; left: 18px; top: 0px; height: 100%; display: flex; align-items: center; white-space: nowrap; pointer-events: none; z-index: 5;}',
  '            span {color: #e8c87a;} "Auto Target"',
  '        div[data-el=10000055] {overflow: visible; pointer-events: auto; cursor: pointer;}',
  '          div.layout-text {position: absolute; left: 18px; top: 0px; height: 100%; display: flex; align-items: center; white-space: nowrap; pointer-events: none; z-index: 5;}',
  '            span {color: #e8c87a;} "Keep in View"',
  '        div[data-el=100005ef]',
  '        div[data-el=1000004f] {cursor: pointer; pointer-events: auto;}',
  '        div[data-el=1] {left: 348px; z-index: 2;}',
  '        div[data-el=2] {width: 0px;}',
  '        div[data-el=10000057] {cursor: pointer; pointer-events: auto;}',
  '        div[data-el=10000058] {cursor: pointer; pointer-events: auto;}',
  '        div[data-el=10000059] {cursor: pointer; pointer-events: auto;}',
];

/** Layout double: each handle root carries its layout id, each element its element id. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function stubLayoutRenderer(ui: any): void {
  const makeHandle = (layoutId: number, parent: HTMLElement, opts?: { subtreeElementId?: number }) => {
    const root = domWindow.document.createElement('div') as HTMLElement;
    root.setAttribute('data-layout', (layoutId >>> 0).toString(16) + (opts?.subtreeElementId ? ':' + (opts.subtreeElementId >>> 0).toString(16) : ''));
    parent.appendChild(root);
    const elements = new Map<number, HTMLElement>();
    const getOrCreate = (id: number): HTMLElement => {
      let el = elements.get(id);
      if (!el) { el = domWindow.document.createElement('div') as HTMLElement; el.setAttribute('data-el', (id >>> 0).toString(16)); root.appendChild(el); elements.set(id, el); }
      return el;
    };
    return {
      root, layoutId, elements: { get: (id: number) => getOrCreate(id), set: () => {} },
      setText: () => {}, setInteractive: () => {}, setState: () => {},
      setVisible: (id: number, v: boolean) => { getOrCreate(id).style.display = v ? '' : 'none'; }, setFill: () => {}, setPalette: () => {}, setTexture: () => {},
      setScrollable: () => ({ contentEl: root, setPosition() {}, scrollToBottom() {}, appendContent() {} }),
      close: () => { root.remove(); }, destroy: () => { root.remove(); },
    };
  };
  ui.getTexURL = () => null;
  ui.layoutRenderer = { render: makeHandle, renderPanel: (l: number, p: HTMLElement) => makeHandle(l, p), getTextureDataURLWithAlpha: () => null };
}

/** One line per element: tag, id, classes, the double's ids, inline style, and a leaf's text. */
function dump(el: Element, depth = 0, out: string[] = []): string[] {
  const id = el.id ? '#' + el.id : '';
  const cls = el.getAttribute('class') ? '.' + el.getAttribute('class')!.trim().split(/\s+/).join('.') : '';
  const attrs = ['data-layout', 'data-el'].map((a) => el.getAttribute(a) ? `[${a}=${el.getAttribute(a)}]` : '').join('');
  const style = el.getAttribute('style') ? ` {${el.getAttribute('style')}}` : '';
  const text = el.children.length === 0 && el.textContent?.trim() ? ` "${el.textContent.trim().slice(0, 40)}"` : '';
  out.push(`${'  '.repeat(depth)}${el.tagName.toLowerCase()}${id}${cls}${attrs}${style}${text}`);
  for (const c of el.children) dump(c, depth + 1, out);
  return out;
}

/** A manual clock: frames run on frame(), timers on advance(); now() can tick per read. */
class FakeScheduler {
  t = 0;
  /** Added to the clock on every now() read (a step's cost, as the driver sees it). */
  perRead = 0;
  /** Background-tab throttling: no timer fires sooner than this. */
  minTimerMs = 0;
  frames: Array<{ cb: () => void; live: boolean }> = [];
  timers: Array<{ at: number; cb: () => void; live: boolean }> = [];
  now = (): number => { const v = this.t; this.t += this.perRead; return v; };
  requestFrame = (cb: () => void): (() => void) => { const f = { cb, live: true }; this.frames.push(f); return () => { f.live = false; }; };
  setTimer = (cb: () => void, ms: number): (() => void) => { const tm = { at: this.t + Math.max(ms, this.minTimerMs), cb, live: true }; this.timers.push(tm); return () => { tm.live = false; }; };
  frame(ms = 16): void {
    this.t += ms;
    const due = this.frames;
    this.frames = [];
    for (const f of due) if (f.live) { f.live = false; f.cb(); }
  }
  advance(ms: number): void {
    const end = this.t + ms;
    for (;;) {
      const next = this.timers.filter((x) => x.live && x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      this.t = next.at;
      next.live = false;
      next.cb();
    }
    this.t = Math.max(this.t, end);
  }
}

const settle = () => new Promise((r) => setTimeout(r, 0));
const LOGIN = { type: 'objectCreate' };

function driver(sched: FakeScheduler, build: () => Iterator<unknown> | null | void, over: Partial<HudFirstDeps<typeof LOGIN>> = {}) {
  let holding = true;
  const warnings: string[] = [];
  const hud = new HudFirstBuild<typeof LOGIN>({
    on: () => true, isLoginArrival: () => true, isShown: () => false, stillWanted: () => holding,
    openTunnel: () => {}, build, now: sched.now, requestFrame: sched.requestFrame, setTimer: sched.setTimer,
    log: () => {}, warn: (m) => { warnings.push(m); }, ...over,
  });
  return { hud, warnings, setHolding: (v: boolean) => { holding = v; } };
}

describe('HUD build split: the stepped showGame', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let GameUICtor: any;
  const saved: Partial<Record<(typeof DOM_GLOBALS)[number], unknown>> = {};
  beforeAll(async () => {
    installDomGlobals(domWindow, DOM_GLOBALS, saved);
    GameUICtor = (await import('../packages/renderer/src/ui/GameUI.js')).GameUI;
  });
  afterAll(() => {
    const g = globalThis as Record<string, unknown>;
    for (const key of DOM_GLOBALS) g[key] = saved[key];
  });

  function makeUI() {
    domWindow.document.body.innerHTML = '';
    const container = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(container);
    const ui = new GameUICtor(container);
    stubLayoutRenderer(ui);
    const hudDump = (): string[] => dump(container.querySelector('#game-hud'));
    return { ui, container, hudDump };
  }

  it('(a) showGame() (the synchronous drain) builds the golden DOM', () => {
    const { ui, hudDump } = makeUI();
    ui.showGame();
    expect(hudDump()).toEqual(GOLDEN_HUD);
  });

  it('(a, b) the stepped driver builds the same DOM across several slices, panel by panel', async () => {
    const { ui, container, hudDump } = makeUI();
    const sched = new FakeScheduler();
    sched.perRead = 25; // two steps per 40 ms slice
    const { hud, warnings } = driver(sched, () => ui.showGameSteps());
    const p = hud.gateFor(LOGIN)!;
    const has = (sel: string) => container.querySelector(sel) !== null;
    sched.frame(); // the tunnel's frame: nothing built
    expect(has('#hud-vitals')).toBe(false);
    sched.frame(); // slice 1
    expect(has('#hud-vitals')).toBe(true);
    expect(has('#hud-toolbar-window')).toBe(false);
    for (let i = 0; i < 20 && hud.debugReadings.endedAt === null; i++) sched.frame();
    sched.frame(); // the release frame
    await settle();
    let done = false;
    void p.then(() => { done = true; });
    await settle();
    expect(done).toBe(true);
    expect(warnings).toEqual([]);
    const r = hud.debugReadings;
    expect(r.mode).toBe('sliced');
    expect(r.steps).toBe(10); // 9 yields in showGameSteps (8 in renderHUDSteps): 10 segments
    expect(r.slices).toBe(5);
    expect(r.deadlineFired).toBe(false);
    expect(hudDump()).toEqual(GOLDEN_HUD);
  });

  it('(a) a deadline drain mid-build still ends on the golden DOM', () => {
    const { ui, hudDump } = makeUI();
    const sched = new FakeScheduler();
    sched.perRead = 25;
    const { hud } = driver(sched, () => ui.showGameSteps());
    hud.gateFor(LOGIN);
    sched.frame(); sched.frame(); // one slice
    expect(hud.debugReadings.steps).toBe(2);
    // The tab goes hidden: no more frames, timers throttled to 1 s. One fallback slice, then the deadline.
    sched.minTimerMs = 1000;
    sched.advance(HUD_BUILD_DEADLINE_MS);
    expect(hud.debugReadings.deadlineFired).toBe(true);
    expect(hud.debugReadings.endedAt).not.toBeNull();
    expect(hudDump()).toEqual(GOLDEN_HUD);
  });
  it('(e) a re-login: a system line raised between steps reaches the new log, never the old one', async () => {
    const { ui, container } = makeUI();
    ui.showGame(); // the first session's HUD
    ui.addSystemMessage('first session line');
    const oldLog = container.querySelector('#chat-messages') as HTMLElement;
    expect(oldLog.textContent).toContain('first session line');
    const oldHtml = oldLog.innerHTML;
    const sched = new FakeScheduler();
    sched.perRead = 25; // two steps per slice
    const { hud } = driver(sched, () => ui.showGameSteps());
    hud.gateFor(LOGIN);
    sched.frame(); sched.frame(); // slice 1: the layer is emptied; the new chat log does not exist yet
    expect(container.querySelector('#chat-messages')).toBeNull();
    ui.addSystemMessage('mid-build line');
    for (let i = 0; i < 20 && hud.debugReadings.endedAt === null; i++) sched.frame();
    await settle();
    const newLog = container.querySelector('#chat-messages') as HTMLElement;
    expect(newLog).not.toBe(oldLog);
    expect(newLog.textContent).toContain('mid-build line');
    expect(oldLog.innerHTML).toBe(oldHtml); // the detached log was not written to
    expect(oldLog.textContent).not.toContain('mid-build line');
  });

  it('(g) a throwing step: onBuildFailed picks up the chat log, flushes queued lines, runs the tail', async () => {
    const { ui, container } = makeUI();
    ui.renderFloatyChatWindows = () => { throw new Error('floaty chat blew up'); }; // the step after the main chat's
    const sched = new FakeScheduler();
    const recovery: string[] = [];
    const { hud, warnings } = driver(sched, () => ui.showGameSteps(), {
      onBuildFailed: () => { ui.recoverChatLog(); recovery.push('tail'); },
    });
    const p = hud.gateFor(LOGIN)!;
    sched.frame(); // tunnel
    // One step per slice from here, so a line can be raised mid-build.
    sched.perRead = HUD_SLICE_BUDGET_MS;
    sched.frame(); sched.frame(); sched.frame();
    ui.addSystemMessage('queued before the throw');
    for (let i = 0; i < 10 && hud.debugReadings.endedAt === null; i++) sched.frame();
    sched.frame(); // release
    let done = false;
    void p.then(() => { done = true; });
    await settle();
    expect(done).toBe(true);
    expect(warnings.length).toBe(1);
    expect(recovery).toEqual(['tail']);
    const log = container.querySelector('#chat-messages') as HTMLElement;
    expect(log).not.toBeNull();
    expect(log.textContent).toContain('queued before the throw');
    ui.addSystemMessage('after the recovery'); // the log reference is live again
    expect(log.textContent).toContain('after the recovery');
  });

  it('(h) a throwing step in a bare drain (GameplayUiShow.enter) lifts the layout-save hold', () => {
    const { ui } = makeUI();
    ui.renderFloatyChatWindows = () => { throw new Error('floaty chat blew up'); };
    const steps = ui.showGameSteps();
    expect(() => { while (!steps.next().done) { /* GameplayUiShow.enter's drain */ } }).toThrow('floaty chat blew up');
    domWindow.localStorage.setItem('ac_ui_state', 'stale');
    ui.persistUIState();
    expect(domWindow.localStorage.getItem('ac_ui_state')).not.toBe('stale');
  });

  it('(h) endUiStatePersistHold (teardownWorldState) lifts the hold of a build abandoned mid-way', () => {
    const { ui } = makeUI();
    const steps = ui.showGameSteps();
    steps.next(); steps.next(); // dropped here: never resumed
    domWindow.localStorage.setItem('ac_ui_state', 'stale');
    ui.persistUIState();
    expect(domWindow.localStorage.getItem('ac_ui_state')).toBe('stale');
    ui.endUiStatePersistHold();
    ui.persistUIState();
    expect(domWindow.localStorage.getItem('ac_ui_state')).not.toBe('stale');
  });

  it('(h) a toolbar click between slices leaves the stored UI state unchanged; restoreUIState lifts the hold', () => {
    const { ui, container } = makeUI();
    const saved = JSON.stringify({ inventoryVisible: true, magicVisible: false });
    domWindow.localStorage.setItem('ac_ui_state', saved);
    const steps = ui.showGameSteps();
    let guard = 0;
    while (!container.querySelector('#tb-inv') && guard++ < 20) steps.next();
    const inv = container.querySelector('#tb-inv') as HTMLElement;
    expect(inv).not.toBeNull();
    inv.dispatchEvent(new domWindow.MouseEvent('click', { bubbles: true }));
    expect(domWindow.localStorage.getItem('ac_ui_state')).toBe(saved);
    while (!steps.next().done) { /* the rest of the build */ }
    expect(domWindow.localStorage.getItem('ac_ui_state')).toBe(saved);
    ui.restoreUIState();
    ui.persistUIState();
    expect(domWindow.localStorage.getItem('ac_ui_state')).not.toBe(saved); // persisting works again
  });
});

describe('HUD build split: the slice driver (c)', () => {
  function* counted(log: string[], n: number, cost: { sched: FakeScheduler; ms: number }) {
    for (let i = 1; i < n; i++) { log.push(`s${i}`); cost.sched.t += cost.ms; yield; }
    log.push(`s${n}`); cost.sched.t += cost.ms;
  }

  it('the budget groups steps per slice, and a step over budget runs alone (at least one per slice)', () => {
    const sched = new FakeScheduler();
    const log: string[] = [];
    const { hud } = driver(sched, () => counted(log, 6, { sched, ms: 15 }));
    hud.gateFor(LOGIN);
    sched.frame();
    expect(log).toEqual([]);
    sched.frame();
    expect(log).toEqual(['s1', 's2', 's3']); // 15 + 15 = 30 < 40: one more; 45 >= 40: stop
    sched.frame();
    expect(log).toEqual(['s1', 's2', 's3', 's4', 's5', 's6']);
    // Two slices of 45 ms with one 16 ms frame between them.
    expect(hud.debugReadings).toMatchObject({ steps: 6, slices: 2, maxSliceMs: 45, buildMs: 45 + 16 + 45, deadlineFired: false });
    const sched2 = new FakeScheduler();
    const log2: string[] = [];
    const d2 = driver(sched2, () => counted(log2, 3, { sched: sched2, ms: HUD_SLICE_BUDGET_MS * 3 }));
    d2.hud.gateFor(LOGIN);
    sched2.frame(); sched2.frame();
    expect(log2).toEqual(['s1']);
    sched2.frame();
    expect(log2).toEqual(['s1', 's2']);
  });

  it('the deadline drains the rest synchronously', async () => {
    const sched = new FakeScheduler();
    const log: string[] = [];
    const { hud } = driver(sched, () => counted(log, 8, { sched, ms: 30 }));
    const p = hud.gateFor(LOGIN)!;
    sched.frame(); sched.frame();
    expect(log.length).toBe(2);
    // Hidden tab from here (timers throttled to 1 s): the pending frame fallback runs a slice at
    // 250 ms, the next one at ~1.25 s, the one after would come past the deadline (1.5 s), so the
    // deadline drains the rest: 2 + 2 + 2 steps by fallback slices, the last 2 by the deadline.
    sched.minTimerMs = 1000;
    sched.advance(HUD_BUILD_DEADLINE_MS);
    expect(log.length).toBe(8);
    expect(hud.debugReadings.deadlineFired).toBe(true);
    expect(hud.debugReadings.slices).toBe(4);
    sched.advance(1000); // the deadline releases on the next frame (here: its throttled fallback)
    let done = false;
    void p.then(() => { done = true; });
    await settle();
    expect(done).toBe(true);
  });

  it('a reset mid-build (gate clear) stops it: no further step runs, the hold resolves', async () => {
    const sched = new FakeScheduler();
    const log: string[] = [];
    const d = driver(sched, () => counted(log, 8, { sched, ms: 30 }));
    const p = d.hud.gateFor(LOGIN)!;
    sched.frame(); sched.frame();
    expect(log).toEqual(['s1', 's2']);
    d.setHolding(false);
    sched.frame(); sched.frame(); sched.advance(HUD_BUILD_DEADLINE_MS * 2);
    expect(log).toEqual(['s1', 's2']);
    let done = false;
    void p.then(() => { done = true; });
    await settle();
    expect(done).toBe(true);
  });

  it('(f) with a real GatedEventQueue: the login dispatches a frame after the last slice, never in it', async () => {
    const sched = new FakeScheduler();
    const log: string[] = [];
    function* build() { log.push('step1'); sched.t += 30; yield; log.push('step2'); sched.t += 30; }
    // eslint-disable-next-line prefer-const
    let q: GatedEventQueue<typeof LOGIN>;
    const hud = new HudFirstBuild<typeof LOGIN>({
      on: () => true, isLoginArrival: (e) => e === LOGIN, isShown: () => false, stillWanted: () => q.isHolding,
      openTunnel: () => {}, build: () => build(), now: sched.now, requestFrame: sched.requestFrame, setTimer: sched.setTimer,
      log: () => {}, warn: () => {},
    });
    q = new GatedEventQueue<typeof LOGIN>({ dispatch: () => log.push('dispatch-create'), gateFor: (e) => hud.gateFor(e) ?? null });
    q.push(LOGIN);
    for (let f = 1; f <= 5; f++) {
      sched.frame();
      await settle(); // the gate's release runs in microtasks after the frame's callbacks
      log.push(`| frame ${f}`);
    }
    expect(log).toEqual(['| frame 1', 'step1', 'step2', '| frame 2', 'dispatch-create', '| frame 3', '| frame 4', '| frame 5']);
  });

  it('(i) GameplayUiShow.reset() mid-build with no clear(): no further step, and the login is released', async () => {
    const sched = new FakeScheduler();
    const log: string[] = [];
    const gameplayUi = new GameplayUiShow(function* () { log.push('s1'); yield; log.push('s2'); yield; log.push('s3'); });
    // eslint-disable-next-line prefer-const
    let q: GatedEventQueue<typeof LOGIN>;
    const hud = new HudFirstBuild<typeof LOGIN>({
      on: () => true, isLoginArrival: (e) => e === LOGIN, isShown: () => gameplayUi.isShown, stillWanted: () => q.isHolding,
      session: () => gameplayUi.sessionId, openTunnel: () => {}, build: () => gameplayUi.enterSteps(),
      now: () => { sched.t += HUD_SLICE_BUDGET_MS; return sched.t; }, // one step per slice
      requestFrame: sched.requestFrame, setTimer: sched.setTimer, log: () => {}, warn: () => {},
    });
    q = new GatedEventQueue<typeof LOGIN>({
      dispatch: () => log.push('dispatch-create'),
      gateFor: (e) => hud.gateFor(e) ?? null,
      afterRelease: () => { hud.endHold(); }, // as main.ts
    });
    q.push(LOGIN);
    sched.frame(); sched.frame();
    expect(log).toEqual(['s1']);
    gameplayUi.reset(); // a stalled session's teardown; no clear() follows
    sched.frame(); sched.frame(); sched.advance(HUD_BUILD_DEADLINE_MS * 2);
    await settle();
    expect(log).toEqual(['s1', 'dispatch-create']); // no further step; never stranded
    expect(q.isHolding).toBe(false);
  });

  it('a throwing step still resolves, after the steps before it', async () => {
    const sched = new FakeScheduler();
    const log: string[] = [];
    function* throwsAtThree() { log.push('s1'); yield; log.push('s2'); yield; throw new Error('step 3 blew up'); }
    const d = driver(sched, () => throwsAtThree());
    const p = d.hud.gateFor(LOGIN)!;
    sched.frame(); sched.frame(); sched.frame();
    let done = false;
    void p.then(() => { done = true; });
    await settle();
    expect(done).toBe(true);
    expect(log).toEqual(['s1', 's2']);
    expect(d.warnings.length).toBe(1);
    expect(d.hud.debugReadings.endedAt).not.toBeNull();
  });
});

describe('HUD build split: GameplayUiShow steps (d)', () => {
  it('enterSteps hands the steps over unrun; enter() drains; both once per session', () => {
    const log: string[] = [];
    const ui = new GameplayUiShow(function* () { log.push('a'); yield; log.push('b'); });
    const steps = ui.enterSteps()!;
    expect(ui.isShown).toBe(true);
    expect(log).toEqual([]);
    steps.next();
    expect(log).toEqual(['a']);
    steps.next();
    expect(log).toEqual(['a', 'b']);
    expect(ui.enterSteps()).toBeNull();
    ui.enter();
    expect(log).toEqual(['a', 'b']);
    ui.reset();
    ui.enter();
    expect(log).toEqual(['a', 'b', 'a', 'b']);
  });
  it('a plain callback still works: enter() calls it once, enterSteps() returns a finished iterator', () => {
    let shows = 0;
    const ui = new GameplayUiShow(() => { shows++; });
    const steps = ui.enterSteps()!;
    expect(shows).toBe(1);
    expect(steps.next().done).toBe(true);
    ui.enter();
    expect(shows).toBe(1);
  });
});
