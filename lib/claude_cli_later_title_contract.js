'use strict';
// A prospective slot uses the existing subset container and pending disposition.
// It is a capture contract, never a claim of native/served proof. Once qualified,
// the same contract is retained when the normal verified decision adds its proof.
const SUBSET = 'native-later-empty-link-title';
const FACTS = ['explicit_current_pending_title_binding','own_current_native_title_present','manual_title_unset'];
const object = v => !!v && typeof v === 'object' && !Array.isArray(v);
function valid(fields, future) {
  return Array.isArray(fields) && fields.length === 1 && fields[0] === 'title'
    && future?.phase === 'any' && object(future.conditions)
    && Object.keys(future.conditions).length === FACTS.length
    && FACTS.every(k => future.conditions[k]?.type === 'boolean' && future.conditions[k].equals === true
      && Object.keys(future.conditions[k]).length === 2);
}
function catalogProblems(row, field, id) {
  if (id !== SUBSET) return [];
  const out = [];
  if (field !== 'native_title' || row?.mode !== 'retained-history'
    || !valid(row.native_fields,row.future_grading)
    || !valid(row.future_grading?.required_native_fields,row.future_grading)) out.push('invalid later CLI title contract');
  if (row?.disposition === 'pending') {
    const keys = ['disposition','reason','next_action','mode','native_fields','future_grading'];
    if (Object.keys(row).some(k => !keys.includes(k))) out.push('prospective title cannot claim post-capture proof');
  }
  return out;
}
function optedIn(recording, decision) {
  const slot = JSON.stringify(['native_title',SUBSET]);
  return FACTS.slice(0,2).some(k => Object.hasOwn(recording.served_information_conditions || {},k))
    || Object.hasOwn(recording.served_information_field_bindings || {},slot)
    || recording.served_information_capture?.witnesses?.some(w => w?.field_id === decision.field_id && w.subset_id === SUBSET);
}
function pendingRow(activationDate) {
  return {disposition:'pending',reason:'Later native title capture protocol awaits actual native-to-served qualification',
    next_action:'Qualify the first actual native capture in raw/safe/resafe forms, then adopt the unchanged contract with native-served proof before protected banking',
    mode:'retained-history',native_fields:['title'],future_grading:{activation_date:activationDate,phase:'any',required_native_fields:['title'],
      conditions:Object.fromEntries(FACTS.map(k=>[k,{type:'boolean',equals:true}]))}};
}
module.exports = { SUBSET, FACTS, valid, catalogProblems, optedIn, pendingRow };
