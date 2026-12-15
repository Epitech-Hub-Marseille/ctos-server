import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
const dir="/home/liamcolle/Projects/ctOS-Buddy/";
const file=readdirSync(dir).find(f=>f.startsWith("5-"+(process.argv[3]||"2")));
const doc=await pdfjs.getDocument({data:new Uint8Array(readFileSync(dir+file))}).promise;
const page=await doc.getPage(1);const vp=page.getViewport({scale:1,rotation:0});
const tc=await page.getTextContent();
const out=tc.items.filter(i=>i.str.trim()).map(i=>{const m=vp.transform;const x=m[0]*i.transform[4]+m[2]*i.transform[5]+m[4],y=m[1]*i.transform[4]+m[3]*i.transform[5]+m[5];return {s:i.str.trim(),x:Math.round(x),y:Math.round(y)};});
writeFileSync(process.argv[2],JSON.stringify(out));console.log(out.length);
