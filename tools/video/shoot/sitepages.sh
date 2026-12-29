#!/bin/bash
LD="$(dirname "$0")/ld"
q() { "$LD" "$@" >/dev/null 2>&1; }
q goto https://playwebac.com/eras/; sleep 3
q move 960 620 300
"$LD" record start sitepages 2>&1 | tail -1
sleep 2.5
# A slow, even scroll down the page (about 9 s), as a reader would.
q eval "(()=>{const end=Math.min(1500,document.documentElement.scrollHeight-innerHeight),t0=performance.now(),d=9000;const f=(t)=>{const k=Math.min(1,(t-t0)/d);scrollTo(0,end*(k<.5?2*k*k:1-Math.pow(-2*k+2,2)/2));if(k<1)requestAnimationFrame(f)};requestAnimationFrame(f)})()"
sleep 12
"$LD" record stop 2>&1 | tail -1
