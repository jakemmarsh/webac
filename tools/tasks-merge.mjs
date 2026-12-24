// 3-way merge of tasks.json by task id: node tools/tasks-merge.mjs <base-ref> <ours-ref> <theirs-ref>
import { execFileSync } from 'node:child_process'; import fs from 'node:fs';
const show = (r) => execFileSync('git', ['show', `${r}:tasks.json`], { maxBuffer: 1 << 28 }).toString();
const [b, o, t] = process.argv.slice(2).map(show);
const B = JSON.parse(b), O = JSON.parse(o), T = JSON.parse(t);
const idx = (d) => new Map(d.tasks.map((x) => [x.id, x]));
const bi = idx(B), ti = idx(T); const eq = (x, y) => JSON.stringify(x) === JSON.stringify(y);
const out = []; const seen = new Set(); let conflicts = 0;
for (const x of O.tasks) { seen.add(x.id); const tb = bi.get(x.id), tt = ti.get(x.id);
  if (!tt) { if (tb && eq(tb, x)) continue; out.push(x); continue; }           // theirs deleted (keep if ours changed)
  if (eq(x, tt) || (tb && eq(tb, tt))) out.push(x); else if (tb && eq(tb, x)) out.push(tt); else { conflicts++; console.log('CONFLICT', x.id); out.push(x); } }
for (const x of T.tasks) if (!seen.has(x.id) && !bi.has(x.id)) out.push(x);
O.tasks = out; const indent = (o.match(/\n( +)"/) || [, '  '])[1].length;
fs.writeFileSync('tasks.json', JSON.stringify(O, null, indent) + (o.endsWith('\n') ? '\n' : ''));
console.log('merged', out.length, 'tasks; conflicts', conflicts);
