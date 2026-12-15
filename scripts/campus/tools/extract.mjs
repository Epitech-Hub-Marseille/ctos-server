// usage: node extract.mjs N  -> writes ../vec/pN.json: segments grouped by style, in upright plan points
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
const dir="/home/liamcolle/Projects/ctOS-Buddy/";
const n=process.argv[2];
const file=readdirSync(dir).find(f=>f.startsWith("5-"+n));
const doc=await pdfjs.getDocument({data:new Uint8Array(readFileSync(dir+file))}).promise;
const page=await doc.getPage(1);
const vp=page.getViewport({scale:1,rotation:0}); console.log("viewport",vp.width,vp.height);
const ol=await page.getOperatorList(); const O=pdfjs.OPS;
const mul=(m,n)=>[m[0]*n[0]+m[2]*n[1],m[1]*n[0]+m[3]*n[1],m[0]*n[2]+m[2]*n[3],m[1]*n[2]+m[3]*n[3],m[0]*n[4]+m[2]*n[5]+m[4],m[1]*n[4]+m[3]*n[5]+m[5]];
let ctm=vp.transform.slice(); const stack=[]; let stroke="0,0,0",fill="0,0,0",lw=1;
const groups={};
const ap=(m,x,y)=>[m[0]*x+m[2]*y+m[4],m[1]*x+m[3]*y+m[5]];
for(let i=0;i<ol.fnArray.length;i++){const f=ol.fnArray[i],a=ol.argsArray[i];
 if(f===O.save) stack.push(ctm.slice()); else if(f===O.restore) ctm=stack.pop()||ctm;
 else if(f===O.transform) ctm=mul(ctm,a);
 else if(f===O.setStrokeRGBColor) stroke=a.join(); else if(f===O.setFillRGBColor) fill=a.join(); else if(f===O.setLineWidth) lw=a[0];
 else if(f===O.constructPath){
  const paint=ol.fnArray[i+1]; const isStroke=paint===O.stroke||paint===O.closeStroke; const isFill=paint===O.fill||paint===O.eoFill||paint===O.fillStroke||paint===O.eoFillStroke;
  if(!isStroke&&!isFill) continue;
  const [ops,co]=a; let k=0, cur=ap(ctm,0,0), start=null; const polys=[]; let pl=null;
  for(const op of ops){
   if(op===O.moveTo){cur=ap(ctm,co[k],co[k+1]);k+=2;pl=[cur];polys.push(pl);}
   else if(op===O.lineTo){if(!pl){pl=[cur];polys.push(pl);}cur=ap(ctm,co[k],co[k+1]);k+=2;pl.push(cur);}
   else if(op===O.curveTo){if(!pl){pl=[cur];polys.push(pl);}cur=ap(ctm,co[k+4],co[k+5]);k+=6;pl.push(cur);}
   else if(op===O.curveTo2||op===O.curveTo3){if(!pl){pl=[cur];polys.push(pl);}cur=ap(ctm,co[k+2],co[k+3]);k+=4;pl.push(cur);}
   else if(op===O.rectangle){const x=co[k],y=co[k+1],w=co[k+2],h=co[k+3];k+=4;pl=[ap(ctm,x,y),ap(ctm,x+w,y),ap(ctm,x+w,y+h),ap(ctm,x,y+h),ap(ctm,x,y)];polys.push(pl);}
   else if(op===O.closePath){ if(pl) pl.push(pl[0]); }
  }
  const key=(isFill?"F"+fill:"S"+stroke+"|"+lw.toFixed(2)) ;
  (groups[key]??=[]).push(...polys.map(p=>p.map(([x,y])=>[+x.toFixed(1),+y.toFixed(1)])));
 }
}
mkdirSync("../vec",{recursive:true});
writeFileSync(`../vec/p${n}.json`,JSON.stringify({w:vp.width,h:vp.height,groups}));
for(const [k,v] of Object.entries(groups).sort((a,b)=>b[1].length-a[1].length).slice(0,25)) console.log(k,v.length);
