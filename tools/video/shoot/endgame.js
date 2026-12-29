(async()=>{const A=__acAgent,w=ms=>new Promise(r=>setTimeout(r,ms)); const out=[]; const t0=performance.now(); const T=()=>((performance.now()-t0)/1000).toFixed(1);
const RINGS=["Cassius' Ring of Fire II",'Halo of Frost II','Eye of the Storm II'], AREA=['Firestorm','Blizzard','Tempest'];
const BOLTS=['Incantation of Flame Bolt','Incantation of Lightning Arc','Incantation of Frost Streak','Incantation of Flame Blast','Incantation of Lightning Volley'];
let k=0, r0=0, a0=0; const gone=new Set(); const N=__N__;
for(let n=0;n<N;n++){ let o=await A.observe(); const m=o.nearby.filter(x=>x.kind==='monster'&&/__MATCH__/.test(x.name)&&!gone.has(x.guid)).sort((a,b)=>a.dist-b.dist)[0]; if(!m){out.push('none');break}
 if(m.dist>14){const r=await A.walkTo(m.guid,{within:10,timeoutMs:40000,stopOnAggro:false,avoidMonsters:false}); out.push(T()+' walk')}
 let r=await A.cast(RINGS[r0++%3],m.guid); out.push(T()+' ring '+(r.ok?'ok':String(r.message).slice(0,60)));
 r=await A.cast(AREA[a0++%3],m.guid); out.push(T()+' area '+(r.ok?'ok':String(r.message).slice(0,60))); if(!r.ok&&/gone|dead/.test(r.message)){gone.add(m.guid);continue}
 let fails=0; for(let i=0;i<10;i++){ r=await A.cast(BOLTS[k++%BOLTS.length],m.guid); if(!r.ok){ if(/gone|dead/.test(r.message)){gone.add(m.guid);out.push(T()+' dead');break} out.push(T()+' FAIL '+String(r.message).slice(0,70)); if(++fails>2)break; continue} out.push(T()+' bolt');
  o=await A.observe(); if(!o.nearby.some(x=>x.guid===m.guid)){gone.add(m.guid);out.push(T()+' dead hp'+o.me.health.cur);break} if(o.me.health.cur<o.me.health.max*0.6){await A.cast('Heal Self VI',o.me.guid); out.push(T()+' heal '+o.me.health.cur)} if(o.me.dead){out.push('DIED');return out.join(' | ')} }
}
const o=await A.observe(); out.push(JSON.stringify({hp:o.me.health,mana:o.me.mana,dead:o.me.dead})); return out.join(' | ')})()
