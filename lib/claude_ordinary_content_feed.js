'use strict';
const {types}=require('node:util');
const content=require('./claude_ordinary_content');
const SOURCE='claude-ordinary-owned-hook-content-v1';
const own=(o,k)=>o&&typeof o==='object'&&!types.isProxy(o)?Object.getOwnPropertyDescriptor(o,k)?.value:undefined;
const identity=row=>JSON.stringify(['task_id','session_key','provider','surface','turn_id','watch_binding_sha256','watch_linked_at']
  .map(k=>own(row,k)));
function create({ring,getRows,accepted,matches,isChild}={}){
  const projects=new WeakMap(),views=new WeakMap(),byTask=new WeakMap();
  function associate(project,task){if(project&&task&&typeof project==='object'&&typeof task==='object')projects.set(task,project);}
  function enabled(task,watch){return typeof accepted==='function'&&own(watch,'ordinary_content_optin')===true
    &&content.isWatch(watch)&&!!projects.get(task);}
  function release(row){const held=views.get(row);if(!held)return;views.delete(row);held.view.close();
    byTask.get(held.task)?.delete(held);for(const key of ['project','task','watch','entry'])held.frame[key]=null;}
  function revoke(task){const set=byTask.get(task);if(!set)return;for(const held of [...set])release(held.row);byTask.delete(task);}
  function current(held){try{
    if(projects.get(held.task)!==held.frame.project||ring.ensure(own(held.task,'id'))!==held.frame.entry){release(held.row);return null;}
    const value=held.view.read();if(!value||ring.ensure(own(held.task,'id'))!==held.frame.entry){release(held.row);return null;}
    return value;
  }catch{release(held.row);return null;}}
  function wrap(held,value){const w=held.frame.watch,wi={};
    for(const key of ['kind','provider','surface','source','session_id','transcript_path','workspace_path','linked_at'])wi[key]=own(w,key);
    wi.host=wi.source==='ssh'?own(w,'host'):null;wi.ordinary_content_optin=true;
    return {source:SOURCE,watch_identity:wi,...value};
  }
  function promptRowsAgree(row,value){
    for(const key of ['events','history_events']){
      const list=own(row,key);if(list==null)continue;
      if(!Array.isArray(list)||types.isProxy(list))return false;
      for(let i=0;i<list.length;i++){
        const e=own(list,String(i));if(own(e,'kind')!=='prompt'||own(e,'agent_id'))continue;
        if(own(e,'seq')>value.prompt.prompt_seq)return false;
        if(own(e,'seq')===value.prompt.prompt_seq&&(own(e,'native_prompt_id')!==value.native_prompt_id
          ||own(e,'prompt_origin')!=='human'||own(e,'text')!==value.prompt.preview))return false;
      }
    }
    return true;
  }
  function attach(task,watch,row){
    if(!enabled(task,watch))return row;
    let held=null;
    try{
      if(own(row,'task_id')!==own(task,'id')||own(row,'session_key')!==own(watch,'session_id')
        ||own(row,'provider')!=='claude'||typeof getRows!=='function'||typeof matches!=='function'||typeof isChild!=='function')return row;
      const rows=getRows();if(!Array.isArray(rows)||types.isProxy(rows)||rows.length>5000)return row;
      const frame={project:projects.get(task),task,watch,entry:ring.ensure(own(task,'id'))};
      const view=content.create(frame);held={row,task,frame,view,identity:identity(row)};views.set(row,held);
      let set=byTask.get(task);if(!set)byTask.set(task,set=new Set());set.add(held);
      const query=own(own(frame.entry,'turn_prompt'),'native_prompt_id');
      for(let i=0;i<rows.length;i++){
        const raw=own(rows,String(i)),body=own(raw,'body'),name=own(body,'hook_event_name');
        if(!['UserPromptSubmit','PreToolUse','PostToolUse'].includes(name)||own(body,'prompt_id')!==query)continue;
        // Keep the original body intact. Unknown or conflicting aliases reach
        // the pure closed schema; no canonical projection erases them.
        if(accepted(body)!==true||!matches(body,watch)||isChild(body))continue;
        if(name!=='UserPromptSubmit'&&own(body,'tool_name')!=='Bash')continue;
        if(ring.ensure(own(task,'id'))!==frame.entry){release(row);return row;}
        view.observe({seq:own(raw,'seq'),t_ms:own(raw,'t_ms'),body});
      }
      const value=current(held);if(value)row.ordinary_content=wrap(held,value);else release(row);
    }catch{if(held)release(row);delete row.ordinary_content;}
    return row;
  }
  // Call after the last source/owner callback and before synchronous publishing.
  // A copied row has no private view and cannot inherit an earlier body's grant.
  function fence(original,snapshot){
    if(!snapshot||typeof snapshot!=='object')return snapshot;
    delete snapshot.ordinary_content;
    const held=views.get(original);if(!held)return snapshot;
    const value=current(held);if(!value)return snapshot;
    if(identity(original)!==held.identity||identity(snapshot)!==held.identity
      ||!promptRowsAgree(original,value)||!promptRowsAgree(snapshot,value))return snapshot;
    const expected=wrap(held,value);
    if(JSON.stringify(own(original,'ordinary_content'))!==JSON.stringify(expected))return snapshot;
    snapshot.ordinary_content=expected;return snapshot;
  }
  return Object.freeze({associate,enabled,attach,fence,release,revoke});
}
module.exports={create,SOURCE};
