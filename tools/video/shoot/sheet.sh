#!/bin/bash
# Contact sheet of a take: `sheet.sh <take.mp4> [every-seconds=3] [from=0]` → <take>-sheet.jpg (4 columns, time order).
f="$1"; n="${2:-3}"; ss="${3:-0}"
ffmpeg -v error -y -ss "$ss" -i "$f" -vf "fps=1/$n,scale=640:-1,tile=4x5" -frames:v 1 -q:v 4 "${f%.mp4}-sheet.jpg" && echo "${f%.mp4}-sheet.jpg"
