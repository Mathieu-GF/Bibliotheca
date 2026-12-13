import {BrowserMultiFormatReader} from 'https://esm.sh/@zxing/browser@0.1.5';
let controls,reader,epoch=0;
export function validISBN(s){return /^97[89]\d{10}$/.test(s)&&[...s].reduce((a,c,i)=>a+Number(c)*(i%2?3:1),0)%10===0;}
export function normalize(s){s=s.replace(/[^0-9Xx]/g,'').toUpperCase();if(/^\d{9}[0-9X]$/.test(s)&&[...s].reduce((a,c,i)=>a+(c==='X'?10:Number(c))*(10-i),0)%11===0){s='978'+s.slice(0,9);s+=(10-[...s].reduce((a,c,i)=>a+Number(c)*(i%2?3:1),0)%10)%10;}return s;}
export async function start(video,onCode){stop(video);const token=epoch;reader=new BrowserMultiFormatReader();const c=await reader.decodeFromConstraints({video:{facingMode:{ideal:'environment'}},audio:false},video,(result)=>{if(token===epoch&&result&&validISBN(result.getText()))onCode(result.getText());});if(token!==epoch)c.stop();else controls=c;}
export function stop(video){epoch++;controls?.stop();controls=null;video.srcObject?.getTracks().forEach(t=>t.stop());video.srcObject=null;}
