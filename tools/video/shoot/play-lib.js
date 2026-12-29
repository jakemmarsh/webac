// Shared by the gameplay takes (take.sh prepends nothing: each take script inlines this through `cat`).
const A = __acAgent, w = (ms) => new Promise((r) => setTimeout(r, ms)), t0 = performance.now(), marks = [];
const mark = (s) => marks.push(((performance.now() - t0) / 1000).toFixed(1) + ' ' + s);
const monsters = async (match) => (await A.observe()).nearby.filter((n) => n.kind === 'monster' && (!match || n.name.includes(match))).sort((a, b) => a.dist - b.dist);
const alive = async (guid) => (await A.observe()).nearby.some((n) => n.guid === guid && n.health !== 0);
// One fight with spells, cycling the list, until the target is gone (or `max` casts).
const fight = async (guid, spells, max = 8) => {
  for (let i = 0; i < max; i++) {
    const sp = spells[i % spells.length], r = await A.cast(sp, guid);
    mark(sp + (r.ok ? '' : ' FAILED ' + String(r.message).slice(0, 80)));
    await w(250);
    if (!(await alive(guid))) { mark('dead'); return true; }
  }
  return false;
};
