/**
 * Does a hidden game tab keep the panels it throws away? (BUG.hidden-tab-panel-leak)
 *
 * Opens the game in a plain Chromium started by hand and driven over raw CDP, puts another tab in front so the game's
 * tab is really hidden (Playwright's own pages always report themselves visible and keep drawing), rebuilds each panel
 * many times and prints the live DOM node and listener counts after a full collection. A leak grows by the same amount
 * per round while `attached` stays put, and falls back at "shown again".
 *
 *   VP=5393 npx tsx tools/probe-hidden-tab-leak.ts        (needs the local ACE stack, bridge 9097, account huntmage)
 *   ONLY=loot … runs the cases whose name contains that
 */
import { chromium } from 'playwright'; import { spawn } from 'node:child_process'; import WebSocket from 'ws'; import { mkdtempSync, rmSync } from 'node:fs'; import { tmpdir } from 'node:os';
const at = (p: string): string => `const p=ui.${p}; if(i===0||i===30){const v=p&&[...p.querySelectorAll('*')].find(e=>e.scrollHeight>e.clientHeight+60&&getComputedStyle(e).overflowY!=='visible'); if(v&&!v.scrollTop) v.scrollTop=20;} `;
const CASES: Array<[name: string, setup: string, rebuild: string, times: number]> = [
['scrolled inv','window.__ac.gameUI.toggleInventory(); const _v=[...window.__ac.gameUI.inventoryPanel.querySelectorAll("*")].find(e=>e.scrollHeight>e.clientHeight+60&&getComputedStyle(e).overflowY!=="visible"); if(_v)_v.scrollTop=40; (_v&&_v.scrollTop)+" key "+(_v&&(_v.dataset.scrollKey||_v.dataset.elementId))','ui.renderInventoryPanel()',60],
['loot',"(()=>{const it=[];for(let k=0;k<30;k++)it.push({guid:0x7f000000+k,name:'Thing '+k,iconDid:0x06001a97,stackSize:1}); window.__ac.gameUI.showContainerPanel(0x7e000001,it,120,{name:'Corpse'}); return !!window.__ac.gameUI.containerPanel})()",'ui.renderContainerPanel()',60],
['charpanel scrolled','window.__ac.gameUI.toggleCharPage("skills"); 0',at('charPanel')+'ui.renderCharPanel()',60],
['options scrolled','window.__ac.gameUI.toggleOptionsPage("character"); 0',at('optionsPanel')+'ui.renderOptionsPanel()',10],
['magic (2)','window.__ac.gameUI.toggleMagicPanel(); (()=>{const t=performance.now(); window.__ac.gameUI.renderMagicPanel(); return "one rebuild ms "+Math.round(performance.now()-t)})()','ui.renderMagicPanel()',2]];
const wait=(ms:number)=>new Promise(r=>setTimeout(r,ms)); const PORT=9555; const VP=process.env.VP??'5393'; const N=Number(process.env.N??100);
(async()=>{ const dir=mkdtempSync(tmpdir()+'/acleak-'); const ch=spawn(chromium.executablePath(),[`--remote-debugging-port=${PORT}`,`--user-data-dir=${dir}`,'--no-first-run','--no-default-browser-check','--window-size=1000,760','about:blank'],{stdio:'ignore'});
 const http=async(p:string,m='GET')=>(await fetch(`http://127.0.0.1:${PORT}${p}`,{method:m})).json() as any;
 try{ for(let i=0;i<40;i++){ try{ await http('/json/version'); break;}catch{ await wait(250);} }
 const U=`http://localhost:${VP}/?ace&bridge=ws://localhost:9097&account=huntmage&password=huntmage&agent&debug`;
 const t=await http('/json/new?'+encodeURIComponent(U),'PUT'); const ws=new WebSocket(t.webSocketDebuggerUrl,{perMessageDeflate:false,maxPayload:1<<28}); await new Promise(r=>ws.on('open',r));
 let id=0; const pend=new Map<number,(x:any)=>void>(); ws.on('message',(d)=>{const m=JSON.parse(String(d)); if(m.id&&pend.has(m.id)){pend.get(m.id)!(m);pend.delete(m.id);}});
 const send=(method:string,params:any={})=>new Promise<any>((r)=>{const n=++id;pend.set(n,r);setTimeout(()=>{if(pend.delete(n)){console.log('TIMEOUT',method,JSON.stringify(params).slice(0,160));r({});}},25000);ws.send(JSON.stringify({id:n,method,params}));});
 const ev=async(e:string)=>{const r=await send('Runtime.evaluate',{expression:e,awaitPromise:true,returnByValue:true}); if(r.result?.exceptionDetails) console.log('EXC',r.result.exceptionDetails.exception?.description?.slice(0,200)); return r.result?.result?.value;};
 const met=async(l:string)=>{ await send('HeapProfiler.collectGarbage'); await send('HeapProfiler.collectGarbage'); const m=Object.fromEntries(((await send('Performance.getMetrics')).result?.metrics ?? []).map((x:any)=>[x.name,x.value])); console.log(l.padEnd(24),await ev('document.visibilityState'),'nodes',m.Nodes,'attached',await ev('document.querySelectorAll("*").length'),'listeners',m.JSEventListeners,'heapMB',Math.round(m.JSHeapUsedSize/1e6)); };
 await send('Performance.enable'); for(let i=0;i<70&&!(await ev('!!(window.__acAgent&&window.__acAgent.self&&window.__acAgent.self())'));i++) await wait(1000); await wait(6000);
 const RB=(n:number)=>ev(`(async()=>{const ui=window.__ac.gameUI; for(let i=0;i<${n};i++){ ${process.env.FN}; if(i%5===4) await new Promise(r=>{const c=new MessageChannel();c.port1.onmessage=()=>r(0);c.port2.postMessage(0);}); } })()`);
 const only=process.env.ONLY; const cases=CASES.filter((c)=>!only||c[0].includes(only));
 for(const c of cases){ const r=await ev(c[1]); console.log('setup',c[0],r??''); await wait(800); }
 const t2=await http('/json/new?about:blank','PUT'); await http('/json/activate/'+t2.id).catch(()=>0); await wait(2500); await met('hidden');
 for(const c of cases){ const f=(n:number)=>ev(`(async()=>{const ui=window.__ac.gameUI; for(let i=0;i<${n};i++){ ${c[2]}; if(i%5===4) await new Promise(r=>{const c=new MessageChannel();c.port1.onmessage=()=>r(0);c.port2.postMessage(0);}); } })()`); await f(c[3]); await wait(1500); await met(c[0]+' x'+c[3]); await f(c[3]); await wait(1500); await met(c[0]+' x'+2*c[3]); }
 await http('/json/activate/'+t.id).catch(()=>0); await wait(3000); await met('shown again'); console.log('inventory scroll after', await ev("(()=>{const u=window.__ac.gameUI; if(!u.inventoryPanel||!u.inventoryPanel.isConnected) u.toggleInventory(); return [...u.inventoryPanel.querySelectorAll('*')].map(e=>e.scrollTop).filter(Boolean).join()})()"));
 }finally{ ch.kill(); await wait(800); rmSync(dir,{recursive:true,force:true,maxRetries:5}); } process.exit(0);})().catch(e=>{console.error(e);process.exit(1);});
