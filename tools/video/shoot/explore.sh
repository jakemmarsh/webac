#!/bin/bash
# B-roll: run through Holtburg, then portal to four more towns. Needs the admin test character in the world, in god mode.
LD="$(dirname "$0")/ld"
q() { "$LD" "$@" >/dev/null 2>&1; }
tele() { q fill '#chat-input' "@telepoi $1"; q key Enter; q eval "document.activeElement.blur(); 1"; }
tele Holtburg; sleep 11; q move 1500 250 200
"$LD" record start explore 2>&1 | tail -1; t0=$(python3 -c 'import time;print(time.time())')
mark() { python3 -c "import time,sys;print('%6.1f  %s' % (time.time()-$t0, sys.argv[1]))" "$1"; }
leg() { for k in "$@"; do q key ${k%%:*} ${k##*:}; done; }
sleep 1.5; mark holtburg; leg w:4000 d:500 w:3500
mark tele-greenspire; tele Greenspire; sleep 12; mark greenspire; leg w:3500 a:600 w:4000
mark tele-hebian; tele Hebian-to; sleep 12; mark hebian; leg w:3500 d:700 w:3500
mark tele-linvak; tele "Linvak Tukal"; sleep 12; mark linvak; leg d:1600 w:6000
mark tele-kara; tele Kara; sleep 12; mark kara; leg w:5000 a:450 w:5500
sleep 1; mark end
"$LD" record stop 2>&1 | tail -1
