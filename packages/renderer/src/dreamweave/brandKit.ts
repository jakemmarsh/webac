/**
 * DreamWeave fork: brand the launcher's text at its one sink.
 *
 * LauncherScreen draws every string through its LauncherKit (`text`, `measure`, `message`,
 * `textEntry`). Upstream's strings say "webAC" in many places (worldDirectory.ts, AccountBoot.ts,
 * ConnectionNotices.ts, LauncherScreen.ts); wrapping the kit swaps the name in the DreamWeave edition
 * without editing each string (so upstream merges stay clean). `measure` is wrapped too, so line
 * wrapping measures the text that is drawn.
 */
import { brandText } from './edition.js';

const TEXT_ARG_AT: Readonly<Record<string, number>> = { text: 0, message: 0, textEntry: 0, measure: 1 };

export function brandKit<T extends object>(kit: T): T {
  return new Proxy(kit, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver) as unknown;
      if (typeof v !== 'function') return v;
      const at = typeof prop === 'string' ? TEXT_ARG_AT[prop] : undefined;
      return (...args: unknown[]) => {
        if (at !== undefined && typeof args[at] === 'string') args[at] = brandText(args[at] as string);
        return (v as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}
