#!/bin/bash
# B-roll: four bolts at four drudges. Needs the admin test character in the world with the spells and a wand, in god mode.
LD="$(dirname "$0")/ld"
q() { "$LD" "$@" >/dev/null 2>&1; }
c() { q fill '#chat-input' "$1"; q key Enter; sleep 0.7; }
q eval "(async()=>{for(const m of (await __acAgent.observe()).nearby.filter(n=>n.kind==='monster')){await __acAgent.cast('Flame Volley VI',m.guid);await new Promise(r=>setTimeout(r,3500))}})()"
sleep 2; q key a 900; q key w 5000
for i in 1 2 3 4; do c "@create drudgeskulker"; done
q eval "document.activeElement.blur(); 1"; q key x 1800; q move 1500 250 200; sleep 0.5
"$LD" record start combat 2>&1 | tail -1
sleep 1.2
"$LD" eval "(async()=>{const w=ms=>new Promise(r=>setTimeout(r,ms)); const ms=(await __acAgent.observe()).nearby.filter(n=>n.kind==='monster').sort((a,b)=>a.dist-b.dist); const sp=['Flame Bolt VI','Lightning Bolt VI','Frost Bolt VI','Flame Volley VI']; const out=[]; const t0=performance.now(); for(let i=0;i<ms.length&&i<4;i++){const r=await __acAgent.cast(sp[i],ms[i].guid); out.push(((performance.now()-t0)/1000).toFixed(1)+' '+sp[i]+' '+r.ok); await w(3600)} return out.join(' | ')})()" 2>/dev/null | tail -1
sleep 2
"$LD" record stop 2>&1 | tail -1
