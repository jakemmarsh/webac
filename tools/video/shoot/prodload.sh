#!/bin/bash
# The cold load of playwebac.com and a look down the world list. Run against a fresh `serve` (new profile).
LD="$(dirname "$0")/ld"
q() { "$LD" "$@" >/dev/null 2>&1; }
t0=$(date +%s)
"$LD" record start prodload 2>&1 | tail -1
sleep 1; q goto https://playwebac.com/
sleep 14
echo "picks start at $(( $(date +%s) - t0 )) s"
q move 430 400 800; sleep 1.2
q move 440 512 700; q click 440 512; sleep 2.2
q move 430 627 700; q click 430 627; sleep 2.2
q move 420 714 700; q click 420 714; sleep 2.4
q move 440 800 700; q click 440 800; sleep 2.4
q move 430 397 900; q click 430 397; sleep 1.5
q move 860 430 900; sleep 2.5
echo "picks end at $(( $(date +%s) - t0 )) s"
"$LD" record stop 2>&1 | tail -1
