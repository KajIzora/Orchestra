'use strict';

// SDK296 preserves a multi-select array in some own Ask results and joins it
// in others. Neither representation can introduce selections absent from the
// exact client response. This helper does not alter either native value.
const {types,isDeepStrictEqual}=require('node:util');
const dataObject=value=>{
  if(!value||typeof value!=='object'||Array.isArray(value)||types.isProxy(value)
    ||![Object.prototype,null].includes(Object.getPrototypeOf(value)))return null;
  const descriptors=Object.getOwnPropertyDescriptors(value);
  if(Reflect.ownKeys(descriptors).some(k=>typeof k!=='string'||!Object.hasOwn(descriptors[k],'value')))return null;
  return descriptors;
};
const dataArray=(value,max)=>{
  if(!Array.isArray(value)||types.isProxy(value)||Object.getPrototypeOf(value)!==Array.prototype)return null;
  const d=Object.getOwnPropertyDescriptors(value),n=d.length?.value;
  if(!Number.isSafeInteger(n)||n<1||n>max||Reflect.ownKeys(d).length!==n+1)return null;
  for(let i=0;i<n;i++)if(!Object.hasOwn(d[String(i)]||{},'value'))return null;
  return Array.from({length:n},(_,i)=>d[i].value);
};
// Native317 AskUserQuestion's schema is multiSelect:boolean.default(false).
// Compare that one default semantically without changing either raw carrier.
function inertJson(value,depth=0){
  if(depth>32)return false;
  if(value===null||['string','boolean'].includes(typeof value)||typeof value==='number'&&Number.isFinite(value))return true;
  if(Array.isArray(value)){
    if(types.isProxy(value)||Object.getPrototypeOf(value)!==Array.prototype)return false;
    const d=Object.getOwnPropertyDescriptors(value),n=d.length?.value;
    if(!Number.isSafeInteger(n)||n>4096||Reflect.ownKeys(d).length!==n+1)return false;
    for(let i=0;i<n;i++)if(!Object.hasOwn(d[String(i)]||{},'value')||!inertJson(d[i].value,depth+1))return false;
    return true;
  }
  const d=dataObject(value);return !!d&&Object.values(d).every(p=>inertJson(p.value,depth+1));
}
function claudeQuestionDefaults(questions){
  const qs=dataArray(questions,4);if(!qs||!inertJson(questions))return null;
  const result=[];
  for(const q of qs){const d=dataObject(q);if(!d||Object.hasOwn(d,'multiSelect')&&typeof d.multiSelect.value!=='boolean')return null;
    result.push({...q,multiSelect:d.multiSelect?.value??false});}
  return result;
}
function claudeQuestionListsEqual(a,b){
  const left=claudeQuestionDefaults(a),right=claudeQuestionDefaults(b);return !!left&&!!right&&isDeepStrictEqual(left,right);
}
function claudeQuestionInputsEqual(a,b){
  if(!dataObject(a)||!dataObject(b)||!inertJson(a)||!inertJson(b))return false;
  const left=claudeQuestionDefaults(a.questions),right=claudeQuestionDefaults(b.questions);
  return !!left&&!!right&&isDeepStrictEqual({...a,questions:left},{...b,questions:right});
}
function questionResultAnswersMatch(resultAnswers,responseAnswers,questions){
  try{
    const qs=dataArray(questions,4),response=dataObject(responseAnswers),result=dataObject(resultAnswers);
    if(!qs||!response||!result||Object.keys(response).length!==qs.length||Object.keys(result).length!==qs.length)return false;
    const seen=new Set();
    for(const q of qs){
      const d=dataObject(q),key=d?.question?.value,options=dataArray(d?.options?.value,4);
      if(!d||typeof key!=='string'||!key||key.length>1200||seen.has(key)||['__proto__','constructor','prototype'].includes(key)
        ||!options||options.length<2||Object.hasOwn(d,'multiSelect')&&typeof d.multiSelect.value!=='boolean'
        ||!Object.hasOwn(response,key)||!Object.hasOwn(result,key))return false;
      seen.add(key);const labels=new Set();
      for(const option of options){const o=dataObject(option),label=o?.label?.value;
        if(!o||typeof label!=='string'||!label||label!==label.trim()||label.length>1200||labels.has(label))return false;labels.add(label);}
      const answer=response[key].value,actual=result[key].value;
      if(Array.isArray(answer)){
        const selected=dataArray(answer,options.length);
        if(d.multiSelect?.value!==true||!selected||new Set(selected).size!==selected.length
          ||selected.some(v=>typeof v!=='string'||!labels.has(v))||selected.join(', ').length>1200)return false;
        if(Array.isArray(actual)){
          const emitted=dataArray(actual,options.length);
          if(!emitted||emitted.length!==selected.length||emitted.some((v,i)=>v!==selected[i]))return false;
        }else if(actual!==selected.join(', '))return false;
      }else if(typeof answer!=='string'||!answer.trim()||answer!==answer.trim()||answer.length>1200||actual!==answer)return false;
    }
    return true;
  }catch{return false;}
}
module.exports={questionResultAnswersMatch,claudeQuestionDefaults,claudeQuestionListsEqual,claudeQuestionInputsEqual};
