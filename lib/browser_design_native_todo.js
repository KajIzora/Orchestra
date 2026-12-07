'use strict';

const { normalizeNativeTodoItems } = require('../extensions/chat-watch/design-watch-signals');

// Values come only from the native written list qualified by its exact
// update_todos tool/result and current ordinary query in the MAIN observer.
function designNativeTodoEvent(content, snapshot, at) {
  const value=content?.native_todo,items=normalizeNativeTodoItems(value?.items);
  if (!items || value.source_kind!=='native-update-todos-result'
    || value.query_message_id!==content.query_message_id || snapshot.native_query_id!==content.query_message_id
    || content.conversation_id!==snapshot.conversation_id || content.source_epoch!==snapshot.source_epoch
    || String(content.observation_sequence)!==String(snapshot.observation_sequence)
    || !content.tools?.some(tool=>tool.id===value.tool_call_id && tool.name==='update_todos' && tool.output)) return null;
  const done=items.filter(item=>item.completed).length,active=items.find(item=>!item.completed)?.text || '';
  return {kind:'todo',abs_ms:at,done,total:items.length,...(active?{active:active.slice(0,200)}:{}),
    native_todo_items:items,design_todo_tool_id:value.tool_call_id,design_todo_source:value.source_kind};
}

module.exports={designNativeTodoEvent};
