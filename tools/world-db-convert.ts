/**
 * MySQL→SQLite converter for the ACE world database: dat/world.sqlite.
 *
 *   npx tsx tools/world-db-convert.ts                 build dat/world.sqlite (base + Patches)
 *   npx tsx tools/world-db-convert.ts --out <path>    build somewhere else
 *   npx tsx tools/world-db-convert.ts --check [path]  is this DB a complete build? (exit 1 when not)
 *   npx tsx tools/world-db-convert.ts --base-only     ACE-World-16PY alone (February 2005; never the default)
 *
 * The end-of-retail world is TWO repos, applied the way ACE's own release scripts concatenate them
 * (ACE-World-16PY-Patches Database/compiled/compile-world.bat):
 *   1. world-db-raw/ACE-World-16PY/Database          the base, 16 P.Y. / February 2005 (compiled/compile.bat)
 *   2. world-db-raw/ACE-World-16PY-Patches/Database/Patches   everything after it (compiled/compile-patches.bat)
 * A patch file replaces what it names: `DELETE FROM weenie WHERE class_Id = N` and the row's properties go
 * with it (the schema's ON DELETE CASCADE keys), then the INSERTs. Until 2026-12-20 this tool read the base
 * alone and swallowed every SQL error, so dat/world.sqlite had 29,570 of the world's 43,911 weenies, no emote
 * actions at all, and nothing said so. Now: the Patches tree is required, any statement that fails fails the
 * build, the output is replaced only by a build that passed, and the result carries its own build record
 * (table `acjs_world_build`) that `--check` and tests/verify-phase09.ts read. docs/world-db.md.
 */
import { readFileSync, readdirSync, existsSync, unlinkSync, renameSync, mkdirSync } from 'fs';
import { resolve, join, dirname, relative } from 'path';
import { execFileSync } from 'child_process';
import { pathToFileURL } from 'url';
import Database from 'better-sqlite3';

const ROOT = resolve(import.meta.dirname, '..');
export const BASE_DIR = resolve(ROOT, 'world-db-raw/ACE-World-16PY/Database');
export const PATCHES_DIR = resolve(ROOT, 'world-db-raw/ACE-World-16PY-Patches/Database/Patches');
export const DEFAULT_OUTPUT = resolve(ROOT, 'dat/world.sqlite');

/** The order compile.bat concatenates the base's 3-Core directories in. */
export const BASE_ORDER = [
  '9 WeenieDefaults', '6 LandBlockExtendedData', '1 RegionDescExtendedData', '2 SpellTableExtendedData',
  '3 TreasureTable', '4 CraftTable', '5 HousingPortals', '8 QuestDefDB', 'B GameEventDefDB',
];
/**
 * The order compile-patches.bat concatenates the Patches directories in. It names these and no others:
 * `C EmoteScript` holds no SQL and `zz-Cleanup` is not part of a release.
 */
export const PATCHES_ORDER = [...BASE_ORDER, 'Z Misc'];

/** What a complete build has at least (2026-12-20, base 8bcf8f5f + Patches f6796aea: 43,911; the base alone 29,570). */
export const COMPLETE_MIN_WEENIES = 43000;
/** A weenie only the Patches tree has: Pathwarden Plate Hauberk (9 WeenieDefaults/Clothing/Armor). */
export const PATCH_SENTINEL_WCID = 33597;

// SQLite reserved words that need quoting when used as identifiers
const RESERVED = new Set([
  'index', 'order', 'key', 'type', 'value', 'group', 'default',
  'check', 'primary', 'foreign', 'references', 'constraint', 'unique',
  'table', 'create', 'drop', 'alter', 'insert', 'update', 'delete',
  'select', 'from', 'where', 'and', 'or', 'not', 'null', 'in',
  'level', 'range', 'state', 'action',
]);

function quoteIdentifier(name: string): string {
  name = name.replace(/`/g, '');
  if (RESERVED.has(name.toLowerCase())) {
    return `"${name}"`;
  }
  return name;
}

/**
 * `` `a`,`b`(100) `` → `a, b`: a key's column list without MySQL prefix lengths. `noCase` names the text
 * columns, which a unique key compares without case; an integer column must keep the default collation or
 * the key is no use to a foreign key's lookup (every cascade becomes a table scan).
 */
function keyColumns(list: string, noCase?: Set<string>): string {
  return list.split(',').map(c => {
    const name = c.replace(/\(\d+\)/, '').replace(/`/g, '').trim();
    return quoteIdentifier(name) + (noCase?.has(name) ? ' COLLATE NOCASE' : '');
  }).join(', ');
}

// ─── MySQL→SQLite schema conversion ──────────────────────────────────────

/**
 * CREATE TABLE statements (and the CREATE INDEX statements for their plain keys) for SQLite.
 * Unique keys and the ON DELETE CASCADE foreign keys are kept: a patch file's REPLACE needs the first,
 * and its `DELETE FROM weenie` relies on the second to take the old properties with it. MySQL's unique
 * keys here compare text without case (utf8_general_ci), so ours do too.
 */
export function convertSchemaFile(schemaSQL: string): string[] {
  const out: string[] = [];
  const lines = schemaSQL.split('\n');
  let inCreate = false;
  let tableName = '';
  let columns: string[] = [];
  let constraints: string[] = [];
  let indexes: string[] = [];
  let textColumns = new Set<string>();

  for (const rawLine of lines) {
    const line = rawLine.trim();

    const createMatch = line.match(/^CREATE TABLE\s+`?(\w+)`?\s*\(/);
    if (createMatch) {
      inCreate = true;
      tableName = createMatch[1];
      columns = [];
      constraints = [];
      indexes = [];
      textColumns = new Set();
      continue;
    }

    if (!inCreate) continue;

    if (line.startsWith(')')) {
      out.push(`CREATE TABLE IF NOT EXISTS ${quoteIdentifier(tableName)} (\n${[...columns, ...constraints].join(',\n')}\n)`);
      out.push(...indexes);
      inCreate = false;
      continue;
    }

    const pkMatch = line.match(/^PRIMARY KEY\s*\(([^)]+)\)/);
    if (pkMatch) {
      constraints.push(`  PRIMARY KEY (${keyColumns(pkMatch[1])})`);
      continue;
    }

    const uniqueMatch = line.match(/^UNIQUE KEY\s+`\w+`\s*\((.+)\),?$/);
    if (uniqueMatch) {
      constraints.push(`  UNIQUE (${keyColumns(uniqueMatch[1], textColumns)})`);
      continue;
    }

    const keyMatch = line.match(/^KEY\s+`(\w+)`\s*\((.+)\),?$/);
    if (keyMatch) {
      indexes.push(`CREATE INDEX IF NOT EXISTS ${tableName}_${keyMatch[1]} ON ${quoteIdentifier(tableName)} (${keyColumns(keyMatch[2])})`);
      continue;
    }

    const fkMatch = line.match(/^CONSTRAINT\s+`\w+`\s+FOREIGN KEY\s*\(([^)]+)\)\s+REFERENCES\s+`(\w+)`\s*\(([^)]+)\)(.*?),?$/);
    if (fkMatch) {
      const cascade = /ON DELETE CASCADE/i.test(fkMatch[4]) ? ' ON DELETE CASCADE' : '';
      constraints.push(`  FOREIGN KEY (${keyColumns(fkMatch[1])}) REFERENCES ${quoteIdentifier(fkMatch[2])} (${keyColumns(fkMatch[3])})${cascade}`);
      continue;
    }

    const colMatch = line.match(/^`(\w+)`\s+(.*)/);
    if (colMatch) {
      const colName = colMatch[1];
      let colDef = colMatch[2];

      colDef = colDef.replace(/,\s*$/, '');

      // Remove COMMENT (handle escaped apostrophes)
      colDef = colDef.replace(/\s*COMMENT\s+'(?:[^'\\]|\\.)*'$/i, '');
      colDef = colDef.replace(/\s*COMMENT\s+'[^']*(?:''[^']*)*'$/i, '');

      colDef = colDef.replace(/\s*ON UPDATE CURRENT_TIMESTAMP/gi, '');
      colDef = colDef.replace(/\s*AUTO_INCREMENT/gi, '');
      colDef = colDef.replace(/\s*unsigned/gi, '');

      colDef = colDef.replace(/\bint\(\d+\)/gi, 'INTEGER');
      colDef = colDef.replace(/\btinyint\(\d+\)/gi, 'INTEGER');
      colDef = colDef.replace(/\bsmallint\(\d+\)/gi, 'INTEGER');
      colDef = colDef.replace(/\bmediumint\(\d+\)/gi, 'INTEGER');
      colDef = colDef.replace(/\bbigint\(\d+\)/gi, 'INTEGER');
      colDef = colDef.replace(/\bbit\(1\)/gi, 'INTEGER');
      colDef = colDef.replace(/\bfloat\b/gi, 'REAL');
      colDef = colDef.replace(/\bdouble\b/gi, 'REAL');
      colDef = colDef.replace(/\bvarchar\(\d+\)/gi, 'TEXT');
      colDef = colDef.replace(/\btext\b/gi, 'TEXT');
      colDef = colDef.replace(/\bdatetime\b/gi, 'TEXT');
      colDef = colDef.replace(/\blongtext\b/gi, 'TEXT');
      colDef = colDef.replace(/\bblob\b/gi, 'BLOB');

      if (/^TEXT\b/.test(colDef.trim())) textColumns.add(colName);
      columns.push(`  ${quoteIdentifier(colName)} ${colDef.trim()}`);
    }
  }

  return out;
}

// ─── MySQL→SQLite statement conversion ───────────────────────────────────

/** A MySQL user variable (`@parent_id`) in a translated statement: \u0001name\u0001, filled in when it runs. */
const VAR_MARK = '\u0001';

const MYSQL_ESCAPES: Record<string, string> = {
  '0': '\0', b: '\b', n: '\n', r: '\r', t: '\t', Z: '\x1a', '%': '\\%', _: '\\_',
};

function sqliteString(body: string, quote: string): string {
  const text = body
    .replace(/\\([\s\S])/g, (_m, c: string) => MYSQL_ESCAPES[c] ?? c)
    .split(quote + quote).join(quote);
  return `'${text.replace(/'/g, "''")}'`;
}

// One token at a time, so nothing inside a string or a comment is ever rewritten or taken for a `;`.
const TOKEN = new RegExp([
  "'(?:[^'\\\\]|\\\\[\\s\\S]|'')*'",        // 'string'
  '"(?:[^"\\\\]|\\\\[\\s\\S]|"")*"',        // "string" (MySQL without ANSI_QUOTES)
  '`[^`]*`',                                 // `identifier`
  '/\\*[\\s\\S]*?\\*/',                      // /* comment */ and /*!40101 directive */
  '--(?=[ \\t\\r\\n]|$)[^\\n]*',             // -- comment
  '#[^\\n]*',                                // # comment
  ';',
  '@@?\\w+',                                 // @user_variable (@@system only appears inside directives)
  '\\b0x[0-9A-Fa-f]+\\b',                    // hex literal
  '\\b(?:true|false)\\b',
].join('|'), 'gi');

/**
 * A MySQL script as SQLite statements, in order. Strings keep their exact text (MySQL escapes decoded),
 * comments go, hex literals become decimal, True/False become 1/0, identifiers are double-quoted.
 */
export function translateStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  let last = 0;
  const flush = () => {
    const s = current.replace(/\s+$/, '').replace(/^\s+/, '');
    if (s) statements.push(s);
    current = '';
  };
  TOKEN.lastIndex = 0;
  for (let m = TOKEN.exec(sql); m; m = TOKEN.exec(sql)) {
    current += sql.slice(last, m.index);
    last = m.index + m[0].length;
    const t = m[0];
    const c = t[0];
    if (c === "'" || c === '"') current += sqliteString(t.slice(1, -1), c);
    else if (c === '`') current += `"${t.slice(1, -1)}"`;
    else if (c === '/' || c === '-' || c === '#') current += ' ';
    else if (c === ';') flush();
    else if (c === '@') current += t[1] === '@' ? t : `${VAR_MARK}${t.slice(1)}${VAR_MARK}`;
    else if (c === '0') current += BigInt(t).toString();
    else current += t.toLowerCase() === 'true' ? '1' : '0';
  }
  current += sql.slice(last);
  flush();
  return statements;
}

// ─── Running a data file ─────────────────────────────────────────────────

export interface LoadStats {
  files: number;
  statements: number;
  inserts: number;
  errors: { file: string; message: string; sql: string }[];
}

export function newStats(): LoadStats {
  return { files: 0, statements: 0, inserts: 0, errors: [] };
}

const VAR_USE = new RegExp(`${VAR_MARK}(\\w+)${VAR_MARK}`, 'g');
const SET_LAST_ID = new RegExp(`^SET\\s+${VAR_MARK}(\\w+)${VAR_MARK}\\s*=\\s*LAST_INSERT_ID\\s*\\(\\s*\\)$`, 'i');
// Session and schema statements a data file may carry. Its CREATE TABLEs are read from the raw text first.
const IGNORED = /^(SET|USE|LOCK|UNLOCK|CREATE\s+DATABASE|CREATE\s+TABLE|ALTER\s+TABLE)\b/i;
const DATA = /^(INSERT|REPLACE|DELETE|UPDATE)\b/i;
const DROP_TABLE = /^DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?"?(\w+)"?$/i;

/**
 * Run one data file's statements. `SET @v = LAST_INSERT_ID()` is kept as a variable and filled into the
 * statements that use it (every emote's actions). A file that drops and recreates a table (Z Misc's
 * LootGen dumps) empties ours instead, or creates it when WorldBase.sql has none. A statement that fails, or one of a kind this does not know, is
 * recorded in `stats.errors`: the caller fails the build on any.
 */
export function applySqlFile(db: Database.Database, sql: string, stats: LoadStats, file = ''): void {
  const vars = new Map<string, string>();
  stats.files++;
  // A dump that brings its own table (Z Misc/LootGenGem.sql: treasure_gem_count, newer than WorldBase.sql).
  if (/^CREATE TABLE/m.test(sql)) for (const ddl of convertSchemaFile(sql)) db.exec(ddl);
  for (const stmt of translateStatements(sql)) {
    const fail = (message: string) => { stats.errors.push({ file, message, sql: stmt.slice(0, 300) }); };
    const setId = SET_LAST_ID.exec(stmt);
    if (setId) {
      vars.set(setId[1].toLowerCase(), String(db.prepare('SELECT last_insert_rowid() AS id').pluck().get()));
      continue;
    }
    if (IGNORED.test(stmt)) continue;
    let run = stmt;
    const drop = DROP_TABLE.exec(stmt);
    if (drop) run = `DELETE FROM "${drop[1]}"`;
    else if (!DATA.test(stmt)) { fail('statement kind not handled'); continue; }
    let missing = '';
    run = run.replace(VAR_USE, (_m, name: string) => {
      const v = vars.get(name.toLowerCase());
      if (v === undefined) missing = name;
      return v ?? 'NULL';
    });
    if (missing) { fail(`@${missing} used before it was set`); continue; }
    try {
      db.exec(run);
      stats.statements++;
      if (/^(INSERT|REPLACE)\b/i.test(stmt)) stats.inserts++;
    } catch (e: any) {
      fail(String(e?.message ?? e));
    }
  }
}

// ─── Source files, in ACE's order ────────────────────────────────────────

// Windows lists a directory by upper-cased name; `copy *.sql` and `FOR /R` follow that.
const byWindowsName = (a: string, b: string) => {
  const x = a.toUpperCase(), y = b.toUpperCase();
  return x < y ? -1 : x > y ? 1 : a < b ? -1 : a > b ? 1 : 0;
};

/** A directory's *.sql files the way the .bat files concatenate them: its own files, then each subdirectory's. */
export function orderedSqlFiles(dir: string): string[] {
  const files: string[] = [];
  const walk = (d: string) => {
    const entries = readdirSync(d, { withFileTypes: true }).sort((a, b) => byWindowsName(a.name, b.name));
    for (const e of entries) if (!e.isDirectory() && e.name.toLowerCase().endsWith('.sql')) files.push(join(d, e.name));
    for (const e of entries) if (e.isDirectory()) walk(join(d, e.name));
  };
  walk(dir);
  return files;
}

// ─── Build ───────────────────────────────────────────────────────────────

export interface BuildOptions {
  out: string;
  baseDir?: string;
  /** null = base only. */
  patchesDir?: string | null;
  log?: (line: string) => void;
}

export interface BuildResult {
  ok: boolean;
  weenies: number;
  maxClassId: number;
  base: LoadStats;
  patches: LoadStats | null;
}

function gitHead(dir: string): string {
  try {
    return execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return 'unknown';
  }
}

function loadTree(db: Database.Database, root: string, order: string[], stats: LoadStats, log: (l: string) => void): void {
  for (const name of order) {
    const dir = join(root, name);
    if (!existsSync(dir)) { log(`  ${name}: not present`); continue; }
    const files = orderedSqlFiles(dir);
    const before = stats.inserts;
    for (let i = 0; i < files.length; i += 500) {
      const batch = files.slice(i, i + 500);
      db.transaction(() => {
        for (const file of batch) applySqlFile(db, readFileSync(file, 'utf-8'), stats, relative(root, file));
      })();
    }
    log(`  ${name}: ${files.length} files, ${stats.inserts - before} inserts`);
  }
}

/**
 * Build the world DB at `out`. It is written beside `out` and moved over it only when every statement ran,
 * so a failed build leaves the DB that was there.
 */
export function buildWorldDb(opts: BuildOptions): BuildResult {
  const log = opts.log ?? (() => {});
  const baseDir = opts.baseDir ?? BASE_DIR;
  const patchesDir = opts.patchesDir === undefined ? PATCHES_DIR : opts.patchesDir;
  const building = `${opts.out}.building`;
  mkdirSync(dirname(opts.out), { recursive: true });
  for (const f of [building, `${building}-journal`]) if (existsSync(f)) unlinkSync(f);

  const db = new Database(building);
  db.pragma('journal_mode = MEMORY');
  db.pragma('synchronous = OFF');
  db.pragma('foreign_keys = OFF');

  log('Schema (1-Base/WorldBase.sql + 2-BaseUpdates)...');
  const schemaFiles = [join(baseDir, '1-Base/WorldBase.sql'), ...orderedSqlFiles(join(baseDir, '2-BaseUpdates'))];
  for (const file of schemaFiles) for (const ddl of convertSchemaFile(readFileSync(file, 'utf-8'))) db.exec(ddl);

  // compile.bat wraps the base in FOREIGN_KEY_CHECKS=0; the patches run with the keys on, which is what
  // makes a patch's `DELETE FROM weenie` take the base weenie's properties with it.
  log('Base (ACE-World-16PY 3-Core)...');
  const base = newStats();
  loadTree(db, join(baseDir, '3-Core'), BASE_ORDER, base, log);

  let patches: LoadStats | null = null;
  if (patchesDir) {
    log('Patches (ACE-World-16PY-Patches)...');
    db.pragma('foreign_keys = ON');
    patches = newStats();
    loadTree(db, patchesDir, PATCHES_ORDER, patches, log);
    db.pragma('foreign_keys = OFF');
  }

  log('Indices...');
  for (const idx of [
    'CREATE INDEX IF NOT EXISTS idx_weenie_type ON weenie("type")',
    'CREATE INDEX IF NOT EXISTS idx_weenie_class_name ON weenie(class_Name)',
    'CREATE INDEX IF NOT EXISTS idx_wps_type_value ON weenie_properties_string("type", "value")',
    'CREATE INDEX IF NOT EXISTS idx_li_weenie ON landblock_instance(weenie_Class_Id)',
  ]) db.exec(idx);

  const count = (sql: string) => Number(db.prepare(sql).pluck().get() ?? 0);
  const weenies = count('SELECT COUNT(*) FROM weenie');
  const maxClassId = count('SELECT MAX(class_Id) FROM weenie');
  const errors = [...base.errors, ...(patches?.errors ?? [])];

  db.exec('CREATE TABLE acjs_world_build ("key" TEXT PRIMARY KEY, "value" TEXT NOT NULL)');
  const put = db.prepare('INSERT INTO acjs_world_build ("key", "value") VALUES (?, ?)');
  const record: Record<string, string | number> = {
    built_at: new Date().toISOString(),
    base_commit: gitHead(resolve(baseDir, '..')),
    base_files: base.files,
    patches_applied: patches ? 1 : 0,
    patches_commit: patchesDir ? gitHead(resolve(patchesDir, '../..')) : '',
    patches_files: patches?.files ?? 0,
    errors: errors.length,
    weenies,
    max_class_id: maxClassId,
  };
  for (const [k, v] of Object.entries(record)) put.run(k, String(v));
  db.pragma('journal_mode = DELETE');
  db.close();

  if (errors.length) {
    log(`\n${errors.length} statement(s) failed; ${opts.out} was not replaced (the failed build is ${building}):`);
    for (const e of errors.slice(0, 25)) log(`  ${e.file}: ${e.message}\n    ${e.sql.replace(/\s+/g, ' ').slice(0, 200)}`);
    return { ok: false, weenies, maxClassId, base, patches };
  }
  renameSync(building, opts.out);
  // Sidecars of the DB that was there (it used WAL); the new one is a plain rollback-journal file.
  for (const ext of ['-wal', '-shm']) if (existsSync(opts.out + ext)) unlinkSync(opts.out + ext);
  return { ok: true, weenies, maxClassId, base, patches };
}

// ─── Check ───────────────────────────────────────────────────────────────

/** Why this world DB is not a complete build; empty when it is. */
export function worldDbProblems(path: string): string[] {
  if (!existsSync(path)) return [`${path} does not exist`];
  const db = new Database(path, { readonly: true });
  try {
    const has = (table: string) => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table) !== undefined;
    if (!has('weenie')) return ['no weenie table'];
    const problems: string[] = [];
    if (!has('acjs_world_build')) {
      problems.push('no build record (table acjs_world_build): built by the old base-only converter');
    } else {
      const rec = new Map((db.prepare('SELECT "key", "value" FROM acjs_world_build').all() as { key: string; value: string }[]).map(r => [r.key, r.value]));
      if (rec.get('patches_applied') !== '1') problems.push('built without ACE-World-16PY-Patches');
      if (rec.get('errors') !== '0') problems.push(`built with ${rec.get('errors')} failed statement(s)`);
    }
    const weenies = Number(db.prepare('SELECT COUNT(*) FROM weenie').pluck().get());
    if (weenies < COMPLETE_MIN_WEENIES) problems.push(`${weenies} weenies, a complete world has at least ${COMPLETE_MIN_WEENIES}`);
    if (!db.prepare('SELECT 1 FROM weenie WHERE class_Id = ?').get(PATCH_SENTINEL_WCID)) problems.push(`weenie ${PATCH_SENTINEL_WCID} (Pathwarden Plate Hauberk, Patches only) is missing`);
    if (has('weenie_properties_emote_action') && !db.prepare('SELECT 1 FROM weenie_properties_emote_action LIMIT 1').get()) problems.push('no emote actions');
    return problems;
  } finally {
    db.close();
  }
}

// ─── CLI ─────────────────────────────────────────────────────────────────

function main(argv: string[]): number {
  const arg = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  if (argv.includes('--check')) {
    const next = arg('--check');
    const path = resolve(next && !next.startsWith('--') ? next : DEFAULT_OUTPUT);
    const problems = worldDbProblems(path);
    if (problems.length) {
      console.error(`${path}: NOT a complete world DB`);
      for (const p of problems) console.error(`  - ${p}`);
      console.error('Rebuild: npx tsx tools/world-db-convert.ts (docs/world-db.md)');
      return 1;
    }
    console.log(`${path}: complete (base + Patches)`);
    return 0;
  }

  const out = resolve(arg('--out') ?? DEFAULT_OUTPUT);
  const baseOnly = argv.includes('--base-only');
  if (!existsSync(join(BASE_DIR, '1-Base/WorldBase.sql'))) {
    console.error(`Missing ${BASE_DIR} (git clone https://github.com/ACEmulator/ACE-World-16PY world-db-raw/ACE-World-16PY)`);
    return 1;
  }
  if (!baseOnly && !existsSync(join(PATCHES_DIR, '9 WeenieDefaults'))) {
    console.error(`Missing ${PATCHES_DIR}: the world past February 2005 lives there, and a build without it is half a world.`);
    console.error('  git clone https://github.com/ACEmulator/ACE-World-16PY-Patches world-db-raw/ACE-World-16PY-Patches');
    console.error('  (--base-only builds the 2005 base alone; nothing in this repo wants that as dat/world.sqlite)');
    return 1;
  }
  if (baseOnly) console.warn('WARNING: --base-only: ACE-World-16PY alone, NOT the end-of-retail world. `--check` will refuse this DB.');

  console.log('ACE World Database → SQLite');
  const result = buildWorldDb({ out, patchesDir: baseOnly ? null : PATCHES_DIR, log: l => console.log(l) });
  console.log(`\nweenies: ${result.weenies}   max class_Id: ${result.maxClassId}`);
  console.log(`base: ${result.base.files} files, ${result.base.statements} statements` +
    (result.patches ? `   patches: ${result.patches.files} files, ${result.patches.statements} statements` : ''));
  if (!result.ok) return 1;
  if (!baseOnly) {
    const problems = worldDbProblems(out);
    if (problems.length) {
      console.error(`Built ${out}, but it is not complete:`);
      for (const p of problems) console.error(`  - ${p}`);
      return 1;
    }
  }
  console.log(`Output: ${out}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exit(main(process.argv.slice(2)));
}
