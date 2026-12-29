#!/bin/bash
# Sign in on the local server with a new account, make a character, step into the world. Args: account, character name.
LD="$(dirname "$0")/ld"
ACCT="$1"; NAME="$2"; PW="${PW:-v27-$(openssl rand -hex 4)}"
q() { "$LD" "$@" >/dev/null 2>&1; }
t0=$(python3 -c 'import time;print(time.time())')
mark() { python3 -c "import time,sys;print('%6.1f  %s' % (time.time()-$t0, sys.argv[1]))" "$1"; }
pick() { q move "$1" "$2" 450; q click "$1" "$2"; sleep "${3:-1.5}"; }
q goto "${GAME_URL:?set GAME_URL to your local game page, e.g. http://localhost:5173/?ace&bridge=ws://localhost:9090}"; sleep 10
q move 900 560 200
"$LD" record start login 2>&1 | tail -1; t0=$(python3 -c 'import time;print(time.time())')
sleep 1.5
mark login; pick 450 128 0.4; q key Meta+a; q type "$ACCT"; sleep 0.5; pick 450 223 0.4; q type "$PW"; sleep 0.6
q move 860 707 600; sleep 0.4; q click 860 707; sleep 6
mark charselect; q move 857 433 700; sleep 0.8; q click 857 433; sleep 4.5
mark heritage
pick 450 218 1.7; pick 450 281 1.7; pick 450 344 1.7; pick 450 407 1.7; pick 470 533 1.7; pick 450 659 1.7; pick 450 785 1.7; pick 450 155 1.8
mark profession; pick 402 1033 2.2
pick 495 292 1.5; pick 495 545 1.5; pick 495 608 1.5; pick 495 420 1.6
mark skills; pick 402 1033 2.8
mark appearance; pick 402 1033 2.0
pick 1086 175 0.9; pick 1086 175 0.9; pick 1086 175 0.9; pick 1086 257 0.9; pick 1086 337 0.9; pick 1086 419 1.0
pick 340 391 1.0; pick 1091 831 1.2; pick 1295 887 0.7; pick 1295 887 1.2
mark town; pick 402 1033 2.2
pick 1492 705 1.6; pick 1217 642 1.6; pick 1326 373 1.8
mark summary; pick 402 1033 2.2
pick 1030 183 0.5; q type "$NAME"; sleep 1.2
q move 1532 1026 700; sleep 0.6; mark finish; q click 1532 1026
sleep 11
mark inworld; q move 958 581 600; sleep 0.5; q click 958 581; sleep 1.2
q move 1200 420 500
mark walk; q key w 2200; sleep 0.3; q key d 900; sleep 0.2; q key w 2600; sleep 0.3; q key a 1300; sleep 1.5
mark end
"$LD" record stop 2>&1 | tail -1
