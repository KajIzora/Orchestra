'use strict';
// Closed outer-envelope parsing shared by runtime settlement and capture privacy.
const redacted = text => /^\[redacted:\d+\]$/.test(text || '') ? text : `[redacted:${String(text || '').length}]`;
function sanitizeTaskNotificationEnvelope(value, pseudo, {expectedResult} = {}) {
  if (typeof value !== 'string' || !value.trim().startsWith('<task-notification>')) return null;
  const text=value.trim(),stack=[],fields=new Map(),allowed=new Set(['task-id','tool-use-id','task-type','output-file','status','summary','event','note','result','usage']);
  const footer="If this event is something the user would act on now, send a PushNotification. Routine or benign output doesn't need one.";
  const fail=()=>{throw new Error('Invalid outer task-notification privacy envelope');};
  let count=0,end=0,top=null;
  for(const m of text.matchAll(/<\/?([a-z][a-z0-9_-]*)>/g)){
    const tag=m[1],close=m[0][1]==='/';
    if(!close){
      if(!stack.length){if(tag!=='task-notification'||m.index!==0||count++)fail();end=m.index+m[0].length;}
      else if(stack.length===1){if(text.slice(end,m.index).trim()||!allowed.has(tag)||fields.has(tag))fail();top={tag,start:m.index+m[0].length};}
      else if(['task-notification','task-id','tool-use-id','status'].includes(tag))fail();
      stack.push(tag);
    }else{
      if(stack.pop()!==tag)fail();
      if(stack.length===1){if(top?.tag!==tag)fail();fields.set(tag,text.slice(top.start,m.index));top=null;end=m.index+m[0].length;}
      else if(!stack.length){const tail=text.slice(end,m.index).trim();if(tag!=='task-notification'||tail&&!(fields.has('event')&&tail===footer)||m.index+m[0].length!==text.length)fail();}
    }
  }
  if(count!==1||stack.length||!fields.has('task-id')||expectedResult!==undefined&&fields.get('result')!==expectedResult)fail();
  const id=fields.get('task-id').trim(),tool=fields.get('tool-use-id')?.trim(),status=fields.get('status')?.trim();
  const token=s=>typeof s==='string'&&/^[A-Za-z0-9_.:-]{1,200}$/.test(s);
  if(!token(id)||tool!==undefined&&!token(tool)||status!==undefined&&!['completed','complete','failed','killed','cancelled','canceled','stopped'].includes(status))fail();
  const notification={id:pseudo(id,'agent'),status:status??null};
  if(tool!==undefined)notification.tool_use_id=pseudo(tool,'tool');
  const projected=[];
  for(const [key,raw]of fields){let content;
    if(key==='task-id')content=notification.id;
    else if(key==='tool-use-id')content=notification.tool_use_id;
    else if(key==='status')content=status;
    else if(key==='output-file')content=pseudo(raw.trim(),'path');
    else if(key==='event'){content=pseudo(raw,'event');notification.event=content;}
    else if(key==='task-type'){if(!/^[A-Za-z0-9_-]{1,80}$/.test(raw.trim()))fail();content=raw.trim();}
    else content=redacted(raw);
    projected.push(`<${key}>${content}</${key}>`);
  }
  return {prompt:'<task-notification>'+projected.join('')+'</task-notification>',notification};
}
module.exports={sanitizeTaskNotificationEnvelope};
