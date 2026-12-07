'use strict';
// Plain-data check shared by the recorded-source privacy codecs and the Code-cache
// lane: bounded depth, no proxies, accessors, cycles or exotic prototypes.
const assert = require('node:assert/strict');
function inert(value, depth=0, seen=new Set()) {
  assert(depth<=32,'bounded JSON depth');
  if(value===null||typeof value==='boolean'||typeof value==='string')return;
  if(typeof value==='number'){assert(Number.isFinite(value));return;}
  assert(value&&typeof value==='object'&&!require('node:util').types.isProxy(value)&&!seen.has(value),'inert original JSON required');
  assert(Array.isArray(value)||[Object.prototype,null].includes(Object.getPrototypeOf(value)));
  seen.add(value);
  for(const key of Reflect.ownKeys(value)){
    assert(typeof key==='string');const d=Object.getOwnPropertyDescriptor(value,key);
    assert(Object.hasOwn(d,'value'),'accessor evidence refused');inert(d.value,depth+1,seen);
  }
  seen.delete(value);
}
module.exports = { inert };
