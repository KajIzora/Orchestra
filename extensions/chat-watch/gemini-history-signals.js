/* Exact native Gemini history content. This source supplies no lifecycle or native clock. */
(function (root) {
  'use strict';
  const SOURCE = 'gemini_hNvQHb_history_v1', RPC = 'hNvQHb', STOP_RPC = 'NkpXw', STOP_CAP = 16384;
  const CAPS = Object.freeze({ request: 65536, response: 1048576, entries: 100, candidates: 16, text: 10000, question: 300, option: 120, options: 12 });
  const CID = /^[0-9a-f]{16}$/, QUERY = /^r_[0-9a-f]{16}$/, RESPONSE = /^rc_[0-9a-f]{16}$/;
  const EPOCH = /^[A-Za-z0-9_-]{8,100}:(0|[1-9]\d{0,15})$/, TOKEN = /^[A-Za-z0-9_-]{8,100}$/;
  const object = value => value && typeof value === 'object' && !Array.isArray(value);
  const only = value => Array.isArray(value) && value.length === 1 ? value[0] : null;
  const plainLine = (value, max) => typeof value === 'string' && value.length <= max && value.trim() === value
    && value.length > 0 && !/[\x00-\x1f\x7f<>\u2028\u2029]/.test(value);
  function normalizeQuestion(value) {
    if (!object(value) || value.multi !== false || !plainLine(value.question, CAPS.question)
      || !Array.isArray(value.options) || value.options.length < 2 || value.options.length > CAPS.options
      || !value.options.every(label => plainLine(label, CAPS.option)) || new Set(value.options).size !== value.options.length) return null;
    return { question: value.question, options: [...value.options], multi: false };
  }
  function quizPlainText(blocks) {
    const block = only(only(blocks)), value = block?.[1];
    return Array.isArray(block) && block.length === 2 && block[0] === null && Array.isArray(value)
      && value[0] === null && value[1] === 0 && typeof value[2] === 'string' ? value[2] : null;
  }
  // The enclosing native turn explicitly names the selected response. Other
  // candidates can coexist, but they cannot provide its text or question.
  function selectedHistoryCandidate(group) {
    const candidates = group?.[0], selected = group?.[3];
    if (!Array.isArray(candidates) || candidates.length < 1 || candidates.length > CAPS.candidates || typeof selected !== 'string' || !RESPONSE.test(selected)) return null;
    const ids = new Set();
    for (const candidate of candidates) {
      if (!Array.isArray(candidate) || typeof candidate[0] !== 'string' || !RESPONSE.test(candidate[0]) || ids.has(candidate[0])) return null;
      ids.add(candidate[0]);
    }
    return candidates.find(candidate => candidate[0] === selected) || null;
  }
  // The selected reply and its enclosing turn both link this exact type-4 artifact. Render the
  // provider's plain text twins only; the quiz answers, correctness, explanations and notes stay local.
  function projectArtifactQuestion(group, candidate, conversationId) {
    const artifact = only(candidate[30]);
    const artifactKey = artifact?.[9];
    if (!Array.isArray(artifact) || artifact[10] !== 4 || typeof artifactKey !== 'string'
      || !/^[a-z][a-z_]{0,96}\.[a-z]{1,16}$/.test(artifactKey) || artifact[0] !== 'c_' + conversationId + '_' + artifactKey) return null;
    const candidateLink = only(candidate[12]?.[0]?.[57]), turnLink = only(group[12]?.[0]?.[0]?.[1]?.[24]);
    const ownsArtifact = link => Array.isArray(link) && link.length === 8 && link[1] === artifact[0] && link[7] === 4;
    if (!ownsArtifact(candidateLink) || !ownsArtifact(turnLink)) return null;
    const quiz = only(artifact[15]?.[0]?.[0]);
    if (!Array.isArray(quiz) || quiz[3] !== 1 || typeof quiz[0] !== 'string' || !Array.isArray(quiz[1])
      || quiz[1].length < 2 || quiz[1].length > CAPS.options) return null;
    const question = quizPlainText(quiz[9]);
    if (question === null || quiz[0].replace(/`([^`\r\n]+)`/g, '$1') !== question) return null;
    if (!quiz[1].every(option => Array.isArray(option) && typeof option[1] === 'boolean' && typeof option[2] === 'string'
      && quizPlainText(option[3]) === option[0]) || quiz[1].filter(option => option[1]).length !== 1) return null;
    return normalizeQuestion({ question, options: quiz[1].map(option => option[0]), multi: false });
  }
  function inlinePlainText(tuple, size = 3) {
    return Array.isArray(tuple) && tuple.length === size && tuple[0] === null && tuple[1] === 0
      && typeof tuple[2] === 'string' ? tuple[2] : null;
  }
  function inlineBlockText(block, size) {
    return Array.isArray(block) && block.length === 2 && block[0] === null ? inlinePlainText(block[1], size) : null;
  }
  function ownsInlineQuestion(owners, responseId) {
    if (!Array.isArray(owners) || owners.length < 1 || owners.length > CAPS.entries
      || !owners.every(owner => Array.isArray(owner) && owner.length === 5 && owner[0] === 0
        && owner[1] === null && owner[2] === null && owner[3] === responseId)) return false;
    if (owners.length === 1) return true;
    // Reopening prepends a newer owner row for the exact same selected response.
    const times = owners.map(owner => owner[4]);
    const timestamp = pair => Array.isArray(pair) && pair.length === 2 && Number.isSafeInteger(pair[0]) && pair[0] >= 0
      && Number.isInteger(pair[1]) && pair[1] >= 0 && pair[1] < 1000000000;
    if (!times.every(timestamp)) return false;
    return times.every((current, i) => i === 0 || times[i - 1][0] > current[0]
      || times[i - 1][0] === current[0] && times[i - 1][1] > current[1]);
  }
  // An inline elicitation is in the selected response's structured blocks. The action request
  // can include the user's choice and further text. Serve only the separate literal label.
  function projectInlineQuestion(group, blocks, action) {
    if (!ownsInlineQuestion(group[2], group[3]) || !Array.isArray(blocks) || blocks.length !== 3
      || !object(action) || Object.keys(action).length !== 1) return null;
    const stem = blocks[1], quiz = action['69'];
    if (!plainLine(inlineBlockText(blocks[0]), CAPS.text) || !Array.isArray(stem?.[1]?.[3])
      || !Array.isArray(quiz) || quiz.length !== 4 || quiz[1] !== null || quiz[3] !== 1
      || !plainLine(inlinePlainText(quiz[2]), CAPS.question)
      || !Array.isArray(quiz[0]) || quiz[0].length !== 2) return null;
    const options = [];
    for (const option of quiz[0]) {
      const label = inlinePlainText(option?.[0]), request = option?.[1];
      if (!Array.isArray(option) || option.length !== 2 || !plainLine(label, CAPS.option)
        || !plainLine(request, CAPS.text) || !request.includes(label)) return null;
      options.push(label);
    }
    return normalizeQuestion({ question: inlineBlockText(stem, 4), options, multi: false });
  }
  function projectQuestion(group, candidate, conversationId) {
    const blocks = only(only(group[12])), action = only(blocks?.[2]);
    if (object(action) && Object.hasOwn(action, '69')) {
      if (candidate[30] != null) return null;
      return projectInlineQuestion(group, blocks, action);
    }
    return projectArtifactQuestion(group, candidate, conversationId);
  }
  function pageId(raw) {
    try { const u = new URL(raw); const m = /^\/app\/([0-9a-f]{16})\/?$/.exec(u.pathname);
      return u.origin === 'https://gemini.google.com' && !u.username && !u.password && m ? m[1] : ''; } catch (_) { return ''; }
  }
  function requestRoute(raw, method, page, rpc = RPC) {
    try {
      const cid = pageId(page), u = new URL(raw, page);
      if (!cid || String(method).toUpperCase() !== 'POST' || u.origin !== 'https://gemini.google.com'
        || u.username || u.password || u.pathname !== '/_/BardChatUi/data/batchexecute') return null;
      const one = key => u.searchParams.getAll(key).length === 1 ? u.searchParams.get(key) : null;
      const requestId = one('_reqid');
      if (one('rpcids') !== rpc || one('source-path') !== '/app/' + cid || !/^\d{1,30}$/.test(requestId || '')) return null;
      return { conversation_id: cid, request_id: requestId, page_url: 'https://gemini.google.com/app/' + cid };
    } catch (_) { return null; }
  }
  function stopRoute(raw, method, page) { return requestRoute(raw, method, page, STOP_RPC); }
  function stopIdentity(raw, method, body, page) {
    try {
      const route = stopRoute(raw, method, page);
      const text = typeof body === 'string' ? body : body instanceof URLSearchParams ? body.toString() : '';
      if (!route || !text || text.length > STOP_CAP || new TextEncoder().encode(text).length > STOP_CAP) return null;
      const call = only(only(JSON.parse(only(new URLSearchParams(text).getAll('f.req')))));
      if (!Array.isArray(call) || call[0] !== STOP_RPC || typeof call[1] !== 'string') return null;
      const target = JSON.parse(call[1])?.[0];
      if (!Array.isArray(target) || target[0] !== 'c_' + route.conversation_id || !QUERY.test(target[1] || '')) return null;
      return { ...route, native_query_id: target[1] };
    } catch (_) { return null; }
  }
  function normalizeStopAck(value) {
    if (!object(value) || typeof value.conversation_id !== 'string' || !CID.test(value.conversation_id)
      || typeof value.native_query_id !== 'string' || !QUERY.test(value.native_query_id)
      || typeof value.request_id !== 'string' || !/^\d{1,30}$/.test(value.request_id)) return null;
    return { conversation_id: value.conversation_id, native_query_id: value.native_query_id, request_id: value.request_id };
  }
  function stopAcknowledged(text) {
    if (typeof text !== 'string' || text.length > STOP_CAP
      || new TextEncoder().encode(text).length > STOP_CAP) return false;
    try {
      const [prefix, ...lines] = text.split('\n');
      if (prefix.trimEnd() !== ")]}'") return false;
      const order = ['wrb.fr', 'di', 'af.httprm', 'e'];
      const count = n => Number.isSafeInteger(n) && n >= 0;
      let position = 0, sizePending = false;
      for (const line of lines) {
        const clean = line.trim();
        if (!clean) continue;
        if (position === order.length) return false;
        if (/^\d+$/.test(clean)) {
          const size = Number(clean);
          if (sizePending || !count(size) || size === 0 || size > STOP_CAP) return false;
          sizePending = true;
          continue;
        }
        sizePending = false;
        const frames = JSON.parse(clean);
        if (!Array.isArray(frames) || !frames.length || frames.length > order.length - position) return false;
        for (const frame of frames) {
          if (!Array.isArray(frame) || frame[0] !== order[position++]) return false;
          switch (frame[0]) {
            case 'wrb.fr': {
              if (frame.length !== 7 || frame[1] !== STOP_RPC || typeof frame[2] !== 'string'
                || frame[3] !== null || frame[4] !== null || frame[5] !== null || frame[6] !== 'generic') return false;
              const result = JSON.parse(frame[2]);
              if (!Array.isArray(result) || result.length !== 0) return false;
              break;
            }
            case 'di':
              if (frame.length !== 2 || !count(frame[1])) return false;
              break;
            case 'af.httprm':
              if (frame.length !== 4 || !count(frame[1]) || typeof frame[2] !== 'string' || !count(frame[3])) return false;
              break;
            case 'e':
              if (frame.length !== 5 || frame[1] !== 4 || frame[2] !== null || frame[3] !== null || !count(frame[4])) return false;
              break;
          }
        }
      }
      return position === order.length;
    } catch (_) { return false; }
  }
  function requestIdentity(raw, method, body, page) {
    try {
      const route = requestRoute(raw, method, page);
      if (!route) return null;
      const text = typeof body === 'string' ? body : body instanceof URLSearchParams ? body.toString() : '';
      if (!text || text.length > CAPS.request || new TextEncoder().encode(text).length > CAPS.request) return null;
      const form = new URLSearchParams(text), values = form.getAll('f.req');
      if (values.length !== 1) return null;
      const batch = JSON.parse(values[0]);
      if (!Array.isArray(batch) || batch.length !== 1 || !Array.isArray(batch[0]) || batch[0].length !== 1) return null;
      const call = batch[0][0];
      if (!Array.isArray(call) || call.length !== 4 || call[0] !== RPC || typeof call[1] !== 'string'
        || call[2] !== null || call[3] !== 'generic') return null;
      const args = JSON.parse(call[1]);
      if (!Array.isArray(args) || args[0] !== 'c_' + route.conversation_id || !Number.isInteger(args[1]) || args[1] < 1 || args[1] > CAPS.entries) return null;
      return { ...route, requested_limit: args[1] };
    } catch (_) { return null; }
  }
  function decodeHistory(text, identity, { stoppedQueryId, browserStoppedQueryIds, currentBinding } = {}) {
    try {
      if (!identity || !CID.test(identity.conversation_id) || typeof text !== 'string' || text.length > CAPS.response
        || new TextEncoder().encode(text).length > CAPS.response || !text.startsWith(")]}'")) return null;
      let payload = null, transportFooter = false;
      for (const line of text.split('\n')) {
        const clean = line.trim(); if (!clean || clean === ")]}'" || /^\d+$/.test(clean)) continue;
        const frames = JSON.parse(clean);
        if (!Array.isArray(frames) || frames.length > CAPS.entries) return null;
        for (const frame of frames) {
          if (!Array.isArray(frame)) return null;
          if (frame[0] === 'e') {
            // The native batch transport footer closes this response, not the assistant's turn.
            if (transportFooter || frame.length !== 5 || frame[1] !== 4 || frame[2] !== null || frame[3] !== null
              || !Number.isSafeInteger(frame[4]) || frame[4] < 0) return null;
            transportFooter = true; continue;
          }
          if (transportFooter) return null;
          if (frame[0] !== 'wrb.fr') { if (!['di', 'af.httprm'].includes(frame[0])) return null; continue; }
          if (payload || frame[1] !== RPC || typeof frame[2] !== 'string') return null;
          payload = JSON.parse(frame[2]);
        }
      }
      if (!transportFooter) return null;
      const entries = Array.isArray(payload) && payload[0];
      if (!Array.isArray(entries) || !entries.length || entries.length > Math.min(CAPS.entries, identity.requested_limit)) return null;
      const browserStops = browserStoppedQueryIds instanceof Set && browserStoppedQueryIds.size <= CAPS.entries
        && QUERY.test(currentBinding?.native_query_id || '') && RESPONSE.test(currentBinding?.native_response_id || '')
        ? browserStoppedQueryIds : null;
      const rows = new Map(), responses = new Set(), previous = new Set();
      for (const entry of entries) {
        const own = entry?.[0], before = entry?.[1], prompt = entry?.[2]?.[0]?.[0], group = entry?.[3];
        const candidate = selectedHistoryCandidate(group), response = candidate?.[0], answer = candidate?.[1]?.[0];
        const emptyStoppedReply = answer === '' && group?.[10] === true
          && (own?.[1] === stoppedQueryId || browserStops?.has(own?.[1]));
        if (!Array.isArray(own) || own.length !== 2 || own[0] !== 'c_' + identity.conversation_id || !QUERY.test(own[1])
          || rows.has(own[1]) || typeof prompt !== 'string' || !prompt.trim() || prompt.length > CAPS.text
          || !candidate || group[0].some(other => responses.has(other[0]))
          || typeof answer !== 'string' || (!answer.trim() && !emptyStoppedReply) || answer.length > CAPS.text) return null;
        if (before !== null && (!Array.isArray(before) || before.length !== 3 || before[0] !== own[0]
          || !QUERY.test(before[1]) || !RESPONSE.test(before[2]))) return null;
        rows.set(own[1], { native_query_id: own[1], native_response_id: response, prompt, text: answer, previous: before, group, candidate });
        for (const other of group[0]) responses.add(other[0]);
        if (before) previous.add(before[1]);
      }
      const heads = [...rows.values()].filter(row => !previous.has(row.native_query_id));
      if (heads.length !== 1 || !heads[0].text) return null;
      const head = heads[0];
      const exactBrowserHead = browserStops && head.native_query_id === currentBinding.native_query_id
        && head.native_response_id === currentBinding.native_response_id && !browserStops.has(head.native_query_id);
      // A browser can carry its acknowledged ancestry through later turns. The
      // independently graded Stop capture still authorizes only its direct parent.
      for (const row of rows.values()) {
        if (row.text === '' && !(exactBrowserHead && browserStops.has(row.native_query_id))
          && !(row.native_query_id === stoppedQueryId && head.previous?.[1] === stoppedQueryId)) return null;
      }
      const visited = new Set(); let row = head;
      while (row) {
        if (visited.has(row.native_query_id)) return null; visited.add(row.native_query_id);
        const next = row.previous && rows.get(row.previous[1]);
        if (next && next.native_response_id !== row.previous[2]) return null;
        row = next;
      }
      if (visited.size !== rows.size) return null;
      const { previous: omitted, group, candidate, ...selected } = head;
      const question = projectQuestion(group, candidate, identity.conversation_id);
      return { ...selected, entry_count: rows.size, content_format: 'native-markdown', ...(question ? { native_question: question } : {}) };
    } catch (_) { return null; }
  }
  function responseMatches(raw, identity) {
    const nativeConversation='c_'+identity?.conversation_id;
    const form=new URLSearchParams({'f.req':JSON.stringify([[[RPC,JSON.stringify([nativeConversation,identity?.requested_limit]),null,'generic']]])});
    const result=requestIdentity(raw,'POST',form,identity?.page_url);
    return !!result && result.request_id===identity.request_id;
  }
  function normalizePacket(value, { requireTab = false } = {}) {
    if (!object(value) || value.provider !== 'gemini' || value.surface !== 'chat' || value.source !== SOURCE
      || value.history_only !== true || value.lifecycle_available !== false || value.host || value.remote_host
      || value.final !== undefined || value.state !== undefined || value.native_clock !== undefined
      || !CID.test(value.conversation_id || '') || pageId(value.url) !== value.conversation_id
      || !TOKEN.test(value.source_epoch || '') || !EPOCH.test(value.body_source_epoch || '')
      || !Number.isSafeInteger(value.request_sequence) || value.request_sequence < 1
      || !Number.isSafeInteger(value.generation_sequence) || value.generation_sequence < 0
      || !/^\d{1,30}$/.test(value.request_id || '') || !Number.isFinite(value.request_started_at) || value.request_started_at < 0
      || !Number.isFinite(value.t) || value.t < value.request_started_at
      || !['request_start', 'history_response', 'source_loss'].includes(value.event_kind)
      || typeof value.stream_optin !== 'boolean' || typeof value.body_consent !== 'boolean' || typeof value.source_available !== 'boolean'
      || requireTab && (!Number.isInteger(value.tab_id) || value.tab_id <= 0)) return null;
    const packet = Object.fromEntries(['provider','surface','source','conversation_id','url','source_epoch','body_source_epoch',
      'request_sequence','generation_sequence','request_id','request_started_at','t','event_kind','stream_optin','body_consent','source_available',
      'history_only','lifecycle_available', ...(Number.isInteger(value.tab_id) && value.tab_id > 0 ? ['tab_id'] : [])].map(key => [key,value[key]]));
    packet.url='https://gemini.google.com/app/'+value.conversation_id;
    if (value.event_kind === 'history_response') {
      if (!value.stream_optin || !value.body_consent || !value.source_available || !QUERY.test(value.native_query_id || '') || !RESPONSE.test(value.native_response_id || '')
        || typeof value.prompt !== 'string' || !value.prompt.trim() || value.prompt.length > CAPS.text
        || typeof value.text !== 'string' || !value.text.trim() || value.text.length > CAPS.text
        || value.content_format !== 'native-markdown' || !Number.isInteger(value.entry_count) || value.entry_count < 1 || value.entry_count > CAPS.entries) return null;
      Object.assign(packet, { native_query_id:value.native_query_id,native_response_id:value.native_response_id,
        prompt:value.prompt,text:value.text,entry_count:value.entry_count,content_format:value.content_format });
      if (value.native_question !== undefined) {
        const question = normalizeQuestion(value.native_question);
        if (!question) return null;
        packet.native_question = question;
      }
    } else if (value.prompt !== undefined || value.text !== undefined || value.native_query_id !== undefined || value.native_response_id !== undefined
      || value.native_question !== undefined
      || value.event_kind === 'request_start' && (!value.stream_optin || !value.body_consent || !value.source_available)
      || value.event_kind === 'source_loss' && (value.source_available || value.stream_optin)) return null;
    return packet;
  }
  function generationEndpoint(raw, method, page) {
    try { const u = new URL(raw,page); return !!pageId(page) && String(method).toUpperCase() === 'POST'
      && !u.username && !u.password && u.origin === 'https://gemini.google.com'
      && u.pathname === '/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate'; } catch (_) { return false; }
  }
  function decodeGenerationBinding(text, cid) {
    if (!CID.test(cid || '') || typeof text !== 'string' || text.length > CAPS.response) return null;
    let binding = null;
    try { for (const line of text.split('\n')) {
      const clean=line.trim(); if (!clean || clean === ")]}'" || /^\d+$/.test(clean)) continue;
      const frames=JSON.parse(clean); if (!Array.isArray(frames) || frames.length > CAPS.entries) return null;
      for (const frame of frames) {
        if (!Array.isArray(frame) || frame[0] !== 'wrb.fr' || frame[1] !== null || typeof frame[2] !== 'string') continue;
        const data=JSON.parse(frame[2]),ids=data?.[1],candidates=data?.[4];
        if (!Array.isArray(ids) || ids[0] !== 'c_'+cid || !QUERY.test(ids[1] || '')
          || !Array.isArray(candidates) || candidates.length !== 1 || !RESPONSE.test(candidates[0]?.[0] || '')) return null;
        const next={native_query_id:ids[1],native_response_id:candidates[0][0]};
        if (binding && (binding.native_query_id !== next.native_query_id || binding.native_response_id !== next.native_response_id)) return null;
        binding=next;
      }
    } } catch (_) { return null; }
    return binding;
  }
  const completionLabels = ['Good response', 'Bad response'];
  function responseFromVote(button, cid, query, exactSize) {
    const token = /BardVeMetadataKey:([A-Za-z0-9+/=]{1,10000})(?:;|$)/.exec(button.getAttribute('jslog') || '');
    if (!token) return null;
    const tuple = only(JSON.parse(atob(token[1])));
    return Array.isArray(tuple) && (!exactSize || tuple.length === exactSize)
      && tuple[0] === query && tuple[1] === 'c_' + cid && RESPONSE.test(tuple[3] || '') ? tuple[3] : null;
  }
  // The new layout puts those votes next to the presented response. Require a unique response
  // and action area in their shared container and agreement from both native vote controls.
  function adjacentResponseVotes(element, response, footer, cid, query) {
    const container = element.closest('div.response-container');
    if (!container || footer.closest('div.response-container') !== container
      || container.closest('model-response') !== response
      || only(Array.from(container.querySelectorAll('.response-footer'))) !== footer
      || only(Array.from(container.querySelectorAll('[id^="message-content-id-r_"]'))) !== element) return null;
    const actions = only(Array.from(container.querySelectorAll('message-actions')));
    if (!actions || only(Array.from(container.querySelectorAll(':scope > .response-container-footer > message-actions'))) !== actions) return null;
    const buttons = Array.from(actions.querySelectorAll('button[jslog]'));
    if (buttons.length > 100) return null;
    const votes = completionLabels.map(label => only(buttons.filter(button => button.getAttribute('aria-label') === label)));
    if (votes.some(button => !button)) return null;
    const responses = votes.map(button => responseFromVote(button, cid, query, 13));
    return responses[0] && responses[0] === responses[1] ? responses[0] : null;
  }
  function projectDOMCompletion(document, page) {
    const cid=pageId(page); if(!cid || !document?.querySelectorAll || typeof atob!=='function')return null;
    try {
      const ids=Array.from(document.querySelectorAll('[id^="message-content-id-r_"]')),element=ids.at(-1),id=element?.getAttribute('id')||'';
      const match=/^message-content-id-(r_[0-9a-f]{16})$/.exec(id),response=element?.closest?.('model-response');
      if(!match || !response || response.querySelector('[aria-busy="true"], [role="progressbar"], [role="alert"]'))return null;
      const footer=response.querySelector('.response-footer.complete');if(!footer)return null;
      const buttons = Array.from(footer.querySelectorAll('button[jslog]'));
      if (!buttons.length) {
        if (ids.length > 1000 || ids.filter(node => node.getAttribute('id') === id).length !== 1
          || only(Array.from(response.querySelectorAll('.response-footer.complete'))) !== footer) return null;
        const responseId = adjacentResponseVotes(element, response, footer, cid, match[1]);
        return responseId ? {gemini_completion_query_id:match[1],gemini_completion_response_id:responseId} : null;
      }
      const candidates=new Set();
      for(const button of buttons.slice(0,100)){
        if(!completionLabels.includes(button.getAttribute('aria-label')))continue;
        const responseId = responseFromVote(button, cid, match[1]);
        if (responseId) candidates.add(responseId);
      }
      return candidates.size===1?{gemini_completion_query_id:match[1],gemini_completion_response_id:[...candidates][0]}:null;
    }catch(_){return null;}
  }
  function currentModelResponse(document) {
    const users = Array.from(document.querySelectorAll('user-query'));
    const responses = Array.from(document.querySelectorAll('model-response'));
    const user = users.at(-1), container = user?.closest('.conversation-container');
    const response = responses.at(-1);
    return { user, container, response: (!user || container && response?.closest('.conversation-container') === container) ? response : null,
      hasNativePane: users.length > 0 || responses.length > 0 };
  }

  function normalizeDOMBody(packet) {
    if (!Object.hasOwn(packet, 'gemini_dom_query_id') && !Object.hasOwn(packet, 'gemini_dom_response_id')) return undefined;
    const { gemini_dom_query_id: query, gemini_dom_response_id: reply } = packet;
    if (packet.provider !== 'gemini' || packet.source !== 'dom' || !pageId(packet.url)
      || typeof query !== 'string' || !QUERY.test(query) || packet.turn_id || packet.prompt
      || (packet.final === true ? typeof reply !== 'string' || !RESPONSE.test(reply) : Object.hasOwn(packet, 'gemini_dom_response_id'))
      || typeof packet.final !== 'boolean') return null;
    return { url: packet.url, gemini_dom_query_id: query, ...(packet.final ? { gemini_dom_response_id: reply } : {}) };
  }

  // Busy often starts while the previous reply still renders. Bind the new user
  // and container first, then read only that container's own native reply.
  function createDOMBodyReader(document, isVisible) {
    let pageScope, baseline, baselineQuery, owner, interrupted, researchTurn;
    return {
      stop() { interrupted = owner?.container || currentModelResponse(document).container; owner = null; },
      read({ page, epoch, generating, failure, cancelled, research }) {
        const id = pageId(page), scope = currentModelResponse(document);
        const scopeKey = id ? id + ':' + epoch : '';
        if (pageScope !== scopeKey) { pageScope = scopeKey; baseline = baselineQuery = owner = interrupted = researchTurn = null; }
        const modern = !!(scope.container || scope.response?.closest('.conversation-container') || owner);
        if (!id || !EPOCH.test(epoch || '')) return { modern };
        if (research) { owner = null; if (scope.container) researchTurn = scope.container; }
        if (research || researchTurn && researchTurn === scope.container) {
          if (!generating) baseline = scope.container;
          return { modern: false };
        }
        if (failure || cancelled) { interrupted = scope.container || owner?.container; owner = null; return { modern }; }
        const { user, container, response } = scope;
        const ownUser = container && isVisible(user) && only(Array.from(container.querySelectorAll('user-query'))) === user;
        const responses = Array.from(container?.querySelectorAll('model-response') || []);
        const uniqueResponse = only(responses) === response;
        const body = only(Array.from(response?.querySelectorAll('message-content[id^="message-content-id-r_"]') || []));
        const key = body?.getAttribute('id');
        const query = key?.slice('message-content-id-'.length);
        const exactReply = uniqueResponse && typeof query === 'string' && QUERY.test(query) && isVisible(response) && isVisible(body)
          && body.closest('model-response') === response
          && only(Array.from(document.querySelectorAll('[id^="message-content-id-r_"]')).filter(node => node.getAttribute('id') === key)) === body;
        const pair = !generating && ownUser && exactReply ? projectDOMCompletion(document, page) : null;
        if (generating) {
          if (owner && (owner.container !== container || owner.user !== user || owner.response && owner.response !== response)) {
            interrupted = owner.container;
            owner = null;
          }
          const busy = Array.from(document.querySelectorAll('button[aria-label="Stop response"]')).some(isVisible)
            || !!response && (response.getAttribute('aria-busy') === 'true'
              || Array.from(response.querySelectorAll('[aria-busy="true"], [role="progressbar"]')).some(isVisible));
          if (!owner && busy && ownUser && container !== baseline && container !== interrupted
            && (responses.length === 0 || uniqueResponse) && !response?.querySelector('.response-footer.complete')) {
            owner = { container, user, response: null, query: null };
          }
          if (!owner || !exactReply || query === baselineQuery) return { modern };
          if (owner.query && owner.query !== query) { interrupted = owner.container; owner = null; return { modern }; }
          const began = !owner.query;
          owner.response = response;
          owner.query = query;
          const text = String(body.innerText || body.textContent || '').slice(0, 100000);
          return { modern, query, began, ...(text.trim() ? { body: { text, final: false, gemini_dom_query_id: query } } : {}) };
        }
        // A short idle flicker can precede the native votes. Keep the owner
        // until its own pair is visible, with no text from that interim frame.
        if (owner && (owner.container !== container || owner.user !== user || owner.response && owner.response !== response)) owner = null;
        const final = owner && owner.query === query && owner.response === response && pair?.gemini_completion_query_id === query;
        if (pair) { baseline = container; baselineQuery = pair.gemini_completion_query_id; }
        if (!final) return { modern };
        owner = null;
        const text = String(body.innerText || body.textContent || '').slice(0, 100000);
        return { modern, query, body: { text, final: true, gemini_dom_query_id: query,
          gemini_dom_response_id: pair.gemini_completion_response_id } };
      },
    };
  }

  const api = { SOURCE, CAPS, STOP_CAP, pageId, requestRoute, requestIdentity, responseMatches, selectedHistoryCandidate, decodeHistory,
    stopRoute, stopIdentity, stopAcknowledged, normalizeStopAck,
    generationEndpoint, decodeGenerationBinding, normalizePacket, projectDOMCompletion, currentModelResponse,
    normalizeDOMBody, createDOMBodyReader };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.__orchestraGeminiHistorySignals = api;
})(typeof globalThis === 'object' ? globalThis : this);
