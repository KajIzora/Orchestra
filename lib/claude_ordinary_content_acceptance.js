'use strict';
const {types}=require('node:util');
const {createHash}=require('node:crypto');
const names=new Set(['UserPromptSubmit','PreToolUse','PostToolUse']);
function own(o,k){if(!o||typeof o!=='object'||types.isProxy(o))return undefined;const d=Object.getOwnPropertyDescriptor(o,k);return d&&Object.hasOwn(d,'value')?d.value:undefined;}
function fingerprint(value){
  let nodes=0;
  function copy(v,depth){
    if(v===null||typeof v==='boolean')return v;
    if(typeof v==='number'){if(!Number.isFinite(v))throw Error('nonfinite body');return v;}
    if(typeof v==='string'){if(v.length>1024*1024)throw Error('body text cap');return v;}
    if(!v||typeof v!=='object'||types.isProxy(v)||depth>16||++nodes>4096)throw Error('body shape');
    const array=Array.isArray(v),proto=Object.getPrototypeOf(v);
    if(!array&&proto!==Object.prototype&&proto!==null)throw Error('body prototype');
    const out=array?[]:Object.create(null);
    for(const k of Reflect.ownKeys(v)){
      if(array&&k==='length')continue;
      if(typeof k!=='string'||k==='toJSON'||array&&!/^(0|[1-9][0-9]*)$/.test(k))throw Error('body key');
      const d=Object.getOwnPropertyDescriptor(v,k);if(!d||!Object.hasOwn(d,'value'))throw Error('body getter');
      Object.defineProperty(out,k,{value:copy(d.value,depth+1),enumerable:true,writable:true,configurable:true});
    }
    return out;
  }
  const raw=JSON.stringify(copy(value,0));if(Buffer.byteLength(raw)>1024*1024)throw Error('body cap');
  return createHash('sha256').update(raw).digest('hex');
}
// The server holds this instance privately. It calls accept only after the
// authenticated POST's real store succeeded. No serialized body can join it.
function create(){
  const accepted=new WeakMap();
  return Object.freeze({
    accept(body,result){try{
      if(!body||typeof body!=='object'||types.isProxy(body)||own(result,'ok')!==true||own(result,'ignored')
        ||own(result,'event_body')!=null&&own(result,'event_body')!==body||!names.has(own(body,'hook_event_name')))return false;
      accepted.set(body,fingerprint(body));return true;
    }catch{return false;}},
    has(body){try{return !!body&&typeof body==='object'&&!types.isProxy(body)
      &&accepted.has(body)&&accepted.get(body)===fingerprint(body);}catch{return false;}},
  });
}
module.exports={create,fingerprint};
