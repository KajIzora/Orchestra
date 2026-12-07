'use strict';

const ID = /^[A-Za-z0-9_.:-]{1,200}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const IN_PROGRESS = 'TODO_STATUS_IN_PROGRESS';
const COMPLETED = 'TODO_STATUS_COMPLETED';

const nonemptyId = value => typeof value === 'string' && ID.test(value);
const isToolBlock = block => block.type === 'tool_use' || block.type === 'tool_result';
const isTaskCall = block => block.type === 'tool_use' && block.name === 'Task';
const isDirectBlock = block => (block._isSubagentBlock === undefined || block._isSubagentBlock === false)
  && block._parentToolUseId === undefined;

function successfulHandback(block, taskId) {
  return block.type === 'tool_result' && block.tool_use_id === taskId
    && block.name === 'Task' && block.is_error === false && isDirectBlock(block);
}

function olderTasksHandedBack(messages, plan) {
  const earlierTasks = new Map();
  for (const message of messages) {
    for (const block of message.content) {
      if (isTaskCall(block)) {
        earlierTasks.set(block.id, block);
        continue;
      }
      if (successfulHandback(block, block.tool_use_id)) {
        const task = earlierTasks.get(block.tool_use_id);
        const planItem = plan.get(task?.model_tool_use_id);
        if (task && (!planItem || planItem.status === COMPLETED)) earlierTasks.delete(task.id);
      }
    }
  }
  return earlierTasks.size === 0;
}

function currentHandback(parent, task) {
  let handback = null;
  const childCalls = new Set();
  for (const block of parent.content) {
    if (block === task || !isToolBlock(block)) continue;
    if (block.type === 'tool_result' && block.tool_use_id === task.id) {
      if (handback || !successfulHandback(block, task.id)) return null;
      handback = block;
      continue;
    }
    // These nested tool steps belong to this exact child. An additional Task or a tool outside
    // the child does not fit the single-child mechanism. It cannot certify a clear.
    if (block.name === 'Task' || block._isSubagentBlock !== true || block._parentToolUseId !== task.id) return null;
    if (block.type === 'tool_use') childCalls.add(block.id);
    else if (!childCalls.delete(block.tool_use_id)) return null;
  }
  return { handback, childCallsOpen: childCalls.size !== 0 };
}

// The caller must pass the graph from the disk reader's validateHubTree/selectHub
// for this exact decoded record. Binding, consent, revision freshness and observed
// transitions belong to the reader and tracker. This projection supplies typed facts
// for the one native Task shape with a terminal parent and a distinct child handback.
function projectHubChildTask(record, sessionId, graph) {
  if (typeof sessionId !== 'string' || !UUID.test(sessionId) || record?.conversationUuid !== sessionId
    || record.product !== 'hub' || !graph?.tree || graph.tree !== record.tree
    || graph.tree.conversationUuid !== sessionId) return null;
  const { latestHuman, tree, turn } = graph;
  const [human, parent, continuation] = turn;
  if (human !== latestHuman || !parent || turn.length > 3 || parent.sender !== 'assistant'
    || parent.parent_message_uuid !== human.uuid || parent.stop_reason !== 'end_turn'
    || (parent.startsUnpromptedTurn !== undefined && parent.startsUnpromptedTurn !== false)
    || Date.parse(parent.created_at) < Date.parse(human.created_at)) return null;

  const tasks = parent.content.filter(isTaskCall);
  if (tasks.length !== 1) return null;
  const [task] = tasks;
  if (!isDirectBlock(task) || !nonemptyId(task.model_tool_use_id)
    || tree.messages.some(message => message.content.some(block => block !== task
      && block.model_tool_use_id === task.model_tool_use_id))) return null;

  const planItems = tree.facts?.plan?.items;
  if (!Array.isArray(planItems)) return null;
  const plan = new Map();
  for (const item of planItems) {
    if (!nonemptyId(item?.id) || plan.has(item.id)) return null;
    plan.set(item.id, item);
  }
  const item = plan.get(task.model_tool_use_id);
  if (!item || !olderTasksHandedBack(tree.messages.slice(0, human.index), plan)) return null;
  const returned = currentHandback(parent, task);
  if (!returned) return null;

  let state;
  if (item.status === IN_PROGRESS && !returned.handback && !continuation) {
    state = 'working';
  } else if (item.status === COMPLETED && returned.handback && !returned.childCallsOpen
    && continuation?.sender === 'assistant' && continuation.parent_message_uuid === parent.uuid
    && continuation.startsUnpromptedTurn === true && continuation.stop_reason === 'end_turn'
    && Date.parse(continuation.created_at) > Date.parse(parent.updated_at)
    && !continuation.content.some(isToolBlock)) {
    state = 'done';
  } else {
    return null;
  }

  // Names come only from the same exact native Task's agreeing label fields. The
  // prompt, tools, child result and continuation text never enter this summary.
  const label = item.content;
  const name = typeof label === 'string' && label === task.input.description
    && label.trim() === label && label.length > 0 && label.length <= 120 && !/\p{C}/u.test(label) ? label : '';
  return {
    native_turn_id: human.uuid,
    native_turn_started_at: human.created_at,
    native_parent_message_id: parent.uuid,
    native_parent_ended_at: parent.updated_at,
    ...(state === 'done' ? { native_continuation_ended_at: continuation.updated_at } : {}),
    child: { id: task.id, state, ...(name ? { name } : {}) },
  };
}

module.exports = { projectHubChildTask };
