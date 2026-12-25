/** The era's monster table (name, …), each split into its own chunk (tools/build-monster-tables.ts). */
export type MonsterTableRow = [string, string, number, number, string];
export async function loadMonsterTable(era: 'eol' | 'dm' | 'ac1999'): Promise<MonsterTableRow[]> {
  const mod = era === 'ac1999' ? await import('./monsters/ac1999.ts') : era === 'eol' ? await import('./monsters/eol.ts') : await import('./monsters/dm.ts');
  return JSON.parse(mod.default) as MonsterTableRow[];
}
