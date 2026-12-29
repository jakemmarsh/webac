#!/bin/bash
# Record one gameplay take: `take.sh <name> <script.js>` starts the recording, runs the script in the game page
# (it plays through window.__acAgent and returns its marks, one "seconds what" per line), then stops.
LD="$(dirname "$0")/ld"
"$LD" record start "$1" 2>&1 | tail -1
"$LD" eval "$(python3 -c "import sys,os;d=os.path.dirname(sys.argv[1]);print(open(sys.argv[1]).read().replace(\"PLAYLIB\",open(os.path.join(d,\"play-lib.js\")).read()))" "$2")" 2>&1 | grep -v '^npm warn' | python3 -c 'import sys,json; s=sys.stdin.read().strip()
try: print(json.loads(s))
except Exception: print(s)'
"$LD" record stop 2>&1 | tail -1
