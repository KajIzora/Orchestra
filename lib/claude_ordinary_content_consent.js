'use strict';

// Changes only the extra ordinary-Claude body choice. Existing previews, source
// setup and cloud consent retain their own contracts.
const { types } = require('node:util');
const content = require('./claude_ordinary_content');
const own = (value, key) => value && typeof value === 'object' && !types.isProxy(value)
  ? Object.getOwnPropertyDescriptor(value, key)?.value : undefined;
function record(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value) && !types.isProxy(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value))
    && Reflect.ownKeys(value).every(key => typeof key === 'string'
      && Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value'));
}
function binding(value) {
  if(!record(value))throw Error('watch data descriptors required');
  const out=Object.create(null);
  for(const key of Object.keys(value))if(key!=='last_seen_at'){
    const v=own(value,key);
    // The production picker always retains working_folders, including [].
    // Copy just this measured string-array shape through own descriptors.
    // Unknown nested metadata/getters/toJSON still cannot run during a choice.
    if(key==='working_folders'){
      if(!Array.isArray(v)||types.isProxy(v)||Object.getPrototypeOf(v)!==Array.prototype
        ||v.length>256||Reflect.ownKeys(v).length!==v.length+1)throw Error('working folders data required');
      const folders=[];
      for(let i=0;i<v.length;i++){
        const d=Object.getOwnPropertyDescriptor(v,String(i));
        if(!d||!Object.hasOwn(d,'value')||typeof d.value!=='string'||d.value.length>4096)throw Error('working folder string required');
        folders.push(d.value);
      }
      out[key]=folders;continue;
    }
    if(v!==null&&!['string','boolean','number','undefined'].includes(typeof v)
      ||typeof v==='number'&&!Number.isFinite(v))throw Error('flat watch metadata required');
    out[key]=v;
  }
  return JSON.stringify(out);
}
function apply({ project, task, body, revoke } = {}) {
  try {
    if (!record(body) || Object.keys(body).sort().join('|') !== 'ordinary_content_optin|task_created_at|watch_binding'
      || typeof body.ordinary_content_optin !== 'boolean' || typeof revoke !== 'function') return false;
    const tasks = own(project, 'tasks'), id = own(task, 'id'), birth = own(task, 'created_at');
    if (!Array.isArray(tasks) || types.isProxy(tasks) || typeof id !== 'string' || !id
      || typeof birth !== 'string' || body.task_created_at !== birth) return false;
    const membership = () => {
      let count = 0, found = false;
      for (let i = 0; i < tasks.length; i++) {
        const slot = Object.getOwnPropertyDescriptor(tasks, String(i));
        if (!slot || !Object.hasOwn(slot, 'value')) return false;
        if (own(slot.value, 'id') === id) { count++; found ||= slot.value === task; }
      }
      return found && count === 1;
    };
    if (!membership()) return false;
    const select = () => own(task, 'watch_tracking') || own(task, 'cursor_tracking') || own(task, 'paused_watch_tracking')
      || (own(task, 'watch_finished') || own(own(task, 'completed_watch_tracking'), 'clear_cancelled')
        ? own(task, 'completed_watch_tracking') : null);
    const watch = select();
    let supplied;
    try { supplied=JSON.parse(body.watch_binding); } catch { return false; }
    if (!record(supplied)||JSON.stringify(supplied)!==body.watch_binding||!content.isWatch(watch)
      ||binding(supplied)!==binding(watch)) return false;
    // Close even for an unchanged value: off/on must never revive a draft that
    // was built before that explicit choice. The service owns these handles.
    revoke(task);
    if (own(project, 'tasks') !== tasks || own(task, 'id') !== id || own(task, 'created_at') !== birth
      || !membership() || select() !== watch || binding(supplied)!==binding(watch)) return false;
    const descriptor = Object.getOwnPropertyDescriptor(watch, 'ordinary_content_optin');
    if (descriptor && (!Object.hasOwn(descriptor, 'value') || descriptor.writable !== true)) return false;
    Object.defineProperty(watch, 'ordinary_content_optin', {
      value: body.ordinary_content_optin, writable: true, configurable: true, enumerable: true,
    });
    return true;
  } catch { return false; }
}
module.exports = { apply };
