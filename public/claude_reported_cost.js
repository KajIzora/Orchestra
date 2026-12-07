/* Pure closed report data. Neither projection nor normalization is a source capability. */
(function(root,factory){
  if(typeof module==='object'&&module.exports)module.exports=factory(require('node:util').types.isProxy);
  else root.ClaudeReportedCost=factory(null);
})(typeof self!=='undefined'?self:this,function(isProxy){
  'use strict';
  var CIC_SOURCE='claude-cic-sdk-reported-list-cost-v1';
  var SOURCE='claude-cloud-sdk-reported-list-cost-v1',KIND='code_query_result_cost',TOKEN='code_query_result_tokens';
  var DIRECT_TOKEN='code_query_result_tokens_direct_ordinary';
  var MODEL='claude-sonnet-5-5';
  var DESKTOP_TURN_TOKEN_SOURCE='claude-cloud-sdk-result-tokens';
  // Claude Code in the browser states the same SDK result tables in the page's own session events
  // (lib/browser_code_displayed_items.js); its report is the same closed shape under its own source and the
  // observed build remains provenance; record shape and stated units govern admission.
  var BROWSER_SOURCE='claude-code-browser-sdk-reported-list-cost-v1';
  // Its amounts are checked by record (owner decision 2026-11-06, rule b848f33b2): US dollars from 0 to BROWSER_MAX_USD,
  // the latest result's cost no larger than the cumulative total it is part of (code-watch-signals.js
  // resultCostProblem states the same at the page). A cents or micro-dollar value lands far above the bound.
  var BROWSER_MAX_USD=10000,BROWSER_TOLERANCE_USD=1e-9;
  function browserAmounts(v){return v.cumulative_usd<=BROWSER_MAX_USD&&v.latest_result_usd<=BROWSER_MAX_USD&&v.latest_result_usd<=v.cumulative_usd+BROWSER_TOLERANCE_USD;}
  var REPORT=['version','source','sdk_version','unit','basis','scope','execution_account_verified','billing_account_verified','frontend_session_id','native_session_id','sdk_session_id','query_id','model','query_sequence','query_at','result_event_id','result_sequence','stated_at','cumulative_native_field','cumulative_model_native_field','latest_result_native_field','cumulative_usd','latest_result_usd'];
  var LEVEL=['kind','frontend_session_id','native_session_id','sdk_session_id','query_id','sdk_version','model','query_sequence','query_at','report'];
  function data(v){
    try{if(!v||typeof v!=='object'||isProxy&&isProxy(v)||![Object.prototype,null].includes(Object.getPrototypeOf(v)))return null;
      var d=Object.getOwnPropertyDescriptors(v);return Reflect.ownKeys(d).every(function(k){return typeof k==='string'&&Object.hasOwn(d[k],'value');})?d:null;
    }catch(_){return null;}
  }
  function closed(v,keys){var d=data(v);return d&&Reflect.ownKeys(d).length===keys.length&&keys.every(function(k){return Object.hasOwn(d,k);});}
  function time(v){return typeof v==='string'&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(Date.parse(v)).toISOString()===v.slice(0,23)+'Z';}
  function uuid(v){return typeof v==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(v);}
  function sequence(v){return typeof v==='string'&&/^\d{1,20}$/.test(v);}
  function money(v){return typeof v==='number'&&Number.isFinite(v)&&v>=0;}
  function cic(v){return v.source===CIC_SOURCE;}
  function desktop(v){return v.source===undefined||v.source===SOURCE;}
  function desktopModel(v){return typeof v==='string'&&v.length<=128&&/^claude-[a-z][a-z0-9]*(?:-[a-z][a-z0-9]*)*-\d+(?:[-.]\d+)*$/.test(v);}
  function reportTime(v,precise){return precise?typeof v==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(Date.parse(v)).toISOString().slice(0,19)===v.slice(0,19):time(v);}
  // Same UTC epoch/fraction ordering as the native SDK clock, independent of
  // whether its serialized timestamp states a fraction. Event sequence remains
  // the query/result order; there is no format-specific tolerance.
  function nativeClock(v){return BigInt(Date.parse(v.replace(/\.\d+/,'')))*1000000n+BigInt((/\.(\d+)Z$/.exec(v)?.[1]||'').padEnd(9,'0')||'0');}
  function tuple(v){return typeof v.frontend_session_id==='string'&&(cic(v)?/^cse_[A-Za-z0-9]{1,160}$/.test(v.frontend_session_id)&&v.frontend_session_id===v.native_session_id:/^session_[A-Za-z0-9]{1,160}$/.test(v.frontend_session_id))
    &&typeof v.native_session_id==='string'&&/^cse_[A-Za-z0-9]{1,160}$/.test(v.native_session_id)&&uuid(v.sdk_session_id)&&uuid(v.query_id)
    &&(desktop(v)?desktopModel(v.model):v.model===MODEL)&&sequence(v.query_sequence)&&reportTime(v.query_at,cic(v));}
  function normalize(raw,notAfterMs){
    if(!closed(raw,REPORT))return null;
    var precise=cic(raw);
    if(!tuple(raw)||raw.source===BROWSER_SOURCE&&!(money(raw.cumulative_usd)&&money(raw.latest_result_usd)&&browserAmounts(raw))||raw.version!==1||![SOURCE,CIC_SOURCE,BROWSER_SOURCE].includes(raw.source)||raw.unit!=='USD'||raw.basis!=='list'
      ||raw.scope!=='sdk-reported-cumulative-interval-unverified'||raw.execution_account_verified!==false||raw.billing_account_verified!==false
      ||raw.cumulative_native_field!=='total_cost_usd'||raw.cumulative_model_native_field!==(cic(raw)?'modelUsage[*].costUSD':'modelUsage.costUSD')||raw.latest_result_native_field!==(cic(raw)?'model_usage_since_last_result[*].costUSD':'model_usage_since_last_result.costUSD')
      ||!uuid(raw.result_event_id)||raw.result_event_id===raw.query_id||!sequence(raw.result_sequence)||BigInt(raw.result_sequence)<=BigInt(raw.query_sequence)
      ||!reportTime(raw.stated_at,precise)||(precise?nativeClock(raw.stated_at)<nativeClock(raw.query_at):raw.stated_at<raw.query_at)||!money(raw.cumulative_usd)||!money(raw.latest_result_usd)||raw.source===SOURCE&&raw.latest_result_usd>raw.cumulative_usd
      ||notAfterMs!==undefined&&(!Number.isFinite(notAfterMs)||Date.parse(raw.stated_at)>notAfterMs))return null;
    return Object.fromEntries(REPORT.map(function(k){return[k,k==='sdk_version'&&!(typeof raw[k]==='string'&&raw[k].length<=128&&/^[A-Za-z0-9][A-Za-z0-9.+_-]*$/.test(raw[k]))?null:raw[k]];}));
  }
  function level(context,row){
    if(!closed(context,['frontend_session_id','native_session_id','sdk_session_id','query_id','sdk_version','model','query_sequence','query_at','observed_at_ms'])||!tuple(context)||!Number.isFinite(context.observed_at_ms)||Date.parse(context.query_at)>context.observed_at_ms)return null;
    var out={kind:KIND,...Object.fromEntries(LEVEL.filter(function(k){return !['kind','report'].includes(k);}).map(function(k){return[k,context[k]];})),report:null};
    if(!row)return out;
    var rd=data(row),pd=rd&&data(rd.payload?.value),p=pd&&rd.payload.value;
    if(!rd||!pd||row.source!=='worker'||row.event_type!=='result'||p.type!=='result'||p.subtype!=='success'||p.is_error!==false||p.terminal_reason!=='completed'
      ||p.session_id!==context.sdk_session_id||p.user_message_uuid!==context.query_id||p.parent_tool_use_id!=null||p.uuid!==row.event_id
      ||!Array.isArray(p.user_message_uuids)||p.user_message_uuids.length!==1||p.user_message_uuids[0]!==context.query_id)return out;
    var a=data(p.modelUsage),b=data(p.model_usage_since_last_result);
    if(!a||!b||Object.keys(a).length!==1||Object.keys(b).length!==1||!Object.hasOwn(a,context.model)||!Object.hasOwn(b,context.model))return out;
    var x=a[context.model].value,y=b[context.model].value;
    if(!data(x)||!data(y)||x.canonicalModel!==context.model||y.canonicalModel!==context.model||x.provider!=='firstParty'||y.provider!=='firstParty'
      ||x.costBasis!=='list'||y.costBasis!=='list'||!money(p.total_cost_usd)||!money(x.costUSD)||p.total_cost_usd!==x.costUSD||!money(y.costUSD))return out;
    out.report=normalize({version:1,source:SOURCE,sdk_version:context.sdk_version,unit:'USD',basis:'list',scope:'sdk-reported-cumulative-interval-unverified',execution_account_verified:false,billing_account_verified:false,
      ...Object.fromEntries(LEVEL.filter(function(k){return !['kind','report'].includes(k);}).map(function(k){return[k,context[k]];})),
      result_event_id:row.event_id,result_sequence:String(row.sequence_num),stated_at:row.created_at,cumulative_native_field:'total_cost_usd',cumulative_model_native_field:'modelUsage.costUSD',latest_result_native_field:'model_usage_since_last_result.costUSD',cumulative_usd:p.total_cost_usd,latest_result_usd:y.costUSD},context.observed_at_ms);
    return out;
  }
  function fromCic(value){if(!value||value.kind!=='native-current-query-request-usage-v1')return null;
    return normalize({version:1,source:CIC_SOURCE,sdk_version:value.sdk_version,unit:'USD',basis:'list',scope:'sdk-reported-cumulative-interval-unverified',execution_account_verified:false,billing_account_verified:false,
      frontend_session_id:value.cse,native_session_id:value.cse,sdk_session_id:value.sdk_session_id,query_id:value.query_id,model:value.model,query_sequence:value.query_sequence,query_at:value.query_at,result_event_id:value.result_event_id,result_sequence:value.result_sequence,stated_at:value.stated_at,
      cumulative_native_field:'total_cost_usd',cumulative_model_native_field:'modelUsage[*].costUSD',latest_result_native_field:'model_usage_since_last_result[*].costUSD',cumulative_usd:value.cumulative_usd,latest_result_usd:value.latest_result_usd});
  }
  function fromLevel(value,model){
    if(!closed(value,LEVEL)||value.kind!==KIND||!tuple(value)||value.model!==model)return null;
    var report=normalize(value.report);if(!report)return null;
    return LEVEL.filter(function(k){return !['kind','report'].includes(k);}).every(function(k){return report[k]===value[k];})?report:null;
  }
  function format(raw,nowMs){var r=normalize(raw,nowMs);if(!r)return '';
    var usd=function(v){return v>0&&v<0.0001?'<$0.0001':'$'+v.toFixed(4);};
    return 'Claude reported list cost: SDK cumulative '+usd(r.cumulative_usd)+' · latest result '+usd(r.latest_result_usd)
      +' · SDK interval and billing account unverified (native result '+r.stated_at+')';
  }
  // Protected exports map only the typed locations of these reports (the Cloud lane's levels and served rows and the
  // CIC native history, lib/signal_session/claude_cloud_query_usage_recording.js; the browser route's served rows,
  // lib/signal_session/claude_code_browser_cost_recording.js) and refuse every other declaration. Detect
  // declarations of any source, including nested serialized Unicode forms, without treating ordinary prose as a
  // role or executing accessors/Proxies. A bound Cowork /chat page's served session cost (source
  // claude-cowork-browser-sdk-session-cost, lib/browser_cowork_displayed_items.js) is the same SDK result's money under
  // its own shape: its served rows are its typed location (lib/signal_session/claude_cowork_browser_cost_recording.js).
  function reportSource(x){var n=typeof x==='string'?x.replace(/[_-]/g,'').toLowerCase():'';
    return n.startsWith('claudecloudsdkreportedlistcost')||n.startsWith('claudecicsdkreportedlistcost')||n.startsWith('claudecodebrowsersdkreportedlistcost')
      ||n.startsWith('claudecoworkbrowsersdksessioncost')||n.startsWith('claudecoworkdesktopsdksessioncost');}
  function candidate(input){var queue=[input],seen=new WeakSet(),strings=new Set();while(queue.length){var v=queue.pop();
    if(typeof v==='string'){
      if(strings.has(v)||!/^\s*[\[{\"]/.test(v)||!(/code[_-]?query[_-]?result|claude[_-]?reported[_-]?cost|claude[_-]?(?:cloud|cic|code[_-]?browser)[_-]?sdk[_-]?reported[_-]?list[_-]?cost|claude[_-]?cloud[_-]?sdk[_-]?result[_-]?tokens|claude[_-]?cowork[_-]?(?:browser|desktop)[_-]?sdk[_-]?session[_-]?cost|desktop[_-]?result[_-]?cost/i.test(v)||/\\u[0-9a-f]{4}/i.test(v)))continue;
      strings.add(v);try{queue.push(JSON.parse(v));}catch(_){}continue;
    }
    if(!v||typeof v!=='object'||isProxy&&isProxy(v)||seen.has(v))continue;seen.add(v);
    var ds=Object.getOwnPropertyDescriptors(v);for(var k of Reflect.ownKeys(ds)){if(typeof k!=='string')continue;var d=ds[k],name=k.replace(/[_-]/g,'').toLowerCase();
      if(name==='claudereportedcost'||name==='desktopresultcost')return true;if(!Object.hasOwn(d,'value'))continue;var x=d.value;
      if(name==='kind'&&typeof x==='string'&&/^codequeryresult(?:tokens|cost)/.test(x.replace(/[_-]/g,'').toLowerCase()))return true;
      if(name==='source'&&reportSource(x))return true;
      if(name==='turntokensource'&&x===DESKTOP_TURN_TOKEN_SOURCE)return true;
      if(x&&typeof x==='object'||typeof x==='string')queue.push(x);
    }
  }return false;}
  return {SOURCE:SOURCE,CIC_SOURCE:CIC_SOURCE,fromCic:fromCic,BROWSER_SOURCE:BROWSER_SOURCE,BROWSER_MAX_USD:BROWSER_MAX_USD,DESKTOP_TURN_TOKEN_SOURCE:DESKTOP_TURN_TOKEN_SOURCE,desktopModel:desktopModel,KIND:KIND,TOKEN_KIND:TOKEN,DIRECT_TOKEN_KIND:DIRECT_TOKEN,normalize:normalize,level:level,fromLevel:fromLevel,format:format,candidate:candidate,reportSource:reportSource};
});
