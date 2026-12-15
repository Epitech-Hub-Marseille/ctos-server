// Extracts the wall segments of the plans (partitions and walls, no furniture) inside the picture box of each level.
import { readFileSync, writeFileSync } from "node:fs";
const WALL=["S0,0,0|0.25","S0,0,0|0.20","S0,0,0|0.18","S65,65,65|0.20","S0,128,0|0.25","S0,128,0|0.18"];
const boxes=JSON.parse(readFileSync("/home/liamcolle/Projects/ctos-server/scripts/campus/picture-boxes.json"));
const file={G:1,L1:2,L2:3}; const out={};
for(const [L,n] of Object.entries(file)){ const d=JSON.parse(readFileSync(`../vec/p${n}.json`)); const [x0,y0,x1,y1]=boxes[L]; const segs=[];
  for(const k of WALL) for(const p of d.groups[k]||[]) for(let i=0;i<p.length-1;i++){ const [a,b]=[p[i],p[i+1]]; if(Math.max(a[0],b[0])<x0||Math.min(a[0],b[0])>x1||Math.max(a[1],b[1])<y0||Math.min(a[1],b[1])>y1) continue; const len=Math.hypot(a[0]-b[0],a[1]-b[1]); if(len<4||len>500) continue; segs.push([a[0],a[1],b[0],b[1]].map(v=>Math.round(v))); }
  out[L]=segs; console.log(L,segs.length); }
writeFileSync("/home/liamcolle/Projects/ctos-server/scripts/campus/walls.json",JSON.stringify(out)+"\n");
