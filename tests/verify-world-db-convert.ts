/**
 * tools/world-db-convert.ts: the ACE world DB (dat/world.sqlite) is the base world with the Patches tree
 * applied over it, and a build that is anything less says so.
 *
 * Until 2026-12-20 the converter read ACE-World-16PY alone and swallowed every SQL error: 29,570 weenies
 * instead of the world's 43,911, no emote actions (their `SET @parent_id = LAST_INSERT_ID()` was skipped),
 * and "True" / "0x…" rewritten inside quoted text. These run the shipped converter on a small world laid
 * out like the two ACE repos.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join, dirname } from 'path';
import Database from 'better-sqlite3';
import {
  translateStatements, convertSchemaFile, orderedSqlFiles, buildWorldDb, worldDbProblems,
} from '../tools/world-db-convert';

const SCHEMA = `
CREATE TABLE \`weenie\` (
  \`class_Id\` int(10) unsigned NOT NULL COMMENT 'Unique Id',
  \`class_Name\` varchar(100) NOT NULL,
  \`type\` int(5) NOT NULL DEFAULT '0',
  PRIMARY KEY (\`class_Id\`),
  UNIQUE KEY \`className_UNIQUE\` (\`class_Name\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8;
CREATE TABLE \`landblock_instance\` (
  \`guid\` int(10) unsigned NOT NULL AUTO_INCREMENT,
  \`landblock\` int(5) GENERATED ALWAYS AS ((\`obj_Cell_Id\` >> 16)) VIRTUAL,
  \`weenie_Class_Id\` int(10) unsigned NOT NULL,
  \`obj_Cell_Id\` int(10) unsigned NOT NULL,
  PRIMARY KEY (\`guid\`),
  KEY \`instance_landblock_idx\` (\`landblock\`)
) ENGINE=InnoDB;
CREATE TABLE \`weenie_properties_int\` (
  \`id\` int(10) unsigned NOT NULL AUTO_INCREMENT,
  \`object_Id\` int(10) unsigned NOT NULL DEFAULT '0',
  \`type\` smallint(5) unsigned NOT NULL DEFAULT '0',
  \`value\` int(10) NOT NULL DEFAULT '0',
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`wcid_int_type_uidx\` (\`object_Id\`,\`type\`),
  CONSTRAINT \`wcid_int\` FOREIGN KEY (\`object_Id\`) REFERENCES \`weenie\` (\`class_id\`) ON DELETE CASCADE
) ENGINE=InnoDB;
CREATE TABLE \`weenie_properties_string\` (
  \`id\` int(10) unsigned NOT NULL AUTO_INCREMENT,
  \`object_Id\` int(10) unsigned NOT NULL DEFAULT '0',
  \`type\` smallint(5) unsigned NOT NULL DEFAULT '0',
  \`value\` text NOT NULL,
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`wcid_string_type_uidx\` (\`object_Id\`,\`type\`),
  CONSTRAINT \`wcid_string\` FOREIGN KEY (\`object_Id\`) REFERENCES \`weenie\` (\`class_id\`) ON DELETE CASCADE
) ENGINE=InnoDB;
CREATE TABLE \`weenie_properties_emote\` (
  \`id\` int(10) unsigned NOT NULL AUTO_INCREMENT,
  \`object_Id\` int(10) unsigned NOT NULL,
  \`category\` int(10) unsigned NOT NULL,
  PRIMARY KEY (\`id\`),
  KEY \`wcid_emote\` (\`object_Id\`),
  CONSTRAINT \`wcid_emote\` FOREIGN KEY (\`object_Id\`) REFERENCES \`weenie\` (\`class_id\`) ON DELETE CASCADE
) ENGINE=InnoDB;
CREATE TABLE \`weenie_properties_emote_action\` (
  \`id\` int(10) unsigned NOT NULL AUTO_INCREMENT,
  \`emote_Id\` int(10) unsigned NOT NULL,
  \`order\` int(10) unsigned NOT NULL,
  \`message\` text,
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`emoteid_order_uidx\` (\`emote_Id\`,\`order\`),
  CONSTRAINT \`emoteid_emoteaction\` FOREIGN KEY (\`emote_Id\`) REFERENCES \`weenie_properties_emote\` (\`id\`) ON DELETE CASCADE
) ENGINE=InnoDB;
`;

const weenieFile = (id: number, cls: string, name: string, level: number, say?: string) => `DELETE FROM \`weenie\` WHERE \`class_Id\` = ${id};

INSERT INTO \`weenie\` (\`class_Id\`, \`class_Name\`, \`type\`)
VALUES (${id}, '${cls}', 10) /* Creature */;

INSERT INTO \`weenie_properties_int\` (\`object_Id\`, \`type\`, \`value\`)
VALUES (${id},   1,         16) /* ItemType - Creature */
     , (${id},  25,        ${level}) /* Level */
     , (${id},  93,     0x408) /* PhysicsState */;

INSERT INTO \`weenie_properties_string\` (\`object_Id\`, \`type\`, \`value\`)
VALUES (${id},   1, '${name}') /* Name */;
${say === undefined ? '' : `
INSERT INTO \`weenie_properties_emote\` (\`object_Id\`, \`category\`)
VALUES (${id}, 7 /* Use */);

SET @parent_id = LAST_INSERT_ID();

INSERT INTO \`weenie_properties_emote_action\` (\`emote_Id\`, \`order\`, \`message\`)
VALUES (@parent_id, 0, '${say}')
     , (@parent_id, 1, 'second');
`}`;

function put(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

describe('world DB converter: MySQL script → SQLite statements', () => {
  it('leaves quoted text alone: True, hex, a semicolon, a comment marker and @ are only rewritten outside strings', () => {
    const out = translateStatements(
      "INSERT INTO `t` (`a`, `order`) VALUES (True, 0x1F) /* note; */;\n" +
      "INSERT INTO `t` (`a`) VALUES ('It is True; 0x10 -- not a comment /* nor this */ @home');\n");
    expect(out).toEqual([
      'INSERT INTO "t" ("a", "order") VALUES (1, 31)',
      "INSERT INTO \"t\" (\"a\") VALUES ('It is True; 0x10 -- not a comment /* nor this */ @home')",
    ]);
  });

  it('decodes MySQL string escapes into the text itself', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE t (a TEXT)');
    for (const s of translateStatements("INSERT INTO t VALUES ('line one\\nline two'), ('Asheron\\'s'), ('it''s'), ('back\\\\slash');")) db.exec(s);
    expect(db.prepare('SELECT a FROM t').pluck().all()).toEqual(['line one\nline two', "Asheron's", "it's", 'back\\slash']);
    db.close();
  });

  it('drops comments, directives and blank statements; a hex literal past 32 bits stays exact', () => {
    expect(translateStatements('-- header\n/*!40101 SET NAMES utf8 */;\n# old style\n;;\nDELETE FROM `a` WHERE `id` = 0xFFFFFFFFFF;'))
      .toEqual(['DELETE FROM "a" WHERE "id" = 1099511627775']);
  });

  it('keeps unique keys (case-insensitive, as MySQL) and cascading foreign keys in the schema', () => {
    const db = new Database(':memory:');
    for (const ddl of convertSchemaFile(SCHEMA)) db.exec(ddl);
    db.pragma('foreign_keys = ON');
    db.exec("INSERT INTO weenie VALUES (1, 'human', 10)");
    db.exec('INSERT INTO weenie_properties_int (object_Id, "type", "value") VALUES (1, 25, 5)');
    expect(() => db.exec("INSERT INTO weenie VALUES (2, 'HUMAN', 10)")).toThrow(/UNIQUE/);
    expect(() => db.exec('INSERT INTO weenie_properties_int (object_Id, "type", "value") VALUES (1, 25, 6)')).toThrow(/UNIQUE/);
    db.exec('DELETE FROM weenie WHERE class_Id = 1');
    expect(db.prepare('SELECT COUNT(*) FROM weenie_properties_int').pluck().get()).toBe(0);
    db.close();
  });
});

describe('world DB converter: base + Patches, in ACE\'s order', () => {
  let root = '';
  let baseDir = '';
  let patchesDir = '';

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'acjs-worlddb-'));
    baseDir = join(root, 'ACE-World-16PY/Database');
    patchesDir = join(root, 'ACE-World-16PY-Patches/Database/Patches');
    put(join(baseDir, '1-Base/WorldBase.sql'), SCHEMA);
    mkdirSync(join(baseDir, '2-BaseUpdates'), { recursive: true });
    put(join(baseDir, '3-Core/9 WeenieDefaults/SQL/Creature/Drudge/00007 Drudge Skulker.sql'), weenieFile(7, 'drudgeskulker', 'Drudge Skulker', 8, 'Base says True'));
    put(join(baseDir, '3-Core/9 WeenieDefaults/SQL/Creature/Human/00001 Human.sql'), weenieFile(1, 'human', 'Human', 1));
    // Patches: one weenie the base has (replaced whole), one it does not.
    put(join(patchesDir, '9 WeenieDefaults/Creature/Drudge/00007 Drudge Skulker.sql'), weenieFile(7, 'drudgeskulker', 'Drudge Skulker', 15, 'Patched'));
    put(join(patchesDir, '9 WeenieDefaults/Clothing/Armor/33597 Pathwarden Plate Hauberk.sql'), weenieFile(33597, 'ace33597-pathwardenplatehauberk', 'Pathwarden Plate Hauberk', 0));
    put(join(patchesDir, 'zz-Cleanup/Properties To Be Removed.sql'), 'DELETE FROM weenie;');
  });
  afterAll(() => { if (root) rmSync(root, { recursive: true, force: true }); });

  it('lists a directory as the .bat files concatenate it: its own files first, then subdirectories, by upper-cased name', () => {
    const dir = join(root, 'order');
    for (const f of ['b.sql', 'A.sql', 'a/z.sql', 'B/y.sql', 'c.txt']) put(join(dir, f), '');
    expect(orderedSqlFiles(dir).map(f => f.slice(dir.length + 1))).toEqual(['A.sql', 'b.sql', 'a/z.sql', 'B/y.sql']);
  });

  it('a patch file replaces the base weenie and everything under it; patch-only weenies are added; zz-Cleanup is not run', () => {
    const out = join(root, 'world.sqlite');
    const result = buildWorldDb({ out, baseDir, patchesDir });
    expect(result.ok).toBe(true);
    expect(result.patches?.files).toBe(2);
    expect(existsSync(`${out}.building`)).toBe(false);
    const db = new Database(out, { readonly: true });
    expect(db.prepare('SELECT class_Id FROM weenie ORDER BY class_Id').pluck().all()).toEqual([1, 7, 33597]);
    // Level (PropertyInt 25) is the patch's, once: the base row went with the base weenie.
    expect(db.prepare('SELECT "value" FROM weenie_properties_int WHERE object_Id = 7 AND "type" = 25').pluck().all()).toEqual([15]);
    expect(db.prepare('SELECT "value" FROM weenie_properties_int WHERE object_Id = 7 AND "type" = 93').pluck().get()).toBe(0x408);
    // The emote's actions hang off the emote row LAST_INSERT_ID() named, and the base emote's are gone.
    expect(db.prepare(`SELECT a.message FROM weenie_properties_emote e JOIN weenie_properties_emote_action a ON a.emote_Id = e.id
                       WHERE e.object_Id = 7 ORDER BY a."order"`).pluck().all()).toEqual(['Patched', 'second']);
    expect(db.prepare('SELECT COUNT(*) FROM weenie_properties_emote_action').pluck().get()).toBe(2);
    expect(db.prepare("SELECT object_Id FROM weenie_properties_string WHERE \"type\" = 1 AND \"value\" = 'Pathwarden Plate Hauberk'").pluck().get()).toBe(33597);
    const rec = Object.fromEntries((db.prepare('SELECT "key", "value" FROM acjs_world_build').all() as { key: string; value: string }[]).map(r => [r.key, r.value]));
    expect(rec).toMatchObject({ patches_applied: '1', errors: '0', weenies: '3', max_class_id: '33597', base_files: '2', patches_files: '2' });
    db.close();
  });

  it('the base alone keeps the base text and is reported as incomplete', () => {
    const out = join(root, 'base-only.sqlite');
    expect(buildWorldDb({ out, baseDir, patchesDir: null }).ok).toBe(true);
    const db = new Database(out, { readonly: true });
    expect(db.prepare('SELECT message FROM weenie_properties_emote_action ORDER BY id').pluck().all()).toEqual(['Base says True', 'second']);
    db.close();
    const problems = worldDbProblems(out).join('\n');
    expect(problems).toMatch(/built without ACE-World-16PY-Patches/);
    expect(problems).toMatch(/33597/);
  });

  it('a statement that fails fails the build and leaves the DB that was there', () => {
    const out = join(root, 'kept.sqlite');
    expect(buildWorldDb({ out, baseDir, patchesDir }).ok).toBe(true);
    const bad = join(patchesDir, '9 WeenieDefaults/Creature/Broken/40000 Broken.sql');
    put(bad, "INSERT INTO `weenie` (`class_Id`, `class_Name`, `no_such_column`) VALUES (40000, 'broken', 1);\nTRUNCATE TABLE `weenie`;");
    try {
      const lines: string[] = [];
      const result = buildWorldDb({ out, baseDir, patchesDir, log: l => lines.push(l) });
      expect(result.ok).toBe(false);
      expect(result.patches?.errors.map(e => e.message)).toEqual([expect.stringMatching(/no_such_column/), 'statement kind not handled']);
      expect(lines.join('\n')).toMatch(/2 statement\(s\) failed/);
      const db = new Database(out, { readonly: true });
      expect(db.prepare('SELECT COUNT(*) FROM weenie').pluck().get()).toBe(3);
      db.close();
    } finally {
      rmSync(bad);
    }
  });

  it('a DB with no build record (the old base-only converter\'s) is not complete', () => {
    const out = join(root, 'old.sqlite');
    const db = new Database(out);
    db.exec('CREATE TABLE weenie (class_Id INTEGER PRIMARY KEY, class_Name TEXT)');
    db.close();
    expect(worldDbProblems(out).join('\n')).toMatch(/no build record/);
    expect(worldDbProblems(join(root, 'absent.sqlite'))).toEqual([expect.stringMatching(/does not exist/)]);
  });
});
