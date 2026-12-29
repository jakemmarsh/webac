#!/bin/bash
# Admin set-up for the level 275 take after a death: clear the death penalty, buff, and put the armour set and wand back on.
D="$(dirname "$0")"; LD="$D/ld"
bash "$D/chat.sh" "@grantxp 5000000000" "@grantxp 5000000000" "@grantxp 5000000000" "@buff" "@ci 26503" "@ci 28339" "@ci 27130" "@ci 27914" "@ci 30264" "@ci 27911" "@ci 46396"
sleep 3
"$LD" eval "(async()=>{const A=__acAgent; await A.close(); for(const n of ['Ancient Armored Vestment','Ancient Armored Leggings','Ancient Armored Bracers','Ancient Armored Gauntlets','Ancient Armored Helm','Ancient Armored Long Boots','Shadowfire Isparian Wand']) await A.equip(n); const o=await A.observe(); for(let i=0;i<3;i++) await A.cast('Heal Self VI',o.me.guid); const p=await A.observe(); return JSON.stringify([p.me.health,p.me.mana])})()" 2>&1 | grep -v '^npm warn' | tail -1
