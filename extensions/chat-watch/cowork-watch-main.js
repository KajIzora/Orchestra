/*
 * Claude Cowork in the browser: read-only observation of the task history the page itself loads.
 *
 * Runs in the page (MAIN world) on claude.ai only. It wraps window.fetch so that, when the page
 * requests a Cowork task's own event history or live event stream, a COPY of that response is read
 * and reduced to structural facts (event ids, sequence numbers, event types, turn and tool ids) by
 * cowork-watch-signals.js. No prompt, reply, tool input or tool output leaves this script. Every
 * other page request goes straight to its own fetch, untouched. Beside an exact cse event source,
 * a bounded read of that session object supplies its stated model/effort; no selector is cached.
 *
 * This is the Cowork part of the private test extension's page script, lifted without anything
 * else: it does not change how the page sees its own visibility or focus, and it does not read the
 * page's console. The isolated-world relay (claude-web-relay.js) tells it, through a
 * `chat-watch-stream-config` event, whether watching is on; until that arrives nothing is read.
 */
(() => {
  'use strict';
  // Injected into the top frame only (the manifest entry has no all_frames).
  const coworkSignals = globalThis.__orchestraCoworkWatchSignals;
  if (!coworkSignals) return;
  // If a second copy ever runs in this page, it replaces the older one. The worker injects the page
  // scripts only into a page that has none, so after an extension update a page keeps its running
  // copy until the page is reloaded.
  globalThis.__orchestraCoworkWatchCleanup?.();

  let disposed = false;
  let streamSniffEnabled = false;
  let streamBodyEnabled = false, bodySourceEpoch = '';
  const bodyCurrent = epoch => streamBodyEnabled && !!epoch && epoch === bodySourceEpoch;
  let coworkPermissionEnabled=false,coworkPermissionEpoch='',coworkPermissionRevision=0;
  let streamConfigReceived = false;
  let resolveStreamConfig;
  const firstStreamConfig = new Promise((resolve) => { resolveStreamConfig = resolve; });
  const config = (event) => {
    try {
      if (disposed) return;
      const d = (event && event.detail) || {};
      streamSniffEnabled = !!d.enabled;
      const permissionEnabled=d.quotaMetadataEnabled===true,permissionEpoch=d.metadata_source_epoch||'';
      if(permissionEnabled!==coworkPermissionEnabled||permissionEpoch!==coworkPermissionEpoch){coworkPermissionRevision++;clearCoworkPermissions(permissionEnabled,permissionEpoch);clearCoworkQueryLimits(permissionEnabled,permissionEpoch);}
      coworkPermissionEnabled=permissionEnabled;coworkPermissionEpoch=permissionEpoch;
      if(streamBodyEnabled!==!!d.bodyEnabled || bodySourceEpoch!==(d.body_source_epoch||''))clearCoworkTitle();
      streamBodyEnabled = !!d.bodyEnabled; bodySourceEpoch = d.body_source_epoch || '';
      if (!streamSniffEnabled && !streamBodyEnabled) resetCoworkNavigation();
      streamConfigReceived = true;
      resolveStreamConfig();
    } catch (_) { /* ignore */ }
  };
  window.addEventListener('chat-watch-stream-config', config);

  // A newly created Cowork task can request its first events while the page still says /new, and
  // (observed 2026-09-22) the route then passes through a PROVISIONAL /cowork/local_<uuid> step
  // before the real /cowork/cse_… identity exists. Both are provisional page states: keep the
  // projected structural rows for this page's claimed endpoints in memory, keep observing, and
  // publish only on PROOF, never on succession:
  //   - rows buffered from a cse-addressed endpoint publish when the route becomes that exact
  //     cse (the pre-existing /new rule, unchanged),
  //   - rows buffered from the provisional local_ endpoint publish only when a cse-addressed
  //     observation on that exact cse route carries the SAME native event identities. A tab that
  //     abandons the new task and opens an unrelated conversation inside the TTL therefore
  //     cannot adopt them, and a cse-addressed history that does not contain them discards them.
  // A local_ id is never a conversation identity and a cse is never read off a URL the page has
  // not itself addressed. Never retain body text across turns.
  let pendingCoworkNavigation = null;
  let coworkNavigationAmbiguous = false;
  // Set only when a buffered provisional claim resolved to an exact cse, so the same page's
  // still-open local_-addressed stream keeps being attributed to that confirmed identity.
  let coworkBinding = null;
  const COWORK_NAV_TTL_MS = 15000;
  function onCoworkProvisionalPage() {
    try {
      const u = new URL(location.href);
      if (u.origin !== 'https://claude.ai') return false;
      return u.pathname === '/new' || !!coworkSignals.pageProvisionalId(location.href);
    } catch (_) { return false; }
  }
  function clearCoworkNavigation() {
    if (pendingCoworkNavigation?.timer) clearTimeout(pendingCoworkNavigation.timer);
    pendingCoworkNavigation = null;
  }
  function resetCoworkNavigation() {
    if(coworkQueryLimitLast)clearCoworkQueryLimits(coworkPermissionEnabled,coworkPermissionEpoch);
    clearCoworkNavigation(); coworkBinding = null;
    coworkLevelScope?.controller?.abort(); coworkLevelScope = null;
  }

    let coworkPermissionLast=null;
    const permissionEpochValid=epoch=>/^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/.test(epoch||'');
    function permissionCurrent(endpoint) {
      return coworkPermissionEnabled && permissionEpochValid(coworkPermissionEpoch) && endpoint._permission_metadata_epoch===coworkPermissionEpoch
        && endpoint._permission_metadata_revision===coworkPermissionRevision && endpoint.provisional!==true
        && coworkSignals.pageSessionId(location.href)===endpoint.session_id;
    }
    function dispatchPermission(packet) {
      const sid=coworkSignals.pageSessionId(location.href);if(!packet||sid!==packet.session_id)return;
      const u=new URL(location.href);
      window.dispatchEvent(new CustomEvent('chat-watch-cowork-events',{detail:{session_id:sid,url:u.origin+u.pathname,
        events:[],history:false,native_child_permission_metadata:packet}}));
    }
    function clearCoworkPermissions(enabled,epoch) {
      const prior=coworkPermissionLast;coworkPermissionLast=null;
      if(!prior||!permissionEpochValid(epoch)||coworkSignals.pageSessionId(location.href)!==prior.session_id)return;
      dispatchPermission(coworkSignals.normalizeChildPermissionPacket({...prior,provider:'claude',url:`https://claude.ai/cowork/${prior.session_id}`,
        metadata_consent:enabled,metadata_source_epoch:epoch,source_available:false,events:[]}));
    }
    function emitCoworkPermissions(endpoint,events,refused=false) {
      if(!permissionCurrent(endpoint))return;
      const packet=coworkSignals.normalizeChildPermissionPacket({provider:'claude',session_id:endpoint.session_id,
        url:`https://claude.ai/cowork/${endpoint.session_id}`,history:endpoint.history,event_source:endpoint.event_source,
        response_witness:endpoint.response_witness,metadata_consent:true,metadata_source_epoch:coworkPermissionEpoch,
        source_available:!refused, ...(refused?{source_refused:true}:{}),events});
      if(!packet||!permissionCurrent(endpoint))return;
      coworkPermissionLast={session_id:packet.session_id,history:packet.history,event_source:packet.event_source};
      dispatchPermission(packet);
    }

    function emitCoworkRequestBodies(endpoint,raw) {
      if(endpoint.history!==true||!permissionCurrent(endpoint)||!bodyCurrent(endpoint._body_source_epoch))return;
      const api=globalThis.__orchestraCoworkPermissionBodySignals,projected=api?.projectRequestBodies(raw,{sessionId:endpoint.session_id,bodyConsent:true});
      if(!projected||!projected.requests.length)return;
      const metadata={provider:'claude',session_id:endpoint.session_id,url:`https://claude.ai/cowork/${endpoint.session_id}`,history:true,event_source:endpoint.event_source,response_witness:endpoint.response_witness,metadata_consent:true,metadata_source_epoch:coworkPermissionEpoch,source_available:true,events:projected.metadata_events};
      const body=api.normalizeBodyPacket({metadata,body_consent:true,body_source_epoch:endpoint._body_source_epoch,requests:projected.requests});
      if(!body||!permissionCurrent(endpoint)||!bodyCurrent(endpoint._body_source_epoch))return;
      return body;
    }
    let coworkQueryLimitLast=null;
    function dispatchQueryLimits(packet) {
      const sid=coworkSignals.pageSessionId(location.href);if(disposed||!packet||sid!==packet.session_id)return;
      const u=new URL(location.href);
      window.dispatchEvent(new CustomEvent('chat-watch-cowork-events',{detail:{session_id:sid,url:u.origin+u.pathname,
        events:[],history:false,native_query_limit_metadata:packet}}));
    }
    function clearCoworkQueryLimits(enabled,epoch) {
      const prior=coworkQueryLimitLast;coworkQueryLimitLast=null;
      if(!prior||!permissionEpochValid(epoch)||coworkSignals.pageSessionId(location.href)!==prior.session_id)return;
      dispatchQueryLimits(coworkSignals.normalizeQueryLimitPacket({...prior,provider:'claude',url:`https://claude.ai/cowork/${prior.session_id}`,
        metadata_consent:enabled,metadata_source_epoch:epoch,source_available:false,events:[]}));
    }
    function emitCoworkQueryLimits(endpoint,events,refused=false,available=true) {
      if(!permissionCurrent(endpoint))return;
      const packet=coworkSignals.normalizeQueryLimitPacket({provider:'claude',session_id:endpoint.session_id,
        url:`https://claude.ai/cowork/${endpoint.session_id}`,history:endpoint.history,event_source:endpoint.event_source,
        ...(endpoint.response_witness?{response_witness:endpoint.response_witness}:{}),metadata_consent:true,metadata_source_epoch:coworkPermissionEpoch,
        source_available:available&&!refused, ...(refused?{source_refused:true}:{}),events});
      if(!packet||!permissionCurrent(endpoint))return;
      coworkQueryLimitLast={session_id:packet.session_id,history:packet.history,event_source:packet.event_source};
      dispatchQueryLimits(packet);
    }


  let coworkTitleRevision=0, coworkTitleClock=0, coworkTitleLast=null;
    function emitCoworkTitle(sid,title,epoch,available=true,observedAt=new Date(coworkTitleClock=Math.max(Date.now(),coworkTitleClock+1)).toISOString()) {
      if(coworkSignals?.pageSessionId(location.href)!==sid)return;
      const u=new URL(location.href);
      window.dispatchEvent(new CustomEvent('chat-watch-cowork-events',{detail:{session_id:sid,url:u.origin+u.pathname,
        events:[],history:false,native_title:title,title_body_source_epoch:epoch,title_observed_at:title?.observed_at || observedAt,
        body_consent:streamBodyEnabled,body_source_epoch:bodySourceEpoch,stream_optin:bodyCurrent(epoch)}}));
    }
    function clearCoworkTitle(){coworkTitleRevision++;if(coworkTitleLast)emitCoworkTitle(coworkTitleLast.sid,null,coworkTitleLast.epoch,false);coworkTitleLast=null;}
    async function observeCoworkTitle(response,sid,requestUrl,epoch,revision,observedAt) {
      let reader,timer,timedOut=false;
      const current=()=>!disposed&&revision===coworkTitleRevision&&bodyCurrent(epoch)&&coworkSignals.pageSessionId(location.href)===sid;
      try {
        if(!response?.ok || !response.body || response.url && response.url!==requestUrl)throw Error('Unavailable own session title');
        reader=response.body.getReader();const decoder=new TextDecoder();let text='';
        timer=setTimeout(()=>{timedOut=true;try{reader.cancel();}catch(_){}},3000);
        for(;;){const part=await reader.read();if(part.done)break;text+=decoder.decode(part.value,{stream:true});if(text.length>1024*1024)throw Error('Title source bound');}
        text+=decoder.decode();if(timedOut)throw Error('Title source timeout');if(!current())return;
        const title=coworkSignals.sessionTitle(location.href,requestUrl,JSON.parse(text),observedAt);
        coworkTitleLast={sid,epoch};emitCoworkTitle(sid,title,epoch,!!title,observedAt);
      } catch(_) {if(current()){coworkTitleLast={sid,epoch};emitCoworkTitle(sid,null,epoch,false,observedAt);}}
      finally {clearTimeout(timer);try{reader?.cancel();reader?.releaseLock();}catch(_){}}
    }
  let coworkLevelScope = null, coworkLevelClock = 0;
  // The native client's session mapper reads config.model / config.effort_level. Read that exact
  // object beside its own event source, never a global selector or a previous conversation's DOM.
  // Lifecycle publishes immediately; the bounded read re-publishes the latest structural batch
  // with its level. Reconciliation is idempotent, and captures retain this independently sourced
  // field without altering a native event's payload.
  function requestCoworkLevel(endpoint, events) {
    if ((!streamSniffEnabled && !streamBodyEnabled)
      || coworkSignals.pageSessionId(location.href) !== endpoint.session_id) return;
    const source = coworkSignals.eventEndpoint(endpoint.event_source);
    if (!source || source.provisional || source.session_id !== endpoint.session_id) return;
    if (!endpoint.history && !events.some(e => e.payload?.type === 'result'
      || (e.payload?.type === 'system' && e.payload?.subtype === 'init')
      || (e.source === 'client' && e.payload?.type === 'user' && e.payload?.shouldQuery !== false))) return;
    if (coworkLevelScope?.id !== endpoint.session_id) {
      coworkLevelScope?.controller?.abort();
      coworkLevelScope = { id: endpoint.session_id, busy: false, pending: null };
    }
    const scope = coworkLevelScope;
    // Keep the metadata repeat packet bounded; its witness retains the complete observation
    // watermark and query ambiguity even when the actual query is in a later packet.
    scope.pending = { endpoint, events: coworkSignals.projectEvents(events, { browserRoute: true, coworkNotificationReport: true }) };
    if (scope.busy) return;
    readCoworkLevel(scope);
  }
  async function readCoworkLevel(scope) {
    const batch = scope.pending;
    const observedAt = new Date(coworkLevelClock = Math.max(Date.now(), coworkLevelClock + 1)).toISOString();
    scope.busy = true;
    const controller = new AbortController(); scope.controller = controller;
    const timeout = setTimeout(() => controller.abort(), 3000);
    const requestUrl = `https://claude.ai/v1/code/sessions/${scope.id}`;
    let reader;
    try {
      const response = await originalFetch(requestUrl, { method: 'GET',
        credentials: 'same-origin', headers: { 'anthropic-version': '2023-06-01' }, signal: controller.signal });
      if (!response.ok || !response.body || (response.url && response.url !== requestUrl)) return;
      reader = response.body.getReader();
      const decoder = new TextDecoder(); let text = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        text += typeof value === 'string' ? value : decoder.decode(value, { stream: true });
        if (text.length > 1024 * 1024) { controller.abort(); return; }
      }
      text += decoder.decode();
      const body = JSON.parse(text);
      // A successful response must itself name the requested session, including when it states
      // no effort. Missing/foreign objects cannot clear or replace a previously sourced reading.
      const session = body?.session ?? body?.response_shape;
      if (session?.id !== scope.id || coworkLevelScope !== scope || scope.pending !== batch
        || (!streamSniffEnabled && !streamBodyEnabled)
        || coworkSignals.pageSessionId(location.href) !== scope.id) return;
      const stated = coworkSignals.sessionLevel(location.href, requestUrl, body);
      const level = coworkSignals.cleanLevel({ ...(stated || { effort: null, model: session.config?.model }),
        observed_at: observedAt });
      dispatchCoworkEvents({ ...batch.endpoint, level, ...(bodyCurrent(batch.endpoint._body_source_epoch)
        ? {native_title:coworkSignals.sessionTitle(location.href,requestUrl,body,observedAt),title_body_source_epoch:batch.endpoint._body_source_epoch,title_observed_at:observedAt} : {}) }, batch.events);
    } catch (_) { /* unavailable metadata never guesses an effort */ }
    finally {
      clearTimeout(timeout);
      try { reader?.releaseLock(); } catch (_) {}
      scope.busy = false;
      if (coworkLevelScope === scope && scope.pending !== batch
        && coworkSignals.pageSessionId(location.href) === scope.id) readCoworkLevel(scope);
    }
  }
  function dispatchCoworkEvents(endpoint, events) {
    if ((!events.length && endpoint.response_witness?.invalid_queries !== true)
      || coworkSignals.pageSessionId(location.href) !== endpoint.session_id) return;
    const pageUrl = new URL(location.href);
    for (let offset = 0; offset < Math.max(1, events.length); offset += coworkSignals.MAX_EVENTS) {
      window.dispatchEvent(new CustomEvent('chat-watch-cowork-events', {
        detail: {
          session_id: endpoint.session_id,
          url: pageUrl.origin + pageUrl.pathname,
          history: endpoint.history,
          ...coworkSignals.packetMetadata({...endpoint,body_source_epoch:endpoint._body_source_epoch},{allowPermissionBody:bodyCurrent(endpoint._body_source_epoch)}),
          events: events.slice(offset, offset + coworkSignals.MAX_EVENTS),
            body_consent: streamBodyEnabled === true, body_source_epoch: bodySourceEpoch,
            stream_optin: bodyCurrent(endpoint._body_source_epoch),
            ...(bodyCurrent(endpoint._body_source_epoch) && endpoint.content ? { content: Object.fromEntries(events.slice(offset, offset + coworkSignals.MAX_EVENTS).filter(e => endpoint.content[e.event_id]).map(e => [e.event_id, endpoint.content[e.event_id]])) } : {}),
        },
      }));
    }
    if (!Object.prototype.hasOwnProperty.call(endpoint, 'level')) requestCoworkLevel(endpoint, events);
  }
  function flushCoworkNavigation() {
    const pending = pendingCoworkNavigation;
    if (!pending) return;
    if (!streamSniffEnabled && !streamBodyEnabled) { clearCoworkNavigation(); return; }
    if (Date.now() >= pending.expires || coworkNavigationAmbiguous) { clearCoworkNavigation(); return; }
    const current = coworkSignals.pageSessionId(location.href);
    if (current && current === pending.confirmed_id && pending.confirmed_batches.length) {
      const batches = pending.confirmed_batches;
      pending.confirmed_batches = [];
      pending.count -= batches.reduce((total, batch) => total + Math.max(1, batch.events.length), 0);
      for (const batch of batches) dispatchCoworkEvents(
        { ...batch, session_id: current }, batch.events);
    }
    // Provisional candidates are discarded ONLY by the TTL, capture-off or ambiguity, so they
    // keep waiting here whatever the route does. A confirmed buffer off its own route can never
    // bind and is dropped (the pre-existing rule). Nothing is inferred from the route alone.
    if (onCoworkProvisionalPage() || pending.provisional_batches.length) {
      if (!onCoworkProvisionalPage() && pending.confirmed_batches.length && current !== pending.confirmed_id) {
        pending.count -= pending.confirmed_batches.reduce((total, batch) => total + Math.max(1, batch.events.length), 0);
        pending.confirmed_batches = [];
      }
      pending.timer = setTimeout(flushCoworkNavigation, 50);
      pending.timer.unref?.();
      return;
    }
    clearCoworkNavigation();
  }
  // The ONLY link from a provisional attempt to a real cse: the cse's own history/stream
  // re-lists native event identities this page already buffered under the local_ id.
  function resolveCoworkProvisional(endpoint, events) {
    const pending = pendingCoworkNavigation;
    if (!pending || coworkNavigationAmbiguous || !pending.provisional_batches.length) return;
    if (Date.now() >= pending.expires) return;
    const buffered = new Set();
    for (const batch of pending.provisional_batches) for (const row of batch.events) buffered.add(row.event_id);
    let proven = false;
    for (const row of events) {
      if (row && buffered.has(row.event_id)) { proven = true; break; }
    }
    // Absence is NOT disproof: Cowork history is paginated (resume_cursor / ?cursor=), so a page
    // that does not list a buffered id says nothing. A non-matching observation of either kind
    // simply does not bind; the rows stay buffered until a match or the TTL. Fail-closed on
    // attribution, never on coverage.
    if (!proven) return;
    const batches = pending.provisional_batches;
    pending.provisional_batches = [];
    pending.count -= batches.reduce((total, batch) => total + Math.max(1, batch.events.length), 0);
    coworkBinding = { provisional_id: pending.provisional_id, session_id: endpoint.session_id };
    for (const batch of batches) dispatchCoworkEvents(
      { ...batch, session_id: endpoint.session_id }, batch.events);
  }
  // A live claim for this endpoint, or null. One provisional id and one cse id per page; a
  // competing second id of either kind is ambiguous and discards everything buffered.
  function coworkClaim(endpoint) {
    const pending = pendingCoworkNavigation;
    if (!pending || coworkNavigationAmbiguous || Date.now() >= pending.expires) return null;
    const key = endpoint.provisional === true ? 'provisional_id' : 'confirmed_id';
    return pending[key] === endpoint.session_id ? pending : null;
  }
  function claimCoworkNavigation(endpoint) {
    if (!onCoworkProvisionalPage() || coworkNavigationAmbiguous) return false;
    const key = endpoint.provisional === true ? 'provisional_id' : 'confirmed_id';
    const pending = pendingCoworkNavigation || { provisional_id: '', confirmed_id: '',
      provisional_batches: [], confirmed_batches: [], count: 0,
      expires: Date.now() + COWORK_NAV_TTL_MS, timer: null };
    if (pending[key] && pending[key] !== endpoint.session_id) {
      coworkNavigationAmbiguous = true;
      clearCoworkNavigation(); return false;
    }
    pending[key] = endpoint.session_id;
    if (!pendingCoworkNavigation) {
      pendingCoworkNavigation = pending;
      flushCoworkNavigation();
    }
    return true;
  }
  window.addEventListener('pagehide', resetCoworkNavigation);
  function emitCoworkEvents(endpoint, events) {
      if (bodyCurrent(endpoint._body_source_epoch) && !endpoint.content) endpoint = { ...endpoint, content: globalThis.__orchestraCodeWatchSignals?.projectContent(events, { browserRoute: true, coworkNotificationReport: true }) || {} };
    endpoint = { ...endpoint, response_witness: endpoint.response_witness || coworkSignals.responseWitness(events, endpoint) };
    if (!streamSniffEnabled && !streamBodyEnabled) return;
    const current = coworkSignals.pageSessionId(location.href);
    if (endpoint.provisional !== true && current === endpoint.session_id) {
      flushCoworkNavigation();
      // Older proved facts first, then this observation's own rows.
      resolveCoworkProvisional(endpoint, events);
      dispatchCoworkEvents(endpoint, events); return;
    }
    if (endpoint.provisional === true && current && coworkBinding
      && coworkBinding.session_id === current && coworkBinding.provisional_id === endpoint.session_id) {
      dispatchCoworkEvents({ ...endpoint, session_id: current }, events); return;
    }
    const pending = coworkClaim(endpoint);
    if (!pending || !(onCoworkProvisionalPage() || current)) return;
    const projected = coworkSignals.projectEvents(events, { browserRoute: true, coworkNotificationReport: true });
    if (!projected.length && endpoint.response_witness.invalid_queries !== true) return;
    // A refusal-only notice occupies one carry slot, just like a structural row.
    if (pending.count + Math.max(1, events.length) > coworkSignals.MAX_EVENTS) {
      coworkNavigationAmbiguous = true; clearCoworkNavigation(); return;
    }
    const key = endpoint.provisional === true ? 'provisional_batches' : 'confirmed_batches';
    pending[key].push({ ...endpoint, events: projected });
    pending.count += Math.max(1, projected.length);
  }
  // Whether this endpoint's response may still be read at all.
  function coworkObservationLive(endpoint) {
    const current = coworkSignals.pageSessionId(location.href);
    if (endpoint.provisional !== true && current === endpoint.session_id) return true;
    if (endpoint.provisional === true && current && coworkBinding
      && coworkBinding.session_id === current && coworkBinding.provisional_id === endpoint.session_id) return true;
    return !!coworkClaim(endpoint) && (onCoworkProvisionalPage() || !!current);
  }

    async function sniffCoworkResponse(stream, endpoint) {
      let reader;
      let configTimer;
      try {
        // History may arrive before the isolated script has loaded its privacy setting. Keep
        // only the clone until that setting arrives; never decode it while capture is disabled.
        if (!streamConfigReceived) {
          await Promise.race([firstStreamConfig, new Promise((resolve) => {
            configTimer = setTimeout(resolve, 5000);
          })]);
          clearTimeout(configTimer);
        }
        if (disposed || !streamConfigReceived || (!streamSniffEnabled && !streamBodyEnabled && !coworkPermissionEnabled)) {
          stream.cancel().catch(() => {});
          return;
        }
        if(endpoint._permission_metadata_epoch===null){endpoint._permission_metadata_epoch=coworkPermissionEpoch;endpoint._permission_metadata_revision=coworkPermissionRevision;}
        reader = stream.getReader();
        const decoder = new TextDecoder();
        const state = { onQueryLimitRawEvent(raw) {
          if(!permissionCurrent(endpoint))return;
          const facts=coworkSignals.projectQueryLimitEvents([raw],{sessionId:endpoint.session_id});
          if((state.query_limit_events||[]).length+facts.length>coworkSignals.MAX_EVENTS){state.query_limits_refused=true;state.query_limit_events=[];return;}
          if(!state.query_limits_refused)(state.query_limit_events||=[]).push(...facts);
        }, onPermissionRawEvent(raw) {
          if(!permissionCurrent(endpoint))return;
          const facts=coworkSignals.projectChildPermissionEvents([raw],{sessionId:endpoint.session_id});
          if((state.permission_events||[]).length+facts.length>coworkSignals.MAX_EVENTS){state.permission_refused=true;state.permission_events=[];return;}
          if(!state.permission_refused)(state.permission_events||=[]).push(...facts);
        }, onRawEvent(raw) {
          if (bodyCurrent(endpoint._body_source_epoch)) Object.assign(state.content ||= {}, globalThis.__orchestraCodeWatchSignals?.projectContent([raw], { browserRoute: true, coworkNotificationReport: true }) || {});
        } };
        let history = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (disposed || (!streamSniffEnabled && !streamBodyEnabled && !coworkPermissionEnabled) || !coworkObservationLive(endpoint)) {
            reader.cancel().catch(() => {}); return;
          }
          if (done) break;
          const chunk = typeof value === 'string' ? value : decoder.decode(value, { stream: true });
          if (endpoint.history) {
            history += chunk;
            if (history.length > 8 * 1024 * 1024) { emitCoworkQueryLimits(endpoint,[],true); reader.cancel().catch(() => {}); return; }
          } else {
            const events = coworkSignals.parseSseChunk(chunk, state, { browserRoute: true, coworkNotificationReport: true });
            const response_witness = coworkSignals.responseWitness(events, endpoint, state.invalid_queries, state.incomplete_source);
            emitCoworkPermissions({...endpoint,response_witness},state.permission_events||[],state.permission_refused===true||response_witness.invalid_queries);
            state.permission_events=[];state.permission_refused=false;
            emitCoworkQueryLimits({...endpoint,response_witness},state.query_limit_events||[],state.query_limits_refused===true||response_witness.invalid_queries);
            state.query_limit_events=[];state.query_limits_refused=false;
            emitCoworkEvents({ ...endpoint, response_witness, ...(bodyCurrent(endpoint._body_source_epoch) ? { content: state.content || {} } : {}) }, events);
          state.content = {};
          }
        }
        if (endpoint.history) {
          const data = JSON.parse(history);
          history = '';
          if (!Array.isArray(data?.data)) { emitCoworkPermissions(endpoint,[],true); emitCoworkQueryLimits(endpoint,[],true); return; }
          try{endpoint.native_child_permission_body=emitCoworkRequestBodies({...endpoint,response_witness:coworkSignals.responseWitness(data.data,endpoint)},data.data);}catch(_){}
          try{if(permissionCurrent(endpoint)){const permissionWitness=coworkSignals.responseWitness(data.data,endpoint);
          for(let offset=0;offset<data.data.length;offset+=coworkSignals.MAX_EVENTS)emitCoworkPermissions({...endpoint,response_witness:permissionWitness},coworkSignals.projectChildPermissionEvents(data.data.slice(offset,offset+coworkSignals.MAX_EVENTS),{sessionId:endpoint.session_id}),permissionWitness.invalid_queries);}}catch(_){emitCoworkPermissions(endpoint,[],true);}
          try{if(permissionCurrent(endpoint)){const quotaWitness=coworkSignals.queryLimitResponseWitness(data.data,endpoint);
            if(data.data.length>coworkSignals.MAX_EVENTS){emitCoworkQueryLimits({...endpoint,response_witness:quotaWitness},[],true);}
            else {
              const facts=coworkSignals.projectQueryLimitEvents(data.data,{sessionId:endpoint.session_id});
              const latestQuery=data.data.filter(e=>e?.source==='client'&&e.payload?.type==='user'&&e.payload.shouldQuery!==false).reduce((n,e)=>/^\d{1,20}$/.test(String(e.sequence_num))&&BigInt(e.sequence_num)>n?BigInt(e.sequence_num):n,0n);
              const hasQuota=facts.some(e=>e.payload?.type==='rate_limit_event'&&/^\d{1,20}$/.test(String(e.sequence_num))&&BigInt(e.sequence_num)>latestQuery);
              emitCoworkQueryLimits({...endpoint,response_witness:quotaWitness},facts,quotaWitness.invalid_queries,hasQuota);
            }
          }}catch(_){emitCoworkQueryLimits(endpoint,[],true);}
          const events = [];
          for (let offset = 0; offset < data.data.length; offset += coworkSignals.MAX_EVENTS) {
            events.push(...coworkSignals.projectEvents(data.data.slice(offset, offset + coworkSignals.MAX_EVENTS), { browserRoute: true, coworkNotificationReport: true }));
          }
          events.sort((a, b) => BigInt(a.sequence_num) < BigInt(b.sequence_num) ? -1 : BigInt(a.sequence_num) > BigInt(b.sequence_num) ? 1 : 0);
          emitCoworkEvents({ ...endpoint, response_witness: coworkSignals.responseWitness(data.data, endpoint), ...(bodyCurrent(endpoint._body_source_epoch) ? { content: globalThis.__orchestraCodeWatchSignals?.projectContent(data.data, { browserRoute: true, coworkNotificationReport: true }) || {} } : {}) }, events);
        }
        if(!endpoint.history && (state.incomplete_source===true || state.query_limits_refused===true || String(state.buffer||'').trim()))emitCoworkQueryLimits(endpoint,[],true);
        // Neither a history response ending nor an SSE disconnect is a task terminal.
      } catch (_) { emitCoworkPermissions(endpoint,[],true); emitCoworkQueryLimits(endpoint,[],true); /* no lifecycle terminal */ }
      finally {
        clearTimeout(configTimer);
        if (reader) { try { reader.releaseLock(); } catch (_) {} }
      }
    }

  const originalFetch = window.fetch;
  function coworkFetch(input, init) {
    // Only a GET for a Cowork task's own events is observed. Everything else is a direct
    // tail-return of the page's own fetch: the page gets exactly the native promise.
    let url = '';
    try { url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input && input.url) || ''; } catch (_) {}
    const method = (init && init.method) || (input && input.method) || 'GET';
        const titleSid=coworkSignals?.pageSessionId(location.href);
        const titleRequestUrl=titleSid ? (()=>{try{return new URL(url,location.href).href;}catch(_){return '';}})() : '';
        if(titleSid && String(method).toUpperCase()==='GET' && titleRequestUrl===`https://claude.ai/v1/code/sessions/${titleSid}` && bodyCurrent(bodySourceEpoch)) {
          const capturedTitleEpoch=bodySourceEpoch, revision=++coworkTitleRevision, observedAt=new Date(coworkTitleClock=Math.max(Date.now(),coworkTitleClock+1)).toISOString();
          const promise=originalFetch.apply(this,arguments);
          promise.then(response=>{try{if(bodyCurrent(capturedTitleEpoch))observeCoworkTitle(response.clone(),titleSid,titleRequestUrl,capturedTitleEpoch,revision,observedAt);}catch(_){}},()=>{if(revision===coworkTitleRevision&&bodyCurrent(capturedTitleEpoch))emitCoworkTitle(titleSid,null,capturedTitleEpoch,false);});
          return promise;
        }
    const coworkEndpoint = !disposed && String(method).toUpperCase() === 'GET'
      ? coworkSignals.eventEndpoint(url, location.href) : null;
    let coworkObserve = false;
    if (coworkEndpoint) {
      coworkEndpoint._body_source_epoch = bodySourceEpoch;
          coworkEndpoint._permission_metadata_epoch=streamConfigReceived?coworkPermissionEpoch:null;
          coworkEndpoint._permission_metadata_revision=streamConfigReceived?coworkPermissionRevision:null;
          coworkEndpoint.event_source = coworkSignals.cleanEndpoint(url);
      const coworkRoute = coworkSignals.pageSessionId(location.href);
      if (coworkEndpoint.provisional !== true && coworkRoute === coworkEndpoint.session_id) {
        // Observed directly. A buffered provisional attempt is NOT adopted here: only this
        // response's own native event identities can link it (resolveCoworkProvisional).
        flushCoworkNavigation();
        coworkObserve = true;
      } else if (onCoworkProvisionalPage()) {
        coworkObserve = claimCoworkNavigation(coworkEndpoint);
      } else {
        coworkObserve = coworkObservationLive(coworkEndpoint);
      }
    }
    if (coworkObserve && (!streamConfigReceived || streamSniffEnabled || streamBodyEnabled || coworkPermissionEnabled)) {
      return originalFetch.apply(this, arguments).then((response) => {
        try {
          if (response && response.ok && response.body && !response.bodyUsed
            && (!response.url || coworkSignals.cleanEndpoint(response.url) === coworkEndpoint.event_source)) {
            sniffCoworkResponse(response.clone().body, coworkEndpoint);
          } else emitCoworkQueryLimits(coworkEndpoint,[],true);
        } catch (_) { emitCoworkQueryLimits(coworkEndpoint,[],true); /* never change the native response */ }
        return response;
      }, error => { emitCoworkQueryLimits(coworkEndpoint,[],true); throw error; });
    }
    return originalFetch.apply(this, arguments);
  }
  if (typeof originalFetch === 'function') window.fetch = coworkFetch;

  function cleanup() {
    if (disposed) return;
    clearCoworkTitle();
    clearCoworkPermissions(false,coworkPermissionEpoch);
    clearCoworkQueryLimits(coworkPermissionEnabled,coworkPermissionEpoch);
    disposed = true;
    // Reading stops at the next chunk: every in-flight observation checks these two flags.
    streamSniffEnabled = false;
    streamBodyEnabled = false;
    resetCoworkNavigation();
    if (window.fetch === coworkFetch) window.fetch = originalFetch;
    window.removeEventListener('chat-watch-stream-config', config);
    window.removeEventListener('pagehide', resetCoworkNavigation);
    if (globalThis.__orchestraCoworkWatchCleanup === cleanup) delete globalThis.__orchestraCoworkWatchCleanup;
  }
  globalThis.__orchestraCoworkWatchCleanup = cleanup;
})();
