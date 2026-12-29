#!/bin/bash
# Log the recording browser in again as <account> <character>, after setting the local account's access level
# (5 = admin for set-up commands, 0 = plain player for filming: no "+" on the name). Needs PW and GAME_BASE.
LD="$(dirname "$0")/ld"; ACCT="$1"; NAME="$2"; LVL="$3"
"$LD" goto about:blank >/dev/null 2>&1
docker exec ace-db mysql -uroot -p"${ACE_DB_ROOT_PW:?}" -N -e "update ace_auth.account set accessLevel=$LVL where accountName='$ACCT'" 2>/dev/null
sleep 6
"$LD" goto "${GAME_BASE:?}&agent&account=$ACCT&password=${PW:?}" >/dev/null 2>&1
sleep 12
"$LD" eval "(async()=>{const r=await __acAgent.enterWorld('$NAME'); await new Promise(r=>setTimeout(r,9000)); const o=await __acAgent.observe(); return JSON.stringify(r).slice(0,200)+' → '+o.screen+' '+(o.me&&o.me.name+' L'+o.me.level)})()" 2>&1 | grep -v '^npm warn' | tail -1
