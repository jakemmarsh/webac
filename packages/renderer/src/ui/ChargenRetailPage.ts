/**
 * FEATURE.retail-character-prefill — the "bring back your retail character"
 * page's state and words. It is a view of the Heritage page (the first one),
 * opened from the bottom bar; GameUI draws it with that page's own parts.
 *
 * Retail had nothing like it: a named exception in CLAUDE.md.
 */
import type { RetailCharacter } from '../retailCharacter/RetailCharacter.js';
import { RETAIL_SERVERS } from '../retailCharacter/TreeStatsLookup.js';
import { hasStats, heritageForRace, type PrefillPlan } from './ChargenPrefill.js';
import { isOlthoiHeritage } from './ChargenRefusal.js';
import { HERITAGE_ROWS } from './HeritageRows.js';
import type { TextRun } from './HeritageText.js';

/** The bottom bar's button on the Heritage page. */
export const RETAIL_BUTTON_LABEL = 'Recreate Retail Character';
export const RETAIL_LOOK_UP_LABEL = 'Look Up';
export const RETAIL_USE_LABEL = 'Use It';
export const RETAIL_NAME_LABEL = 'Your character\'s name';
/** What the Heritage tab reads while the view is open. */
export const RETAIL_TAB_LABEL = 'Lookup';

export type RetailPageResult =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'not_found' }
  | { kind: 'not_retail' }
  | { kind: 'unavailable' }
  | { kind: 'no_name' }
  /** The name was on more than one server; the player picks from the list. */
  | { kind: 'choose' }
  | { kind: 'olthoi_not_offered'; character: RetailCharacter }
  | { kind: 'found'; character: RetailCharacter; plan: PrefillPlan };

export interface RetailPageState {
  open: boolean;
  name: string;
  /** The characters found when there is a choice to make (two or more), else empty. */
  choices: RetailCharacter[];
  result: RetailPageResult;
  /** The name the last "Use It" filled in: never left on the next character. */
  usedName: string | null;
}

export const newRetailPageState = (): RetailPageState => ({ open: false, name: '', choices: [], result: { kind: 'idle' }, usedName: null });

export const serverLabel = (id: string): string => RETAIL_SERVERS.find((s) => s.id === id)?.label ?? id;

/** The Heritage page's name for a record's race: TreeStats says "Shadowbound", "Gearknight", "OlthoiAcid". */
export function raceLabel(race: string): string {
  const heritage = heritageForRace(race);
  return HERITAGE_ROWS.find((r) => r.key === heritage)?.fallback ?? race;
}

/** "January 31, 2017", in UTC (the day the record names). */
export function recordDate(ms: number): string {
  return new Date(ms).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
}

const LEVEL_1 = 'This makes a new level 1 character. Your old level, items, spells and experience do not come back.';

const head = (text: string): TextRun => ({ text: `${text}\n`, colorIndex: 1 });
const body = (text: string): TextRun => ({ text: `${text}\n\n`, colorIndex: 0 });

function foundRuns(c: RetailCharacter, plan: PrefillPlan): TextRun[] {
  const about = [`${serverLabel(c.server)}. ${raceLabel(c.race)}, ${c.gender.toLowerCase() || 'gender not recorded'}.`];
  if (c.level !== null) about.push(`Level ${c.level} when last recorded${c.recordedAt !== null ? `, ${recordDate(c.recordedAt)}` : ''}.`);
  if (c.bornAt !== null) about.push(`Born ${recordDate(c.bornAt)}.`);
  if (c.changedAfterShutdown) about.push('This record changed after the retail servers closed, so parts of it may not be from retail.');
  const runs: TextRun[] = [head(c.name), body(about.join('\n'))];
  if (!plan.statsRecorded && !isOlthoiHeritage(plan.heritage)) {
    runs.push(head('Only the name, race and gender were found'), body('The TreeStats plugin was not used on this character, so its level, attributes and skills were never recorded. Choose the attributes and skills yourself on the Profession and Skills pages.'));
  }
  runs.push(head('Starting over'), body(LEVEL_1));

  const filled: string[] = [];
  if (plan.nameKept) filled.push(`Name: ${c.name}`);
  if (plan.heritage !== null) filled.push(`Heritage: ${raceLabel(c.race)}`);
  if (plan.attributes) {
    const a = plan.attributes;
    filled.push(`Strength ${a.strength}, Endurance ${a.endurance}, Coordination ${a.coordination}, Quickness ${a.quickness}, Focus ${a.focus}, Self ${a.self}`);
  }
  const s = plan.skills;
  if (s && s.specialized.length > 0) filled.push(`Specialized: ${s.specialized.join(', ')}`);
  if (s && s.trained.length > 0) filled.push(`Trained: ${s.trained.join(', ')}`);
  runs.push(head('Filled in for you'), body(filled.join('\n')));

  const left: string[] = [];
  if (plan.heritage === null) left.push(`This world has no ${raceLabel(c.race)} characters. Choose another on the Heritage page.`);
  if (!plan.nameKept) left.push('The name is not allowed for a new character. Choose one on the Summary page.');
  if (s) {
    if (s.unaffordable.length > 0) left.push(`Not enough starting credits for: ${s.unaffordable.join(', ')}.`);
    if (s.notSpecialized.length > 0) left.push(`Trained, not specialized: ${s.notSpecialized.join(', ')}.`);
    if (s.missing.length > 0) left.push(`Not a skill in this world: ${s.missing.join(', ')}.`);
    if (s.weaponCredits > 0) left.push(`${s.weaponCredits} skill credits are kept for you to choose a weapon skill on the Skills page.`);
    if (!plan.attributes) left.push('The starting attributes were not recorded. Choose them on the Profession page.');
  }
  if (plan.attributesTrimmed) left.push('The old attributes add up to more than a new character gets, so the lowest were reduced.');
  left.push('Your looks were not recorded. Choose them on the Appearance page.');
  runs.push(head('Left out or up to you'), { text: `${left.join('\n\n')}\n\nYou can change anything before you finish.`, colorIndex: 0 });
  return runs;
}

/** The framed text for the page's state. */
export function retailPageRuns(state: RetailPageState): TextRun[] {
  const r = state.result;
  const name = state.name.trim();
  switch (r.kind) {
    case 'idle':
      return [
        head('Recreate your retail character'),
        body('Type your character\'s name and press Look Up. All nine retail servers are searched. The heritage, attributes, skills and name are filled in for you, and you can change anything before you finish.'),
        head('Starting over'), body(LEVEL_1),
        { text: 'The record comes from treestats.net, a player-run site. It has the characters of players who used its plugin before the servers closed in 2017. Of others in their allegiances it has only the name, race and gender.', colorIndex: 0 },
      ];
    case 'loading': return [{ text: `Looking for ${name} on the nine retail servers...`, colorIndex: 0 }];
    case 'no_name': return [{ text: 'Type your character\'s name first.', colorIndex: 0 }];
    case 'not_found':
      return [
        head('Not found'),
        body(`There is no record of ${name} on any retail server.`),
        { text: 'Check the spelling: it has to be the whole name. Only players who used the TreeStats plugin, and others in their allegiances, were recorded.\n\nThe left arrow returns to creating a character as usual.', colorIndex: 0 },
      ];
    case 'not_retail':
      return [head('Not a retail character'), { text: `The ${name} on record was first uploaded after the retail servers closed on January 31, 2017.`, colorIndex: 0 }];
    case 'choose':
      return [
        head('More than one'), body(`There was a ${name} on ${state.choices.length} servers. Choose yours from the list.`),
        ...state.choices.flatMap((c) => [head(serverLabel(c.server)), body(`${raceLabel(c.race)}, ${c.gender.toLowerCase() || 'gender not recorded'}. ${hasStats(c) ? `Level ${c.level ?? 'not recorded'}.` : 'Only the name, race and gender were recorded.'}`)]),
      ];
    case 'unavailable':
      return [head('No answer'), { text: 'treestats.net did not answer. Press Look Up to try again, or the left arrow to create a character as usual.', colorIndex: 0 }];
    case 'olthoi_not_offered':
      return [head(r.character.name), { text: 'This character was an Olthoi, and this world has no Olthoi characters.\n\nThe left arrow returns to creating a character as usual.', colorIndex: 0 }];
    case 'found': return foundRuns(r.character, r.plan);
  }
}
