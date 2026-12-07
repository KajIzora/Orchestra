'use strict';

// One frozen native browser observation. Callback acknowledgements are not
// stdout, and the late TaskStop error is not evidence of supervision.
const crypto = require('node:crypto');
const { invalidAttribution, projectEvent, cleanResponseWitness } = require('../extensions/chat-watch/cowork-watch-signals');
const SCENARIO = 'native-background-checkin-browser';
const SOURCE_PINS = Object.freeze({
  'resume-cowork-spa-a-http-0.json': '129e81604c44363d6f235c2390d97f925c530807f1409161e7b233efadfd4228',
  'resume-cowork-spa-a-network.json': '7650c12b38ff9be6d4517d032eb6a516af336eb2252b2baca4807be40dd984df',
  'resume-cowork-background-arm.json': '3fd32f2caafc6f8a76c5ef9f92629f9d2c9ac5b66d877b5362554043c3f155ce',
  'resume-cowork-background-send-bounds.json': '12bdec664aaaa7d15eda87232340d95a4a9b43aaa381dcd8ccc40e3b8425765c',
  'resume-cowork-background-flags.json': '1b6314647d72b7475b66a84e66f9a7f05978828514baf9b7485c7a58d9b7784d',
  'resume-cowork-background-source-final.json': '4d8fbef340647fb7d51427020fd9e2f9208e1c09f125a0a229799d2aff8fb755',
  'resume-cowork-background-stop.json': '37f69e5b0853b7f8311098899171e8d1d79a78de0156ba6f7198da479076f0ed',
  'resume-cowork-background-wakeup-admission-2.json': 'ac29217922ff9eb87b9163e4cf47ef738a3d8380e780b96a54363038ecb5bc77',
  'resume-cowork-background-handback-rows.json': '1355b68b5e1407a4b1fcfe8e548a8ef7b9b4fd04903b987acf833528d5f56916',
  'resume-cowork-background-rows-final.json': 'ea13b8ad39023fa73d33f0178b048978e4f79fbb67853d8b602c6fae549f5d0c',
  'resume-cowork-background-before.txt': '206f7c00062b888132a0cfb190ca3d4c8c4226f9061039bd07ee68bf02c3a35c',
  'resume-cowork-background-sent.txt': '1312f084b3ba7c9bd1b553d52422e2e2133e79defa608ca29f9febd6d53c1717',
  'resume-cowork-background-final-full.txt': '061f9e4010f15a4b48ae0b08b515591897af3989a4bb91dddfc65675673761a8',
  'resume-cowork-background-tools.txt': '652865c0aac564fbf6f02c38452de6dc5c6caa3a112f81dc13424e0c345a537d',
  'resume-cowork-background-monitor-card.txt': '4a24eaf17a08442731d15f362cdf997409708d73f4b5a4e965c54e764e65bc06',
  'resume-cowork-background-schedule-card.txt': '95514f32dd786679c9670d07db0fc74bdf2cf8bf8f3d9fe0b9cf6b5ecdb399f6',
  'resume-cowork-background-read-tools.txt': '04e394d9145701580a2f66b928d4eaaf425cd3fdb394e304b3b3d97c87d9c5ab',
  'resume-cowork-background-read-card.txt': 'a3040a334c0c46e178d31161295118fedc344bb4eaf5fd99211fe76e0a169a3c',
  'resume-cowork-background-stop-tools.txt': '73a52bcc70762033f1f0c8467fe4befe93fc45fa6a80a4b069ac084ec98e0e78',
  'resume-cowork-background-taskstop-card.txt': 'fc04e898c7ceb2f17bce8e1d843d3c2ae369884c21057e04ed8147e8bdead4d0',
  'resume-cowork-supervision-arm.json': '5df7178aa8e0691525e5b8c074f45907d32fb61ca4ecc28ed1a7f5e4c648a452',
  'resume-cowork-supervision-send-bounds.json': '8ad41c9ac57aded24a3e34fd38b6e665e9f0ec2d42d5b84d3bfcf0a085738755',
  'resume-cowork-supervision-flags.json': '1b6314647d72b7475b66a84e66f9a7f05978828514baf9b7485c7a58d9b7784d',
  'resume-cowork-supervision-source-final.json': '84c055c3beec9616bb749937d1e3f0d44b9cc24f584183bd49faeb4eba29107b',
  'resume-cowork-supervision-arm-stop.json': '3492c58e3c7b8f416c32bd2b7eb187fd6fa596f6778d47f5d0d3a2ea294214e9',
  'resume-cowork-supervision-rows-final.json': '49da5cb54d927c84037e59007dc3e3fb1d9d90cfafc7f3834a5901833f88a78c',
  'resume-cowork-supervision-usage-fresh.json': '772b4162fc73368ff20947af823ae4d8237215a4a3af8a33e9ffe094c67dcb5f',
  'resume-cowork-supervision-before.txt': 'b52186970bc06de34e116fe66829a6e99166f2d8f3715b6d260dd0d7bf87176d',
  'resume-cowork-supervision-sent.txt': '62e53eac8826a974b8ad5065517ee3078c84a1ac556663a08529adf1c27f1323',
  'resume-cowork-supervision-final-full.txt': 'e9603d9d1535f3aa2f99298f7c64632e6e4bf9ecaf8123a0ede748bf41ad61d0',
  'resume-cowork-supervision-tools.txt': 'de999a146f6145a83c29c35cb3c30ad0f367880caf3c5a750be304086f76c0fa',
  'resume-cowork-supervision-monitor-card.txt': 'f9cb7e54ce74fe5c416eda1274051c904c4c9a2b957c9ff87495df105c2d6052',
  'resume-cowork-supervision-stop-card.txt': 'b10f20e0b673aca47f5581e4c91bd7c6be4000328dbdd368fdbfc8067dfe4af9',
});
const SOURCE_NAMES = Object.freeze(Object.keys(SOURCE_PINS));
const SHA = /^[a-f0-9]{64}$/, ID = /^[A-Za-z0-9_.:-]{1,200}$/, CID = /^cse_[A-Za-z0-9]{1,160}$/;
const TITLE = 'P25 disposable cloud cowork - Claude';
const COMMAND = 'echo P25-BROWSER-MONITOR-LINE1; sleep 45; echo P25-BROWSER-MONITOR-LINE2; sleep 90; echo P25-BROWSER-MONITOR-LINE3';
const DESCRIPTION = 'P25 disposable bounded background/check-in test';
const SELECTED = [833,835,837,840,841,843,844,845,850,852,854,857,860,861,862,864,867,869,870,871,872,873,877,878,883];
const KINDS = ['query','init','monitor','task_started','launch_ack','send_later','schedule_result','task_input',
  'human_terminal','callback_init','assistant_ack','callback_terminal','task_updated','task_notification',
  'callback_init','assistant_ack','callback_terminal','queued_notification','wake_init','wake_requesting',
  'read_notifications','notification_result','task_stop','no_task_result','wake_terminal'];
const GAPS = ['metadata_omits_queued_notification_and_progress_body','callback_line2_line3_inputs_not_retained',
  'http_window_not_whole_history','checkin_after_natural_task_completion'];
const fail = s => { throw new Error(`Cowork browser background refusal: ${s}`); };
const hash = x => crypto.createHash('sha256').update(x).digest('hex');
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
const exact = (x,keys) => x && typeof x === 'object' && !Array.isArray(x) && same(Object.keys(x).sort(), [...keys].sort());
const one = (xs,s) => { if (xs.length !== 1) fail(`one ${s} required`); return xs[0]; };
const manifestDigest = p => hash(SOURCE_NAMES.map(n => `${n}\0${p[n]}\0`).join(''));
function consumedSourceDigest(files) {
  if (!exact(files,SOURCE_NAMES) || SOURCE_NAMES.some(n => !Buffer.isBuffer(files[n]))) fail('exact source byte set required');
  const h=crypto.createHash('sha256'); for (const n of SOURCE_NAMES) h.update(n).update('\0').update(files[n]).update('\0'); return h.digest('hex');
}
function attributed(e,sdk,query,requireSDK=true) {
  const p=e.payload;
  if (!p || invalidAttribution(e) || invalidAttribution(p) || e.event_id !== p.uuid || e.event_type !== p.type
    || requireSDK && p.session_id !== sdk) fail('native event role/UUID/SDK/refusal');
  const expected={session_id:sdk,user_message_uuid:query,user_message_uuids:[query],parent_tool_use_id:null,uuid:e.event_id};
  for(const layer of [p,p.patch,p.notification,p.origin].filter(v=>v!==undefined)) {
    if (!layer || typeof layer!=='object' || Array.isArray(layer) || invalidAttribution(layer)) fail('invalid nested attribution');
    for(const[k,v]of Object.entries(expected)) if(Object.hasOwn(layer,k)&&!same(layer[k],v)) fail('foreign native attribution');
  }
  if(p.patch) for(const k of ['type','subtype','source','status','task_id','tool_use_id','task_type','is_backgrounded'])
    if(Object.hasOwn(p.patch,k)&&Object.hasOwn(p,k)&&!same(p.patch[k],p[k])) fail('native patch conflict');
  if(p.patch && ((Object.hasOwn(p.patch,'type')&&p.patch.type!==p.type)||(Object.hasOwn(p.patch,'subtype')&&p.patch.subtype!==p.subtype)
    ||(Object.hasOwn(p.patch,'source')&&p.patch.source!==e.source))) fail('native patch structural role');
  if(p.message?.role !== undefined && p.message.role!==p.type) fail('native message role');
  if(p.type==='assistant' && p.message?.model!==undefined && p.message.model!=='claude-sonnet-5') fail('native assistant model');
}
function origin(p,kind,producer) {
  const keys=producer?['kind','producer']:['kind'];
  if(!exact(p.origin,keys)||p.origin.kind!==kind||producer&&p.origin.producer!==producer
    ||Object.hasOwn(p,'terminal_origin')&&p.terminal_origin!==kind) fail('native origin discriminator');
}
function tool(e,name) {
  if(e.payload.type!=='assistant'||e.payload.parent_tool_use_id!==null||!Array.isArray(e.payload.message?.content))fail('root tool dispatch');
  const b=one(e.payload.message.content.filter(x=>x.type==='tool_use'),'tool block');
  if(b.name!==name||!ID.test(b.id||'')||invalidAttribution(b)||!b.input||typeof b.input!=='object'||Array.isArray(b.input))fail('native tool identity/input');
  if(e.payload.wire_tool_inputs && (!exact(e.payload.wire_tool_inputs,[b.id])||!same(e.payload.wire_tool_inputs[b.id],b.input)))fail('wire input conflict');
  return b;
}
function result(e,id,error=false) {
  if(e.payload.type!=='user'||e.payload.parent_tool_use_id!==null)fail('root tool result owner');
  const b=one((e.payload.message?.content||[]).filter(x=>x.type==='tool_result'),'result block');
  if(b.tool_use_id!==id||invalidAttribution(b)||(error?b.is_error!==true:b.is_error!==undefined&&b.is_error!==false))fail('native tool result/error');
  return b;
}
function terminal(e,kind,producer) {
  const p=e.payload; origin(p,kind,producer);
  if(p.type!=='result'||p.subtype!=='success'||p.terminal_reason!=='completed'||p.stop_reason!=='end_turn'||p.is_error!==false)fail('native terminal');
}
function sourceProof(json) {
  const send=json('resume-cowork-background-send-bounds.json'), arm=json('resume-cowork-background-arm.json');
  if(!exact(send,['send_at_ms','tab_id','browser_id','conversation_id','model','effort','permission_mode','prompt','maximum_job_ms','one_shot'])
    ||!CID.test(send.conversation_id||'')||!Number.isSafeInteger(send.tab_id)||!Number.isSafeInteger(send.send_at_ms)||!ID.test(send.browser_id||'')
    ||send.model!=='Sonnet 5'||send.effort!=='Low'||send.permission_mode!=='Manual'||send.maximum_job_ms!==150000||send.one_shot!==true
    ||typeof send.prompt!=='string'||!send.prompt.startsWith('Please run one bounded background/check-in test in this disposable task, staying on Sonnet 5 Low. '))fail('bounded native send');
  if(!exact(arm,['ok','arm'])||arm.ok!==true||!exact(arm.arm,['surface','conversation_id','body_opt_in','armed_at_ms','expires_at_ms'])
    ||arm.arm.surface!=='cowork'||arm.arm.conversation_id!==send.conversation_id||arm.arm.body_opt_in!==false
    ||!Number.isSafeInteger(arm.arm.armed_at_ms)||!Number.isSafeInteger(arm.arm.expires_at_ms)||arm.arm.armed_at_ms>send.send_at_ms)fail('metadata arm');
  const flags=json('resume-cowork-background-flags.json'), f=one((flags.snapshots||[]).filter(x=>x.profile==='Profile 6'),'profile flags').flags;
  if(flags.ok!==true||flags.eligible_profile!=='Profile 6'||f.taskAppChatWatchApiBase!=='http://127.0.0.1:47823'
    ||f.taskAppChatWatchStreamBody!==false||f.taskAppChatWatchSendPromptPreviews!==false||f.taskAppChatWatchDriver!==false
    ||f.taskAppChatWatchStreamSignals!==true||f.taskAppChatWatchDevOnly!==true)fail('private observer configuration');
  const history=json('resume-cowork-spa-a-http-0.json');
  if(!exact(history,['data','next_cursor','resume_cursor'])||!Array.isArray(history.data)||history.data.length!==100
    ||history.next_cursor!=='785'||history.resume_cursor!=='785')fail('native bounded history window');
  const ids=new Set();for(const[i,e]of history.data.entries()) {
    if(e.sequence_num!==String(884-i)||!ID.test(e.event_id||'')||ids.has(e.event_id)||!Number.isFinite(Date.parse(e.created_at)))fail('contiguous descending history');ids.add(e.event_id);
  }
  const events=[...history.data].reverse().filter(e=>+e.sequence_num>=833), at=n=>one(events.filter(e=>+e.sequence_num===n),'selected native sequence');
  const query=at(833),sdk=at(835).payload.session_id;
  if(query.source!=='client'||query.payload.type!=='user'||Object.hasOwn(query.payload,'shouldQuery')&&query.payload.shouldQuery!==true||query.payload.session_id!==send.conversation_id
    ||query.payload.client_platform!=='web_claude_ai'||query.payload.parent_tool_use_id!==null||query.payload.message?.content!==send.prompt
    ||Date.parse(query.created_at)<send.send_at_ms||Date.parse(query.created_at)-send.send_at_ms>5000||!ID.test(sdk||''))fail('fresh native query');
  for(const e of events) {
    if(!['worker','client'].includes(e.source)||e.source!==(e===query||+e.sequence_num===869?'client':'worker'))fail('native producer role');
    attributed(e,e===query?send.conversation_id:sdk,query.event_id,e.source==='worker'&&e.payload.type!=='control_response');
    if(Date.parse(e.created_at)>arm.arm.expires_at_ms||Date.parse(e.created_at)<Date.parse(query.created_at))fail('current source clock scope');
  }
  for(const n of [835,852,862,870])if(at(n).payload.type!=='system'||at(n).payload.subtype!=='init'||at(n).payload.model!=='claude-sonnet-5'
    ||at(n).payload.claude_code_version!=='2.1.285'||at(n).payload.permissionMode!=='default')fail('native SDK init');
  const mon=tool(at(837),'Monitor'), schedule=tool(at(843),'mcp__claude-code-remote__send_later'), read=tool(at(872),'ReadNotifications'), stop=tool(at(877),'TaskStop');
  const allTools=events.flatMap(e=>Array.isArray(e.payload.message?.content)?e.payload.message.content.filter(b=>b.type==='tool_use').map(b=>({e,b})):[]);
  if(allTools.length!==4||!same(allTools.map(t=>+t.e.sequence_num),[837,843,872,877])
    ||events.filter(e=>e.payload.subtype==='task_started').length!==1||events.filter(e=>e.payload.type==='queued_notification').length!==1)fail('one bounded native job/schedule, no extra tool action');
  if(new Set([mon.id,schedule.id,read.id,stop.id]).size!==4||!exact(mon.input,['command','description','timeout_ms'])||mon.input.command!==COMMAND
    ||mon.input.description!==DESCRIPTION||mon.input.timeout_ms!==150000||at(837).payload.user_message_uuid!==query.event_id
    ||!same(at(837).payload.user_message_uuids,[query.event_id]))fail('finite owned Monitor');
  const start=at(840),task=start.payload.task_id;if(!ID.test(task||''))fail('native task ID');
  for(const n of [840,860,861])for(const p of [at(n).payload,at(n).payload.patch].filter(Boolean)) {
    if(n!==860&&Object.hasOwn(at(n).payload,'patch'))fail('unsupported task patch');
    for(const[k,v]of Object.entries({task_id:task,tool_use_id:mon.id,task_type:'local_bash',is_backgrounded:true}))if(Object.hasOwn(p,k)&&p[k]!==v)fail('native task invariant');
    if(Object.hasOwn(p,'status')&&p.status!==(n===840?'running':'completed'))fail('native task lifecycle');
  }
  if(start.payload.tool_use_id!==mon.id||start.payload.task_type!=='local_bash'||start.payload.is_backgrounded!==true
    ||at(860).payload.patch?.status!=='completed'||at(861).payload.status!=='completed'||at(861).payload.tool_use_id!==mon.id)fail('native task transition');
  result(at(841),mon.id);if(!exact(at(841).payload.tool_use_result,['persistent','taskId','timeoutMs'])||at(841).payload.tool_use_result.persistent!==false
    ||at(841).payload.tool_use_result.taskId!==task||at(841).payload.tool_use_result.timeoutMs!==150000)fail('native Monitor launch acknowledgment');
  if(!exact(schedule.input,['delay_minutes','initiation','message'])||schedule.input.delay_minutes!==1||schedule.input.initiation!=='human_request'
    ||typeof schedule.input.message!=='string'||!schedule.input.message.startsWith(`P25-BROWSER-CHECKIN-WAKE: The native Monitor task ID from this test is ${task}. `))fail('one-shot owned schedule');
  const sr=result(at(844),schedule.id);if(!Array.isArray(sr.content)||sr.content.length!==1||sr.content[0].type!=='text'
    ||!same(at(844).payload.tool_use_result,sr.content))fail('native schedule result copies');
  const scheduled=JSON.parse(sr.content[0].text);if(!exact(scheduled,['fire_at','now','trigger_id'])||!ID.test(scheduled.trigger_id||'')
    ||!Number.isFinite(Date.parse(scheduled.now))||Date.parse(scheduled.fire_at)<=Date.parse(scheduled.now))fail('actual server schedule');
  const input=at(845);origin(input.payload,'task-notification','session-task');
  if(input.payload.message?.content!==`<task-notification>\n<task-id>${task}</task-id>\n<summary>Monitor event: "${DESCRIPTION}"</summary>\n<event>P25-BROWSER-MONITOR-LINE1</event>\n</task-notification>`)fail('typed native task input');
  terminal(at(850),'human');if(at(850).payload.user_message_uuid!==query.event_id||!same(at(850).payload.user_message_uuids,[query.event_id]))fail('human completion query');
  for(const n of [857,867])terminal(at(n),'task-notification','session-task');terminal(at(883),'task-notification');
  for(const n of [857,867,883])if(Object.hasOwn(at(n).payload,'user_message_uuid')||Object.hasOwn(at(n).payload,'user_message_uuids'))fail('callback query IDs are not human ownership');
  for(const [n,line]of [[854,2],[864,3]])if(at(n).payload.type!=='assistant'||!Array.isArray(at(n).payload.message?.content)
    ||at(n).payload.message.content.length!==1||at(n).payload.message.content[0].type!=='text'
    ||!at(n).payload.message.content[0].text.startsWith(`P25-BROWSER-MONITOR-LINE${line} received`))fail('native assistant acknowledgement');
  const queued=at(869).payload.notification;if(!exact(queued,['content','fire_reason','notification_id','origin','priority','queued_at'])
    ||queued.fire_reason!=='scheduled'||queued.origin!=='trigger_fire'||queued.priority!=='next'||!ID.test(queued.notification_id||'')
    ||!queued.content.startsWith(schedule.input.message+'\n<system-reminder>')||!queued.content.endsWith(`(trigger_id: ${scheduled.trigger_id}).</system-reminder>`)
    ||!Number.isFinite(Date.parse(queued.queued_at))||Date.parse(queued.queued_at)<Date.parse(scheduled.fire_at))fail('actual queued trigger');
  // The native queue timestamp is seconds precision while durable event/read
  // receipts contain fractional seconds. Bind those clocks without grading
  // trigger latency or permitting a repinned timestamp after its own receipt.
  const queuedAt=Date.parse(queued.queued_at),queueReceipt=Date.parse(at(869).created_at),readReceipt=Date.parse(at(873).created_at);
  if(!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(queued.queued_at)
    ||queuedAt>queueReceipt||queueReceipt-queuedAt>=1000||queueReceipt>readReceipt||queuedAt>readReceipt)fail('native queue/read clock qualification');
  if(at(871).payload.type!=='system'||at(871).payload.subtype!=='status'||at(871).payload.status!=='requesting'||!exact(read.input,[]))fail('native wake request/read');
  const rr=result(at(873),read.id),nr=at(873).payload.tool_use_result;
  if(!exact(nr,['notifications','remaining'])||nr.remaining!==0||!Array.isArray(nr.notifications)||nr.notifications.length!==1
    ||!same(nr.notifications[0],{content:queued.content,notification_id:queued.notification_id,origin:queued.origin,queued_at:queued.queued_at}))fail('native read exact queue/result');
  const frame=`--- Notification 1 of 1 · id: ${queued.notification_id} · origin: scheduled trigger (the stored prompt of a routine or task on this account) · queued at: ${queued.queued_at} ---\n`;
  if(typeof rr.content!=='string'||!rr.content.startsWith('[SYSTEM NOTIFICATION - NOT USER INPUT]\n')||rr.content.split('Exactly 1 notification was queued for this session, listed oldest first.').length!==2
    ||rr.content.indexOf(frame)!==rr.content.lastIndexOf(frame)||!rr.content.endsWith(frame+queued.content+'\n\n0 notifications remain queued.')
    ||rr.content.slice(0,rr.content.indexOf(frame)).split('\n').some(l=>/^--- Notification \d|^Exactly \d+ notifications?/.test(l)&&!l.startsWith('Exactly 1 notification was queued')))fail('native one outer notification frame');
  if(!exact(stop.input,['task_id'])||stop.input.task_id!==task)fail('targeted TaskStop');
  const stopped=result(at(878),stop.id,true);if(stopped.content!==`<tool_use_error>No task found with ID: ${task}</tool_use_error>`
    ||at(878).payload.tool_use_result!==`Error: No task found with ID: ${task}`)fail('actual no-task result');
  const taskTimes=[840,850,860,861,869,872,873,877,878,883].map(n=>Date.parse(at(n).created_at));
  if(taskTimes.some((t,i)=>i&&t<taskTimes[i-1]))fail('native lifecycle clock order');
  const admission=json('resume-cowork-background-wakeup-admission-2.json');if(admission.decision!=='ok'||admission.state!=='ok'||admission.stop_percent!==95
    ||admission.model!=='claude-sonnet-5'||admission.reading?.source!=='keychain'||admission.reading.fresh!==true||admission.reading.fetched_at<=send.send_at_ms
    ||admission.reading.fetched_at>=Date.parse(queued.queued_at)||!Array.isArray(admission.buckets)
    ||admission.buckets.filter(b=>b.applicable).some(b=>!Number.isFinite(b.percent)||b.percent>=95))fail('fresh admission preceding automatic wake');
  const network=json('resume-cowork-spa-a-network.json'),url=`https://claude.ai/v1/code/sessions/${send.conversation_id}/events?limit=100`;
  const req=one((network.events||[]).filter(e=>e.method==='Network.requestWillBeSent'&&e.params?.request?.url===url),'exact GET'),res=one((network.events||[]).filter(e=>e.method==='Network.responseReceived'&&e.params?.response?.url===url),'exact response');
  if(req.params.request.method!=='GET'||req.params.requestId!==res.params.requestId||req.source?.tabId!==res.source?.tabId
    ||req.source.tabId===send.tab_id||req.source.tabId!==one((json('resume-cowork-background-rows-final.json').items||[]).filter(r=>r.surface==='cowork'&&r.title==='P25 Cowork parallel root - Claude'),'owned SPA read tab').tab_id
    ||req.params.documentURL!==`https://claude.ai/cowork/${send.conversation_id}`||req.params.frameId!==res.params.frameId||req.params.loaderId!==res.params.loaderId
    ||req.params.request.headers?.['anthropic-client-platform']!=='web_claude_ai'||res.params.response.status!==200||req.params.timestamp>=res.params.timestamp)fail('native other-tab SPA GET/status');
  const finished=one((network.events||[]).filter(e=>e.method==='Network.loadingFinished'&&e.params?.requestId===req.params.requestId),'bounded GET loadingFinished');
  if(finished.source?.tabId!==req.source.tabId||!(req.sequence<res.sequence&&res.sequence<finished.sequence)||!Number.isFinite(finished.params.encodedDataLength))fail('bounded GET completion witness');
  const log=json('resume-cowork-background-source-final.json');if(!same(log.arm,arm.arm)||!Array.isArray(log.envelopes)||log.envelopes.length!==61)fail('retained metadata source');
  let previous=-Infinity;const projected=new Map();
  for(const row of log.envelopes) {
    const b=row.body,stamp=Date.parse(row.serverTimestamp);if(invalidAttribution(row)||invalidAttribution(b)||!Number.isFinite(stamp)||stamp<=previous
      ||stamp<arm.arm.armed_at_ms||stamp>arm.arm.expires_at_ms||row.surface!=='cowork'||!same(row.conversation_ids,[send.conversation_id])
      ||b?.session_id!==send.conversation_id||b.tab_id!==send.tab_id||b.provider!=='claude'||b.url!==`https://claude.ai/cowork/${send.conversation_id}`||!Array.isArray(b.events))fail('metadata envelope ownership/clock');
    previous=stamp;if(b.events.length){const w=cleanResponseWitness(b.response_witness);if(!w||w.invalid_queries||w.incomplete_source||w.through_sequence===null||b.events.some(e=>BigInt(e.sequence_num)>BigInt(w.through_sequence))||w.other_query_at!==null&&w.other_query_at>=send.send_at_ms
      ||b.event_source!==`https://claude.ai/v1/code/sessions/${send.conversation_id}/events${b.history?'':'/stream'}`)fail('metadata endpoint witness');}
    for(const e of b.events)if(+e.sequence_num>=833){const raw=at(+e.sequence_num),expected=projectEvent(raw);
      // This byte-pinned recording predates the additive notification whitelist.
      // Authenticate its historical projection, without inventing the producer
      // absence/read-receipt witnesses that only fresh packets can retain.
      if(expected){
        delete expected.payload.terminal_origin_producer;
        for(const block of expected.payload.message?.content||[])delete block.notification_receipt;
      }
      if(!expected||!same(e.payload,expected.payload)||['sequence_num','event_id','event_type','source','created_at'].some(k=>e[k]!==raw[k])||invalidAttribution(e))fail('overlapping HTTP/metadata structural attribution');
      if(projected.has(e.sequence_num)&&!same(projected.get(e.sequence_num),e))fail('metadata duplicate conflict');projected.set(e.sequence_num,e);}
  }
  if(SELECTED.filter(n=>![869,871].includes(n)).some(n=>!projected.has(String(n)))||projected.has('869'))fail('selected metadata source gap contract');
  const closed=json('resume-cowork-background-stop.json');if(closed.status!==200||closed.result?.ok!==true||closed.result.discarded!==61
    ||closed.at_ms<=Date.parse(at(883).created_at)||closed.at_ms>arm.arm.expires_at_ms)fail('metadata arm closed');
  return{send,sdk,query,task,mon,schedule,read,stop,scheduled,queued,at};
}
function ax(text,diff=false) {
  const rows=[],stack=[],seen=new Set();
  for(const line of text.split('\n')) {
    const m=/^([+~]?)(\t*)(\d+) (.*)$/.exec(line);if(!m)continue;
    if(!diff&&m[1]||seen.has(m[3]))fail('native AX duplicate/diff');seen.add(m[3]);
    const depth=m[2].length;while(stack.length&&rows[stack.at(-1)].depth>=depth)stack.pop();
    const role=/^(AXWebArea|pop up button|container|button|heading|text entry area|text)(?: |$)(.*)$/.exec(m[4]);
    const raw=role?.[2]||m[4],value=raw.replace(/^\([^)]*\) /,'').replace(/^Description: /,'').replace(/, ID:.*$/,'').replace(/, Secondary Actions:.*$/,'');
    rows.push({id:m[3],depth,parent:stack.at(-1)??null,role:role?.[1]||'other',raw,value,op:m[1]});stack.push(rows.length-1);
  }return rows;
}
function end(rows,i){let e=i+1;while(e<rows.length&&rows[e].depth>rows[i].depth)e++;return e;}
function node(rows,role,value){return one(rows.map((r,i)=>({...r,i})).filter(r=>r.role===role&&r.value===value),`native AX ${role}`);}
const within=(rows,n,p)=>n.i>p.i&&n.i<end(rows,p.i);
const normalized=s=>s.replace(/\s+/gu,'');
function uiProof(files,p) {
  const text=s=>files[`resume-cowork-background-${s}.txt`].toString('utf8');
  const header=t=>{if(!t.startsWith(`Browser tab: ${p.send.tab_id}, Title: "${TITLE}", URL: "https://claude.ai/cowork/${p.send.conversation_id}".\n`))fail('owned UI route/tab/title');};
  const full=(s,max)=>{const t=text(s);header(t);if(t.includes('The following is a diff'))fail('native full AX');const rows=ax(t),root=node(rows,'AXWebArea',`${TITLE}, URL: claude.ai/cowork/${p.send.conversation_id}`);
    if(root.i!==0||root.depth!==0||end(rows,0)!==rows.length||rows.filter(r=>r.role==='AXWebArea').length!==1)fail('one owned AX root');
    const chat=node(rows,'container','Chat messages');const messages=rows.map((r,i)=>({...r,i})).filter(r=>r.role==='container'&&/^Message \d+ of \d+$/.test(r.value));
    if(messages.length!==max||messages.some((r,i)=>r.value!==`Message ${i+1} of ${max}`||!within(rows,r,chat)||r.depth!==messages[0].depth||r.parent!==messages[0].parent)
      ||end(rows,messages.at(-1).i)!==end(rows,chat.i))fail('native current turn ancestry/count');
    for(const v of ['Model: Sonnet 5 Low','Manual'])if(within(rows,node(rows,'pop up button',v),chat))fail('native model/mode controls');
    const connected=node(rows,'text','Claude Desktop (macOS), Connected');if(within(rows,connected,chat))fail('connected device control in transcript');
    if(rows.some(r=>r.role==='button'&&r.value==='Stop response'||r.role==='container'&&r.value==='Currently streaming message'))fail('full settled UI phase');
    return{rows,chat,messages};};
  const before=full('before',7),final=full('final-full',11),current=final.messages[7],response=final.messages[10];
  if(!within(final.rows,node(final.rows,'text',p.send.prompt),current)||!within(final.rows,node(final.rows,'text',`P25-BROWSER-BACKGROUND-HANDBACK — task ID: ${p.task}`),response))fail('current prompt/native handback UI');
  const known=new Map(final.rows.map(r=>[r.id,r]));
  const diff=s=>{const t=text(s);header(t);if(!t.includes('The following is a diff from the previous accessibility tree'))fail('native diff marker');
    const rows=ax(t,true);if(rows.some(r=>r.role==='AXWebArea'||r.depth<5||/^Message \d+/.test(r.value)||r.role==='heading'&&r.value.includes('You said:')))fail('foreign/new turn in native diff');
    for(const r of rows)if(r.op==='~'){const prev=known.get(r.id);if((!prev||prev.depth!==r.depth)&&!(r.role==='text'&&r.depth===10&&/^\d+ minutes ago$/.test(r.value)))fail('native changed node not tied to owned base');}
    return{t,rows};};
  const sent=text('sent');header(sent);if(!sent.includes('The following is a diff from the previous accessibility tree')||!/^Removed element IDs: 218-219$/m.test(sent))fail('native sent diff');
  const sr=ax(sent,true);if(sr.some(r=>r.role==='AXWebArea'||r.depth<5||r.role==='container'&&/^Message \d/.test(r.value)&&!/^Message [1-7] of 8$/.test(r.value)))fail('sent new/foreign turn');
  for(const r of sr.filter(r=>r.op==='~'&&r.role==='container')){const old=before.rows.find(x=>x.id===r.id);if(!old||old.depth!==r.depth||old.value.replace('of 7','of 8')!==r.value)fail('sent inherited transcript');}
  const streaming=node(sr,'container','Currently streaming message');if(streaming.depth!==before.messages[0].depth
    ||!within(sr,node(sr,'text',p.send.prompt),streaming))fail('sent owned current stream');
  node(sr,'button','Stop response');node(sr,'text','Claude is responding');
  const owner=(label,msg)=>{const n=node(final.rows,'button',label);if(!within(final.rows,n,final.messages[msg-1]))fail('current tool group owner');return n;};
  const managed=owner('Managed scheduled tasks, used a tool',9),readOwner=owner('Used a tool',11),stopOwner=owner('Updated tasks',11);
  const tools=diff('tools'),mg=node(tools.rows,'button',managed.value);if(mg.id!==managed.id||mg.depth!==managed.depth||!mg.raw.startsWith('(expanded)'))fail('Monitor schedule group anchor');
  const mon=node(tools.rows,'button','Monitor'),schedule=node(tools.rows,'button','Send later');
  if(mon.op!=='+'||schedule.op!=='+'||mon.depth!==mg.depth||schedule.depth!==mg.depth||mon.i!==mg.i+1||schedule.i!==mon.i+1)fail('grouped Monitor/schedule diff ancestry');
  tools.rows.forEach(r=>known.set(r.id,r));
  const detail=(name,control,expectedRequest,expectedResponse)=>{const d=diff(name),c=node(d.rows,'button',control.value);
    if(c.id!==control.id||c.depth!==control.depth||!c.raw.startsWith('(expanded)'))fail('same native detail control');
    const panel=one(d.rows.map((r,i)=>({...r,i})).filter(r=>r.role==='container'&&r.depth===c.depth),'owned details panel');
    if(panel.i!==c.i+1)fail('native detail panel position');
    const request=node(d.rows,'text','Request'),result=node(d.rows,'text','Response');
    if(!within(d.rows,request,panel)||!within(d.rows,result,panel)||request.parent!==result.parent||request.i>=result.i)fail('native request/result panel');
    const req=one(d.rows.filter((r,i)=>r.role==='text'&&i>request.i&&i<result.i),'native request text');
    const res=one(d.rows.filter((r,i)=>r.role==='text'&&i>result.i&&i<end(d.rows,panel.i)),'native result text');
    if(normalized(req.value)!==normalized(JSON.stringify(expectedRequest))||normalized(res.value)!==normalized(expectedResponse))fail('native details and HTTP copies differ');
    if(!d.t.endsWith(`The focused UI element is ${c.id} button (expanded) ${c.value}, Secondary Actions: Collapse`))fail('native detail focus');d.rows.forEach(r=>known.set(r.id,r));};
  detail('monitor-card',mon,p.mon.input,result(p.at(841),p.mon.id).content);
  detail('schedule-card',schedule,p.schedule.input,JSON.stringify(p.scheduled));
  const rd=diff('read-tools'),rc=node(rd.rows,'button',readOwner.value),read=node(rd.rows,'button','Read notifications');
  if(rc.id!==readOwner.id||rc.depth!==readOwner.depth||read.depth!==rc.depth||read.i!==rc.i+1)fail('native read control owner');rd.rows.forEach(r=>known.set(r.id,r));
  const expanded=diff('read-card'),readPanel=one(expanded.rows.map((r,i)=>({...r,i})).filter(r=>r.role==='container'&&r.depth===read.depth),'native read replacement panel');
  const readButton=node(expanded.rows,'button','Read notifications'),resLabel=node(expanded.rows,'text','Response');
  if(!new RegExp(`^Removed element IDs: ${read.id}$`,'m').test(expanded.t)||readPanel.op!=='+'||readButton.depth!==readPanel.depth+1||readButton.parent!==readPanel.i
    ||resLabel.parent!==readPanel.i||!readButton.raw.startsWith('(expanded)'))fail('owned read replacement ancestry');
  const readText=one(expanded.rows.filter((r,i)=>r.role==='text'&&i>resLabel.i&&i<end(expanded.rows,readPanel.i)),'native read body');
  if(normalized(readText.value)!==normalized(result(p.at(873),p.read.id).content)||!expanded.t.endsWith(`The focused UI element is ${readButton.id} button (expanded) Read notifications, Secondary Actions: Collapse`))fail('native one-notification UI/result copy');expanded.rows.forEach(r=>known.set(r.id,r));
  const sd=diff('stop-tools'),sc=node(sd.rows,'button',stopOwner.value),stop=node(sd.rows,'button','Stopping task');
  if(sc.id!==stopOwner.id||sc.depth!==stopOwner.depth||stop.depth!==sc.depth||stop.i!==sc.i+1)fail('native stop control owner');sd.rows.forEach(r=>known.set(r.id,r));
  const st=diff('taskstop-card'),panel=one(st.rows.map((r,i)=>({...r,i})).filter(r=>r.role==='container'&&r.id===stop.id),'native stop replacement panel'),button=node(st.rows,'button','Stopping task');
  // The native renderer replaces the exact collapsed button with a container.
  if(panel.id!==stop.id||panel.depth!==stop.depth||button.parent!==panel.i||button.depth!==panel.depth+1)fail('owned stop replacement ancestry');
  const request=node(st.rows,'text','Request'),error=node(st.rows,'text','Error');
  if(request.parent!==panel.i||error.parent!==panel.i||request.i>=error.i)fail('native stop request/error controls');
  const req=one(st.rows.filter((r,i)=>r.role==='text'&&i>request.i&&i<error.i),'stop request text'),err=one(st.rows.filter((r,i)=>r.role==='text'&&i>error.i&&i<end(st.rows,panel.i)),'stop error text');
  if(normalized(req.value)!==normalized(JSON.stringify(p.stop.input))||normalized(err.value)!==normalized(result(p.at(878),p.stop.id,true).content))fail('native NoTask detail copy');
  if(!st.t.endsWith(`The focused UI element is ${button.id} button (expanded) Stopping task, Secondary Actions: Collapse`))fail('native stop focus');
}
function apiProof(json,p) {
  const before=json('resume-cowork-background-handback-rows.json'),after=json('resume-cowork-background-rows-final.json');
  if(!Number.isSafeInteger(before.read_at_ms)||before.read_at_ms<=Date.parse(p.at(850).created_at)||before.read_at_ms>=Date.parse(p.at(860).created_at))fail('actual early API read scope');
  const rows=(packet,cid)=>one((packet.items||[]).filter(x=>x.surface==='cowork'&&x.conversation_id===cid),'native API root');
  const a=rows(before.response,p.send.conversation_id),b=rows(after,p.send.conversation_id);
  for(const r of [a,b])if(invalidAttribution(r)||r.provider!=='claude'||r.tab_id!==p.send.tab_id||r.url!==`https://claude.ai/cowork/${p.send.conversation_id}`
    ||r.native_turn_id!==p.query.event_id||r.native_turn_sequence!=='833'||r.native_terminal_event_id!==p.at(850).event_id||r.native_terminal_at!==p.at(850).created_at
    ||r.native_state!=='done'||r.source_available!==true||r.open_tool_count!==0||!same(r.pending_gates,[])||r.completion_signal!==true||r.generating!==false||r.needs_input!==false||r.cancel_signal!==false)fail('observed API root identity/phase');
  if(a.native_sequence!=='857'||b.native_sequence!=='883'||a.native_updated_at!==p.at(857).created_at||b.native_updated_at!==p.at(883).created_at)fail('API source sequence');
  const others=before.response.items.filter(x=>x.surface==='cowork'&&x.conversation_id!==p.send.conversation_id&&x.tab_id!==p.send.tab_id),other=one(others.filter(x=>x.title==='P25 Cowork parallel root - Claude'),'independent root'),final=rows(after,other.conversation_id);
  for(const r of [other,final])if(invalidAttribution(r)||r.native_state!=='done'||r.source_available!==true||r.open_tool_count!==0||!same(r.pending_gates,[]))fail('unrelated root state');
  if(final.native_turn_id!==other.native_turn_id||final.native_sequence!==other.native_sequence||final.tab_id!==other.tab_id)fail('independent root changed');
}
const STOP_SELECTED=[899,901,903,906,907,909,911,912,913,919];
const STOP_KINDS=['query','init','monitor','task_started','launch_ack','task_stop','task_updated','task_notification','stop_result','human_terminal'];
function supervisionProof(files,json,background) {
  const send=json('resume-cowork-supervision-send-bounds.json'),arm=json('resume-cowork-supervision-arm.json'),log=json('resume-cowork-supervision-source-final.json');
  if(!exact(send,['send_at_ms','tab_id','browser_id','conversation_id','model','effort','permission_mode','prompt','maximum_job_ms'])||send.tab_id!==background.send.tab_id
    ||send.conversation_id!==background.send.conversation_id||send.browser_id!==background.send.browser_id||send.model!=='Sonnet 5'||send.effort!=='Low'||send.permission_mode!=='Manual'
    ||send.maximum_job_ms!==60000||!Number.isSafeInteger(send.send_at_ms)||send.send_at_ms<=Date.parse(background.at(883).created_at)
    ||typeof send.prompt!=='string'||!send.prompt.startsWith('Please perform one immediate, finite supervision test in this disposable task on Sonnet 5 Low. '))fail('separate supervision send');
  if(!exact(arm,['ok','arm'])||arm.ok!==true||!exact(arm.arm,['surface','conversation_id','body_opt_in','armed_at_ms','expires_at_ms'])||arm.arm.surface!=='cowork'
    ||arm.arm.conversation_id!==send.conversation_id||arm.arm.body_opt_in!==false||!Number.isSafeInteger(arm.arm.armed_at_ms)||!Number.isSafeInteger(arm.arm.expires_at_ms)
    ||arm.arm.armed_at_ms>send.send_at_ms||!same(log.arm,arm.arm)||!Array.isArray(log.envelopes)||log.envelopes.length!==27)fail('separate supervision arm');
  const flags=json('resume-cowork-supervision-flags.json');if(!same(flags,json('resume-cowork-background-flags.json')))fail('supervision private observer flags');
  const events=new Map();let prior=-Infinity;
  for(const row of log.envelopes){const b=row.body,t=Date.parse(row.serverTimestamp);if(invalidAttribution(row)||invalidAttribution(b)||!Number.isFinite(t)||t<=prior||t<arm.arm.armed_at_ms||t>arm.arm.expires_at_ms
    ||row.surface!=='cowork'||!same(row.conversation_ids,[send.conversation_id])||b?.provider!=='claude'||b.tab_id!==send.tab_id||b.session_id!==send.conversation_id
    ||b.url!==`https://claude.ai/cowork/${send.conversation_id}`||!Array.isArray(b.events))fail('supervision envelope');prior=t;
    if(b.events.length){const w=cleanResponseWitness(b.response_witness);if(!w||w.invalid_queries||w.incomplete_source||w.through_sequence===null||b.events.some(e=>BigInt(e.sequence_num)>BigInt(w.through_sequence))||w.other_query_at!==null&&w.other_query_at>=send.send_at_ms
      ||b.event_source!==`https://claude.ai/v1/code/sessions/${send.conversation_id}/events${b.history?'':'/stream'}`)fail('supervision endpoint witness');}
    for(const e of b.events)if(+e.sequence_num>=899){if(events.has(e.sequence_num)&&!same(events.get(e.sequence_num),e))fail('supervision repeated identity');events.set(e.sequence_num,e);}
  }
  const at=n=>{const e=events.get(String(n));if(!e)fail('selected supervision event absent');return e;},query=at(899),sdk=at(901).payload.session_id;
  if(Object.hasOwn(query.payload,'shouldQuery')&&query.payload.shouldQuery!==true||query.payload.type!=='user'||query.payload.parent_tool_use_id!==null||query.payload.session_id!==send.conversation_id||query.source!=='client'
    ||Date.parse(query.created_at)<send.send_at_ms||Date.parse(query.created_at)-send.send_at_ms>5000||query.event_id===background.query.event_id||sdk!==background.sdk)fail('distinct current supervision query');
  const ids=new Set();for(const e of events.values()){if(ids.has(e.event_id)||!ID.test(e.event_id||'')||!Number.isFinite(Date.parse(e.created_at))||e.source!==(e===query?'client':'worker'))fail('supervision current event identity');ids.add(e.event_id);
    attributed(e,e===query?send.conversation_id:sdk,query.event_id,e.source==='worker'&&e.payload.type!=='control_response');
    if(Date.parse(e.created_at)<Date.parse(query.created_at)||Date.parse(e.created_at)>arm.arm.expires_at_ms)fail('supervision current clock');}
  if(at(901).payload.type!=='system'||at(901).payload.subtype!=='init'||at(901).stats?.model!=='claude-sonnet-5')fail('supervision SDK/model');
  const uses=[...events.values()].flatMap(e=>(e.payload.message?.content||[]).filter(b=>b.type==='tool_use').map(b=>({e,b})));
  if(uses.length!==2||uses[0].e!==at(903)||uses[1].e!==at(909)||uses[0].b.name!=='Monitor'||uses[1].b.name!=='TaskStop'
    ||uses.some(({e,b})=>e.payload.parent_tool_use_id!==null||!ID.test(b.id||'')||!exact(b,['type','id','name'])||invalidAttribution(b)))fail('one native Monitor and immediate stop');
  const mon=uses[0].b.id,stop=uses[1].b.id,task=at(906).payload.task_id;if(!ID.test(task||'')||task===background.task||mon===background.mon.id||stop===background.stop.id||mon===stop)fail('separate task/tool generation');
  if(at(903).payload.user_message_uuid!==query.event_id||!same(at(903).payload.user_message_uuids,[query.event_id]))fail('supervision Monitor query anchor');
  for(const n of [906,911,912]){const e=at(n),p=e.payload;if(p.type!=='system'||p.subtype!==({906:'task_started',911:'task_updated',912:'task_notification'})[n])fail('supervision task role');
    if(n!==911&&Object.hasOwn(p,'patch'))fail('unsupported supervision task patch');
    for(const v of [p,p.patch].filter(Boolean)){for(const[k,x]of Object.entries({task_id:task,tool_use_id:mon,task_type:'local_bash',is_backgrounded:true}))if(Object.hasOwn(v,k)&&v[k]!==x)fail('supervision task invariant');
      if(Object.hasOwn(v,'status')&&v.status!==({906:'running',911:'killed',912:'stopped'})[n])fail('supervision terminal status');}}
  if(at(906).payload.tool_use_id!==mon||at(906).payload.task_type!=='local_bash'||at(906).payload.is_backgrounded!==true||at(911).payload.status!=='killed'
    ||at(912).payload.status!=='stopped'||at(912).payload.tool_use_id!==mon)fail('native stopped task transition');
  result(at(907),mon);result(at(913),stop);const term=at(919).payload;
  if(term.type!=='result'||term.subtype!=='success'||term.terminal_reason!=='completed'||term.stop_reason!=='end_turn'||term.terminal_origin!=='human'||term.is_error!==false
    ||term.user_message_uuid!==query.event_id||!same(term.user_message_uuids,[query.event_id])||Object.hasOwn(term,'origin'))fail('current supervision root settles');
  const times=STOP_SELECTED.map(n=>Date.parse(at(n).created_at));if(times.some((t,i)=>i&&t<times[i-1]))fail('supervision native order');
  const admission=json('resume-cowork-supervision-usage-fresh.json');if(admission.decision!=='ok'||admission.model!=='claude-sonnet-5'||admission.reading?.source!=='keychain'
    ||admission.reading.fresh!==true||admission.reading.fetched_at>=send.send_at_ms||send.send_at_ms-admission.reading.fetched_at>120000
    ||!Array.isArray(admission.buckets)||admission.buckets.filter(b=>b.applicable).some(b=>!Number.isFinite(b.percent)||b.percent>=95))fail('supervision fresh native admission');
  const closed=json('resume-cowork-supervision-arm-stop.json');if(closed.status!==200||closed.result?.ok!==true||closed.result.discarded!==27
    ||closed.at_ms<=Date.parse(at(919).created_at)||closed.at_ms>arm.arm.expires_at_ms)fail('supervision arm closes');
  const row=one((json('resume-cowork-supervision-rows-final.json').items||[]).filter(r=>r.surface==='cowork'&&r.conversation_id===send.conversation_id),'supervision API root');
  if(invalidAttribution(row)||row.tab_id!==send.tab_id||row.provider!=='claude'||row.url!==`https://claude.ai/cowork/${send.conversation_id}`||row.native_turn_id!==query.event_id||row.native_turn_sequence!=='899'
    ||row.native_sequence!=='919'||row.native_terminal_event_id!==at(919).event_id||row.native_state!=='done'||row.source_available!==true||row.open_tool_count!==0||!same(row.pending_gates,[]))fail('supervision API current root');
  supervisionUI(files,send,task);
  return{query_id:query.event_id,worker_id:sdk,task_id:task,monitor_tool_id:mon,stop_tool_id:stop,source_scope:'metadata_and_native_tool_details_with_gaps',http_claim:false,
    ui_visible_messages:'before1-11_final9-15_current12',successful_stop_card_observed:true,proofs:STOP_SELECTED.map((n,i)=>{const e=at(n),p=e.payload,b=p.message?.content?.[0];
      return{kind:STOP_KINDS[i],sequence:n-898,event_sha256:hash(e.event_id),offset_ms:Date.parse(e.created_at)-times[0],source:e.source,type:p.type,subtype:p.subtype||null,
        sdk_ref:n===899?send.conversation_id:sdk,query_ref:[903,919].includes(n)?query.event_id:null,task_ref:[906,911,912].includes(n)?task:null,
        tool_ref:p.tool_use_id||b?.id||b?.tool_use_id||null,origin_kind:n===919?'human':null,origin_producer:null,status:p.status||null};})};
}
function supervisionUI(files,send,task) {
  const text=s=>files[`resume-cowork-supervision-${s}.txt`].toString('utf8'),header=t=>{if(!t.startsWith(`Browser tab: ${send.tab_id}, Title: "${TITLE}", URL: "https://claude.ai/cowork/${send.conversation_id}".\n`))fail('supervision owned UI route');};
  const full=(name,first,last)=>{const t=text(name);header(t);if(t.includes('The following is a diff'))fail('supervision full AX');const rows=ax(t),root=node(rows,'AXWebArea',`${TITLE}, URL: claude.ai/cowork/${send.conversation_id}`),chat=node(rows,'container','Chat messages');
    if(root.i!==0||root.depth!==0||end(rows,0)!==rows.length||rows.filter(r=>r.role==='AXWebArea').length!==1)fail('supervision AX ancestry');
    const msgs=rows.map((r,i)=>({...r,i})).filter(r=>r.role==='container'&&/^Message \d+ of \d+$/.test(r.value));
    if(msgs.length!==last-first+1||msgs.some((r,i)=>r.value!==`Message ${i+first} of ${last}`||!within(rows,r,chat)||r.depth!==msgs[0].depth||r.parent!==msgs[0].parent)||end(rows,msgs.at(-1).i)!==end(rows,chat.i))fail('supervision visible current transcript');
    for(const v of ['Manual','Model: Sonnet 5 Low'])if(within(rows,node(rows,'pop up button',v),chat))fail('supervision native controls');return{rows,chat,msgs};};
  const before=full('before',1,11),final=full('final-full',9,15),current=final.msgs[3],response=final.msgs[6];
  if(!within(final.rows,node(final.rows,'text',send.prompt),current)||!within(final.rows,node(final.rows,'text','P25-BROWSER-SUPERVISION-RESULT'),response)
    ||final.rows.some(r=>r.role==='button'&&r.value==='Stop response'||r.role==='container'&&r.value==='Currently streaming message'))fail('supervision current UI phase');
  const sent=text('sent');header(sent);const sr=ax(sent,true);if(!sent.includes('The following is a diff')||sr.some(r=>r.role==='AXWebArea'||r.depth<5
    ||r.role==='container'&&/^Message \d/.test(r.value)&&!/^Message (?:[1-9]|10|11) of 12$/.test(r.value)))fail('supervision sent extra turn');
  for(const r of sr.filter(r=>r.op==='~'&&r.role==='container')){const old=before.rows.find(x=>x.id===r.id);if(!old||old.depth!==r.depth||old.value.replace('of 11','of 12')!==r.value)fail('supervision sent inherited message');}
  const stream=node(sr,'container','Currently streaming message');if(stream.depth!==before.msgs[0].depth||!within(sr,node(sr,'text',send.prompt),stream))fail('supervision sent prompt owner');node(sr,'button','Stop response');
  const group=node(final.rows,'button','Updated tasks, used a tool');if(!within(final.rows,group,final.msgs[4]))fail('supervision native tool group owner');
  const diff=s=>{const t=text(s);header(t);if(!t.includes('The following is a diff'))fail('supervision native diff');const rows=ax(t,true);
    if(rows.some(r=>r.role==='AXWebArea'||r.depth<5||/^Message \d/.test(r.value)||r.role==='heading'&&r.value.includes('You said:')))fail('supervision foreign diff');return{t,rows};};
  const tools=diff('tools'),changed=node(tools.rows,'button',group.value),mon=node(tools.rows,'button','Monitor'),stop=node(tools.rows,'button','Stopping task');
  if(changed.id!==group.id||changed.depth!==group.depth||!changed.raw.startsWith('(expanded)')||mon.depth!==group.depth||stop.depth!==group.depth||mon.i!==changed.i+1||stop.i!==mon.i+1)fail('supervision grouped native controls');
  const command='echo P25-BROWSER-STOP-FIRST; sleep 45; echo P25-BROWSER-STOP-LAST';
  const details=(name,control,input,result)=>{const d=diff(name),c=node(d.rows,'button',control.value),panel=one(d.rows.map((r,i)=>({...r,i})).filter(r=>r.role==='container'&&r.depth===c.depth),'supervision detail panel');
    if(c.id!==control.id||c.depth!==control.depth||!c.raw.startsWith('(expanded)')||panel.i!==c.i+1)fail('supervision detail control/ancestry');
    const request=node(d.rows,'text','Request'),response=node(d.rows,'text','Response');if(request.parent!==panel.i||response.parent!==panel.i||request.i>=response.i)fail('supervision native request/response owner');
    const req=one(d.rows.filter((r,i)=>r.role==='text'&&i>request.i&&i<response.i),'supervision native request'),res=one(d.rows.filter((r,i)=>r.role==='text'&&i>response.i&&i<end(d.rows,panel.i)),'supervision native response');
    if(normalized(req.value)!==normalized(JSON.stringify(input))||normalized(res.value)!==normalized(result)||!d.t.endsWith(`The focused UI element is ${c.id} button (expanded) ${c.value}, Secondary Actions: Collapse`))fail('supervision exact native tool detail');};
  details('monitor-card',mon,{command,description:'P25 disposable immediate-stop supervision test',timeout_ms:60000},`Monitor started (task ${task}, expires in 1m unless the source ends first; you get one notice at expiry — re-arm if you still need the watch). You will be notified on each event. Keep working — do not poll or sleep. Events may arrive while you are waiting for the user — an event is not their reply.`);
  details('stop-card',stop,{task_id:task},JSON.stringify({message:`Successfully stopped task: ${task} (${command})`,task_id:task,task_type:'local_bash',command}));
}
function buildCoworkBrowserBackgroundCapture({sourceFiles,sourcePins=SOURCE_PINS}={}) {
  const digest=consumedSourceDigest(sourceFiles);if(!exact(sourcePins,SOURCE_NAMES)||SOURCE_NAMES.some(n=>!SHA.test(sourcePins[n])||hash(sourceFiles[n])!==sourcePins[n]))fail('source pin mismatch');
  const json=n=>JSON.parse(sourceFiles[n].toString('utf8')),p=sourceProof(json);uiProof(sourceFiles,p);apiProof(json,p);const supervision=supervisionProof(sourceFiles,json,p);
  const start=Date.parse(p.query.created_at),proofs=SELECTED.map((n,i)=>{const e=p.at(n),v=e.payload,b=Array.isArray(v.message?.content)?v.message.content.find(x=>['tool_use','tool_result'].includes(x.type)):null;
    return{kind:KINDS[i],sequence:n-832,event_sha256:hash(e.event_id),offset_ms:Date.parse(e.created_at)-start,source:e.source,type:v.type,subtype:v.subtype||null,
      sdk_ref:Object.hasOwn(v,'session_id')?v.session_id:null,query_ref:Object.hasOwn(v,'user_message_uuid')?v.user_message_uuid:null,
      task_ref:v.task_id||(n===845?p.task:null),tool_ref:v.tool_use_id||b?.id||b?.tool_use_id||null,
      origin_kind:v.origin?.kind||null,origin_producer:v.origin?.producer||null,status:n===860?v.patch.status:v.status||null};});
  const rec={version:1,capture_contract:1,provider:'claude',bank_provider:'claude-cowork-browser',scenario:SCENARIO,source:'local-browser',privacy:'private_compact',
    model:'claude-sonnet-5',effort:'low',recorded_at:p.at(883).created_at,raw_source_sha256:{...sourcePins},source_manifest_sha256:manifestDigest(sourcePins),consumed_source_sha256:digest,
    session_id:p.send.conversation_id,query_id:p.query.event_id,worker_id:p.sdk,task_id:p.task,monitor_tool_id:p.mon.id,schedule_tool_id:p.schedule.id,read_tool_id:p.read.id,stop_tool_id:p.stop.id,
    trigger_id:p.scheduled.trigger_id,notification_id:p.queued.notification_id,structural_proofs:proofs,supervision,ui_phases:['owned_before','owned_sent_diff','owned_final','owned_monitor_details','owned_schedule_details','owned_read_details','owned_no_task_details'],
    native_parent_background_observed:true,native_self_wakeup_observed:true,native_delayed_checkin_observed:true,native_assistant_monitor_acknowledgements_observed:true,
    native_streamed_monitoring_claim:false,raw_stdout_claim:false,direct_line2_line3_input_claim:false,command_exit_claim:false,supervision_claim:true,checkin_while_task_active_claim:false,
    raw_tool_arguments_verified:false,raw_tool_result_contents_verified:false,served_feed:false,served_wakeup_claim:false,served_rearm_claim:false,served_completion_claim:false,
    latency_claim:'none',task_stop_outcome:'no_task_after_natural_completion',source_gaps:[...GAPS],http_scope:'descending_contiguous_100_current_window',http_transport:'parsed_body_status200_loading_finished_observed'};
  const replay=replayCoworkBrowserBackgroundCapture(rec);if(!replay.pass)fail(replay.failures.join(';'));return rec;
}
const ROOT_KEYS=['version','capture_contract','provider','bank_provider','scenario','source','privacy','model','effort','recorded_at','raw_source_sha256','source_manifest_sha256','consumed_source_sha256',
  'session_id','query_id','worker_id','task_id','monitor_tool_id','schedule_tool_id','read_tool_id','stop_tool_id','trigger_id','notification_id','structural_proofs','supervision','ui_phases',
  'native_parent_background_observed','native_self_wakeup_observed','native_delayed_checkin_observed','native_assistant_monitor_acknowledgements_observed','native_streamed_monitoring_claim','raw_stdout_claim',
  'direct_line2_line3_input_claim','command_exit_claim','supervision_claim','checkin_while_task_active_claim','raw_tool_arguments_verified','raw_tool_result_contents_verified','served_feed','served_wakeup_claim',
  'served_rearm_claim','served_completion_claim','latency_claim','task_stop_outcome','source_gaps','http_scope','http_transport'];
const PROOF_KEYS=['kind','sequence','event_sha256','offset_ms','source','type','subtype','sdk_ref','query_ref','task_ref','tool_ref','origin_kind','origin_producer','status'];
function replayCoworkBrowserBackgroundCapture(rec) {
  try {
    if(!exact(rec,ROOT_KEYS)||rec.version!==1||rec.capture_contract!==1||rec.provider!=='claude'||rec.bank_provider!=='claude-cowork-browser'||rec.scenario!==SCENARIO||rec.source!=='local-browser'
      ||!['private_compact','sanitized_compact'].includes(rec.privacy)||rec.model!=='claude-sonnet-5'||rec.effort!=='low'||!Number.isFinite(Date.parse(rec.recorded_at))
      ||!exact(rec.raw_source_sha256,SOURCE_NAMES)||SOURCE_NAMES.some(n=>!SHA.test(rec.raw_source_sha256[n]))||rec.source_manifest_sha256!==manifestDigest(rec.raw_source_sha256)||!SHA.test(rec.consumed_source_sha256||'')
      ||!CID.test(rec.session_id||'')||['query_id','worker_id','task_id','monitor_tool_id','schedule_tool_id','read_tool_id','stop_tool_id','trigger_id','notification_id'].some(k=>!ID.test(rec[k]||''))
      ||new Set(['session_id','query_id','worker_id','task_id','monitor_tool_id','schedule_tool_id','read_tool_id','stop_tool_id','trigger_id','notification_id'].map(k=>rec[k])).size!==10)fail('closed capture identity/source schema');
    for(const k of ['native_parent_background_observed','native_self_wakeup_observed','native_delayed_checkin_observed','native_assistant_monitor_acknowledgements_observed','supervision_claim'])if(rec[k]!==true)fail('native observation missing');
    for(const k of ['native_streamed_monitoring_claim','raw_stdout_claim','direct_line2_line3_input_claim','command_exit_claim','checkin_while_task_active_claim','raw_tool_arguments_verified',
      'raw_tool_result_contents_verified','served_feed','served_wakeup_claim','served_rearm_claim','served_completion_claim'])if(rec[k]!==false)fail('unsupported claim');
    if(rec.latency_claim!=='none'||rec.task_stop_outcome!=='no_task_after_natural_completion'||!same(rec.source_gaps,GAPS)||rec.http_scope!=='descending_contiguous_100_current_window'
      ||rec.http_transport!=='parsed_body_status200_loading_finished_observed'||!same(rec.ui_phases,['owned_before','owned_sent_diff','owned_final','owned_monitor_details','owned_schedule_details','owned_read_details','owned_no_task_details']))fail('exact observation boundaries');
    if(!Array.isArray(rec.structural_proofs)||rec.structural_proofs.length!==SELECTED.length)fail('native proof chain');const seen=new Set();
    const types=['user','system','assistant','system','user','assistant','user','user','result','system','assistant','result','system','system','system','assistant','result','queued_notification','system','system','assistant','user','assistant','user','result'];
    for(const[i,e]of rec.structural_proofs.entries()) {
      const n=SELECTED[i],sub=types[i]==='result'?'success':[835,852,862,870].includes(n)?'init':n===840?'task_started':n===860?'task_updated':n===861?'task_notification':n===871?'status':null;
      const toolID=[837,840,841,861].includes(n)?rec.monitor_tool_id:[843,844].includes(n)?rec.schedule_tool_id:[872,873].includes(n)?rec.read_tool_id:[877,878].includes(n)?rec.stop_tool_id:null;
      const taskID=[840,845,860,861].includes(n)?rec.task_id:null,kind=[845,857,867,883].includes(n)?'task-notification':n===850?'human':null,producer=[845,857,867].includes(n)?'session-task':null;
      if(!exact(e,PROOF_KEYS)||e.kind!==KINDS[i]||e.sequence!==n-832||!SHA.test(e.event_sha256||'')||seen.has(e.event_sha256)||!Number.isFinite(e.offset_ms)||e.offset_ms<0
        ||i===0&&e.offset_ms!==0||i&&e.offset_ms<rec.structural_proofs[i-1].offset_ms||e.source!==([833,869].includes(n)?'client':'worker')||e.type!==types[i]||e.subtype!==sub
        ||e.sdk_ref!==(n===833?rec.session_id:n===869?null:rec.worker_id)||e.query_ref!==([837,850].includes(n)?rec.query_id:null)||e.task_ref!==taskID||e.tool_ref!==toolID
        ||e.origin_kind!==kind||e.origin_producer!==producer||e.status!==([860,861].includes(n)?'completed':n===871?'requesting':null))fail('native proof role/ownership/order');seen.add(e.event_sha256);
    }
    replaySupervision(rec);
    return{pass:true,failures:[],native_parent_background_observed:true,native_self_wakeup_observed:true,native_delayed_checkin_observed:true,supervision_claim:true,raw_stdout_claim:false,latency_claim:'none'};
  }catch(e){return{pass:false,failures:[e.message]};}
}
function replaySupervision(rec) {
  const s=rec.supervision;if(!exact(s,['query_id','worker_id','task_id','monitor_tool_id','stop_tool_id','source_scope','http_claim','ui_visible_messages','successful_stop_card_observed','proofs'])
    ||['query_id','task_id','monitor_tool_id','stop_tool_id'].some(k=>!ID.test(s[k]||''))||s.worker_id!==rec.worker_id||s.query_id===rec.query_id||s.task_id===rec.task_id
    ||new Set([s.query_id,s.task_id,s.monitor_tool_id,s.stop_tool_id]).size!==4||[s.monitor_tool_id,s.stop_tool_id].some(id=>[rec.monitor_tool_id,rec.schedule_tool_id,rec.read_tool_id,rec.stop_tool_id].includes(id))
    ||s.source_scope!=='metadata_and_native_tool_details_with_gaps'||s.http_claim!==false||s.ui_visible_messages!=='before1-11_final9-15_current12'||s.successful_stop_card_observed!==true||!Array.isArray(s.proofs)||s.proofs.length!==10)fail('separate native supervision schema');
  const types=['user','system','assistant','system','user','assistant','system','system','user','result'],seen=new Set(rec.structural_proofs.map(e=>e.event_sha256));
  for(const[i,e]of s.proofs.entries()){const n=STOP_SELECTED[i],sub=n===901?'init':n===906?'task_started':n===911?'task_updated':n===912?'task_notification':n===919?'success':null;
    if(!exact(e,PROOF_KEYS)||e.kind!==STOP_KINDS[i]||e.sequence!==n-898||!SHA.test(e.event_sha256||'')||seen.has(e.event_sha256)||!Number.isFinite(e.offset_ms)||e.offset_ms<0
      ||i===0&&e.offset_ms!==0||i&&e.offset_ms<s.proofs[i-1].offset_ms||e.type!==types[i]||e.subtype!==sub||e.source!==(n===899?'client':'worker')
      ||e.sdk_ref!==(n===899?rec.session_id:s.worker_id)||e.query_ref!==([903,919].includes(n)?s.query_id:null)||e.task_ref!==([906,911,912].includes(n)?s.task_id:null)
      ||e.tool_ref!==([903,906,907,912].includes(n)?s.monitor_tool_id:[909,913].includes(n)?s.stop_tool_id:null)||e.origin_kind!==(n===919?'human':null)||e.origin_producer!==null
      ||e.status!==(n===911?'killed':n===912?'stopped':null))fail('separate supervision proof role/join');seen.add(e.event_sha256);}
}
function sanitizeCoworkBrowserBackgroundCapture(rec) {
  if(rec?.privacy!=='private_compact'||!replayCoworkBrowserBackgroundCapture(rec).pass)fail('valid private capture required');
  const out=JSON.parse(JSON.stringify(rec)),secret=crypto.randomBytes(32),alias=(kind,value)=>crypto.createHmac('sha256',secret).update(`${kind}\0${value}`).digest('hex');
  const mappings=new Map();for(const k of ['session_id','query_id','worker_id','task_id','monitor_tool_id','schedule_tool_id','read_tool_id','stop_tool_id','trigger_id','notification_id']) {
    const original=out[k];out[k]=`${k==='session_id'?'cse':'id'}_${alias(k,original).slice(0,24)}`;mappings.set(original,out[k]);
  }
  for(const e of out.structural_proofs){e.event_sha256=alias('event',e.event_sha256);for(const k of ['sdk_ref','query_ref','task_ref','tool_ref'])if(e[k]!==null)e[k]=mappings.get(e[k]);}
  for(const k of ['query_id','worker_id','task_id','monitor_tool_id','stop_tool_id']){const original=out.supervision[k];if(!mappings.has(original))mappings.set(original,`id_${alias(`supervision_${k}`,original).slice(0,24)}`);out.supervision[k]=mappings.get(original);}
  for(const e of out.supervision.proofs){e.event_sha256=alias('event',e.event_sha256);for(const k of ['sdk_ref','query_ref','task_ref','tool_ref'])if(e[k]!==null)e[k]=mappings.get(e[k]);}
  out.privacy='sanitized_compact';out.recorded_at=out.recorded_at.slice(0,10);for(const n of SOURCE_NAMES)out.raw_source_sha256[n]=alias('source',out.raw_source_sha256[n]);
  out.source_manifest_sha256=manifestDigest(out.raw_source_sha256);out.consumed_source_sha256=alias('consumed',out.consumed_source_sha256);
  if(!replayCoworkBrowserBackgroundCapture(out).pass)fail('sanitized replay');return out;
}
module.exports={SOURCE_NAMES,SOURCE_PINS,SCENARIO,consumedSourceDigest,buildCoworkBrowserBackgroundCapture,replayCoworkBrowserBackgroundCapture,sanitizeCoworkBrowserBackgroundCapture};
