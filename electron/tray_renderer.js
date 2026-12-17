(() => {
  'use strict';

  const api = window.orchestraTray;
  const panel = document.getElementById('tray-panel');
  const projectsHost = document.getElementById('tray-projects');
  const emptyState = document.getElementById('tray-empty');
  const errorState = document.getElementById('tray-error');
  const openButton = document.getElementById('open-orchestra');

  const providerMarks = Object.freeze({
    claude:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6L5.6 18.4"/></svg>',
    openai:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" aria-hidden="true"><path d="M12 2.5l8.5 4.9v9.2L12 21.5 3.5 16.6V7.4z"/></svg>',
    cursor:
      '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M5 3l14.5 8.2-6.4 1.4-2.8 6.6z"/></svg>',
    gemini:
      '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2c.5 5 4.5 9 10 10-5.5 1-9.5 5-10 10-.5-5-4.5-9-10-10 5.5-1 9.5-5 10-10z"/></svg>',
    grok:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M16.8 5.6 7.2 18.4"/></svg>',
    process:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M7.5 9.5l3 2.5-3 2.5" stroke-linecap="round" stroke-linejoin="round"/><path d="M13 15h4" stroke-linecap="round"/></svg>',
    task:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="2.5"/><path d="m8 12 2.2 2.2L16 8.8"/></svg>',
  });

  const disclosureMark =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>';

  let refreshInFlight = false;
  let focusInFlight = false;
  let lastHeight = 0;
  let lastModelJson = '';
  let lastRenderedModel=null;
  function findTaskEntry(entries,id){for(const entry of entries || []){if(entry.id === id)return entry;const child=entry.kind === 'batch' && findTaskEntry(entry.tasks,id);if(child)return child;}return null;}

  // Which batch dropdowns are open. Renderer-local on purpose: keeping it out of the model means
  // expanding a batch never changes `lastModelJson`, so the 2s poll cannot collapse it, and a
  // real model change still restores what the user opened.
  const expandedBatchIds = new Set();

  function measureNaturalPanelHeight() {
    // The live project list is the only scroll container. Once the BrowserWindow
    // has been made short, flexbox can report the list's compressed viewport
    // rather than the height its rows need. Measure an unconstrained clone so a
    // short first render cannot permanently pin the panel to its minimum height.
    const measuringPanel = panel.cloneNode(true);
    measuringPanel.setAttribute('aria-hidden', 'true');
    Object.assign(measuringPanel.style, {
      position: 'fixed',
      top: '0',
      left: '-10000px',
      width: '336px',
      height: 'auto',
      maxHeight: 'none',
      overflow: 'visible',
      visibility: 'hidden',
      pointerEvents: 'none',
    });
    const measuringProjects = measuringPanel.querySelector('#tray-projects');
    if (measuringProjects) {
      Object.assign(measuringProjects.style, {
        flex: 'none',
        height: 'auto',
        maxHeight: 'none',
        overflow: 'visible',
      });
    }
    document.body.appendChild(measuringPanel);
    const height = Math.ceil(measuringPanel.getBoundingClientRect().height);
    measuringPanel.remove();
    return height;
  }

  function reportContentHeight() {
    const height = measureNaturalPanelHeight();
    if (!Number.isFinite(height) || height <= 0 || height === lastHeight) return;
    lastHeight = height;
    api.reportContentHeight(height);
  }

  function showError(message) {
    errorState.textContent = message || 'Could not load tasks.';
    errorState.hidden = false;
    requestAnimationFrame(reportContentHeight);
  }

  function clearError() {
    const wasVisible = !errorState.hidden;
    errorState.hidden = true;
    errorState.textContent = '';
    if (wasVisible) requestAnimationFrame(reportContentHeight);
  }

  function createProviderMark(task) {
    const mark = document.createElement('span');
    mark.className = 'provider-mark';
    mark.setAttribute('aria-hidden', 'true');
    mark.innerHTML = providerMarks[task.providerKind] || providerMarks.task;
    return mark;
  }

  function backgroundView(task, nowMs=Date.now()) {
    const rows=(task.backgroundTasks || []).map(t=>{
      const confirmed=t.confirmed_running === true && t.observation_state === 'confirmed_running' && t.source_status === 'available'
        && Number.isFinite(t.confirmed_ms) && t.confirmed_ms <= nowMs && nowMs-t.confirmed_ms <= 30000;
      const age=Number.isFinite(t.started_ms) && t.started_ms <= nowMs ? ageText(nowMs-t.started_ms) : '';
      const observed=Number.isFinite(t.observed_ms) && t.observed_ms <= nowMs ? ageText(nowMs-t.observed_ms)+' ago' : '';
      return {...t,confirmed,age,observation:confirmed ? 'Confirmed running' : `Last observed ${observed}${t.source_status === 'unavailable' ? ' · source unavailable' : ' · current state unconfirmed'}`};
    });
    const running=rows.filter(t=>t.confirmed).length,retained=rows.length-running;
    return {rows,label:!rows.length && task.backgroundSourceStatus==='unavailable' ? 'Background work unavailable' : !rows.length && task.backgroundSourceStatus==='pending' ? 'Checking background work' : [running ? `${running} running` : '',retained ? `${retained} last observed` : '',
      rows.length && task.backgroundSourceStatus==='unavailable' ? 'list may be incomplete' : ''].filter(Boolean).join(' · ')};
  }

  function ageText(ms) {
    const minutes=Math.floor(Math.max(0,ms)/60000);
    return minutes < 1 ? `${Math.floor(ms/1000)}s` : minutes < 60 ? `${minutes}m` : `${Math.floor(minutes/60)}h ${minutes%60}m`;
  }

  function extraUsageText(extra,nowMs=Date.now()) {
    if(!extra || extra.source !== 'claude-usage-cache' || extra.quota_scope !== 'current-local-native-sign-in'
      || extra.execution_account_verified !== false || !Number.isSafeInteger(extra.used_minor) || extra.used_minor < 0
      || !Number.isSafeInteger(extra.decimal_places) || extra.decimal_places < 0 || extra.decimal_places > 4
      || typeof extra.currency !== 'string' || !/^[A-Z]{3}$/.test(extra.currency) || !/^[a-f0-9]{64}$/.test(extra.generation_sha256 || ''))return '';
    const at=Date.parse(extra.observed_at),expiry=Date.parse(extra.expires_at);
    if(!Number.isFinite(at) || at > nowMs || !Number.isFinite(expiry) || expiry <= nowMs || expiry <= at || expiry-at > 750000)return '';
    const digits=String(extra.used_minor).padStart(extra.decimal_places+1,'0');
    const amount=extra.decimal_places ? digits.slice(0,-extra.decimal_places)+'.'+digits.slice(-extra.decimal_places) : digits;
    return `Extra usage: ${extra.currency === 'USD' ? '$'+amount : amount+' '+extra.currency} spent`;
  }

  function backgroundTooltip(background){return background.rows.map(t=>`${t.description || 'Background work'} · ${t.kind || 'background'}${t.age ? ' · age '+t.age : ''}\n${t.observation}${t.command ? '\n'+t.command : ''}`).join('\n\n');}

  // Background work on a row: a count chip at the row's end for what the census confirms running (its dot fades), and a
  // line for the rest (last observed, unavailable, still checking). Re-run every 2 s, so confirmation decays in place.
  function syncBackground(row, task) {
    const background=backgroundView(task),running=background.rows.filter(t=>t.confirmed).length;
    const rest=!background.rows.length ? background.label : [background.rows.length-running ? `${background.rows.length-running} last observed` : '',
      task.backgroundSourceStatus==='unavailable' ? 'list may be incomplete' : ''].filter(Boolean).join(' · ');
    let label=row.querySelector('.task-background'),chip=row.querySelector('.running-chip');
    if(rest && !label){label=document.createElement('span');label.className='task-background';row.querySelector('.task-copy').appendChild(label);}
    if(label){label.hidden=!rest;label.textContent=rest;label.title=backgroundTooltip(background);}
    if(running && !chip){
      chip=document.createElement('span');chip.className='running-chip';
      const dot=document.createElement('span');dot.className='running-dot';
      chip.append(dot,document.createElement('span'));row.appendChild(chip);
    }
    if(chip){chip.hidden=!running;chip.lastChild.textContent=String(running);chip.title=`${running} running in the background\n\n${backgroundTooltip(background)}`;}
    row.classList.toggle('has-running-background',running > 0);
    if(background.rows.length || background.label)row.dataset.background='1';
  }

  // The row's hover card. The Linux host draws it as its own window beside the panel and the Electron
  // menu bar as a second window (electron/main.cjs); with neither, the same content is a native tooltip.
  let hoverTimer = 0;

  function rowHover(task) {
    const hover=task.hover || {todo:[],autoContext:'',usage:[]};
    const commands=backgroundView(task).rows.filter(t=>t.confirmed).map(t=>({description:t.description || '',command:t.command || ''}));
    return {todo:hover.todo || [],autoContext:hover.autoContext || '',commands,usage:hover.usage || []};
  }

  function hoverPlainText(hover) {
    return [
      hover.todo.join('\n'),
      hover.autoContext && `Auto context:\n${hover.autoContext}`,
      hover.commands.length && `Running in background:\n${hover.commands.map((c) => `• ${c.description ? `${c.description}\n  ` : ''}${c.command}`).join('\n')}`,
      hover.usage.length && `Usage:\n${hover.usage.map((u) => `${u.label} ${u.value}${u.note ? ` · ${u.note}` : ''}`).join('\n')}`,
    ].filter(Boolean).join('\n\n');
  }

  function hideHover() {
    window.clearTimeout(hoverTimer);
    hoverTimer = 0;
    if (typeof api.hideHover === 'function') api.hideHover();
  }

  function attachHover(row, task) {
    const hover = rowHover(task);
    if (!hover.todo.length && !hover.autoContext && !hover.commands.length && !hover.usage.length) return;
    if (typeof api.showHover !== 'function') {
      row.title = hoverPlainText(hover);
      return;
    }
    row.addEventListener('mouseenter', () => {
      window.clearTimeout(hoverTimer);
      hoverTimer = window.setTimeout(() => {
        const rect = row.getBoundingClientRect();
        // Built at show time, so the running list is what the census confirms now.
        api.showHover({ top: rect.top, bottom: rect.bottom }, rowHover(task));
      }, 300);
    });
    row.addEventListener('mouseleave', hideHover);
  }

  function appendLiveMetadata(copy, task, row) {
    syncBackground(row, task);
    if(Number.isInteger(task.activeChildren) && task.activeChildren > 0){const children=document.createElement('span');children.className='task-live-meta';children.textContent=`${task.activeChildren} active subagent${task.activeChildren === 1 ? '' : 's'}`;copy.appendChild(children);}
    for(const text of window.FinancialUsage?.lines(task.financial,Date.now()) || []){
      const finance=document.createElement('span');finance.className='task-financial';finance.textContent=text;
      // The live feed's own wording (public/live_feed_ui.js): whose balance it is, and only a balance not bound to the task's account says so.
      const scope=window.FinancialUsage.scopeText(task.financial);
      const unverified=task.financial.source==='chatgpt-account-plan-cache'?'':'execution account unverified · ';
      finance.title=`${scope?scope+' · ':''}${unverified}observed ${new Date(task.financial.observed_at).toLocaleString()}`;
      finance.dataset.expiresAt=task.financial.expires_at;copy.appendChild(finance);
    }
    const money=extraUsageText(task.extraUsage);
    if(money){const finance=document.createElement('span');finance.className='task-financial';finance.textContent=money;finance.title=`Current local sign-in · execution account unverified · observed ${new Date(task.extraUsage.observed_at).toLocaleString()}`;finance.dataset.expiresAt=task.extraUsage.expires_at;copy.appendChild(finance);}
  }

  function createTaskRow(project, task) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = `task-row attention-${task.attentionState}`;
    row.dataset.projectId = project.id;
    row.dataset.taskId = task.id;
    const detail = task.taskLine ? `. ${task.taskLine}` : '';
    row.setAttribute('aria-label', `${task.providerLabel}: ${task.title}${detail}`);
    row.appendChild(createProviderMark(task));

    const copy = document.createElement('span');
    copy.className = 'task-copy';

    const title = document.createElement('span');
    title.className = 'task-title';
    title.textContent = task.title;
    copy.appendChild(title);

    if (task.location) {
      const location = document.createElement('span');
      location.className = 'task-location';
      location.textContent = task.location;
      copy.appendChild(location);
    }

    if (task.taskLine) {
      const taskLine = document.createElement('span');
      taskLine.className = 'task-line';
      taskLine.textContent = task.taskLine;
      copy.appendChild(taskLine);
    }

    row.appendChild(copy);
    appendLiveMetadata(copy,task,row);
    attachHover(row, task);
    row.addEventListener('click', () => focusTask(row, project.id, task.id));
    return row;
  }

  function isBatchEntry(entry) {
    return !!entry && entry.kind === 'batch';
  }

  function setBatchExpanded(row, children, expanded) {
    row.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    row.classList.toggle('expanded', expanded);
    children.hidden = !expanded;
  }

  /**
   * A batch parent row plus its collapsed child list. Electron's native `submenu:` does not apply
   * here — the popup is plain HTML in a BrowserWindow — so the dropdown is a button that owns an
   * `aria-controls` child container.
   */
  function createBatch(project, batch) {
    const group = document.createElement('div');
    group.className = 'batch-group';
    group.dataset.batchId = batch.id;
    // The model's word for what the children add up to — unchanged, and still what checks read.
    group.dataset.batchState = batch.batchState;
    // What the row is SHOWING, which is a second thing (lib/tray_state.js
    // getCompactTrayBatchDisplay): a manual override on the parent, or the neutral monitor state
    // when nothing underneath is tracked. Same two hooks the board's row carries.
    if (batch.displayState) group.dataset.batchDisplay = batch.displayState;
    if (batch.overrideStatus) group.dataset.batchOverride = batch.overrideStatus;
    if (batch.allPassive) group.classList.add('batch-passive');

    const childrenId = `batch-children-${batch.id}`;
    const expanded = expandedBatchIds.has(batch.id);

    // An override or a passive batch has no fraction to report, so the status stands alone rather
    // than reading "Waiting · 0/0". The spoken form keeps the comma a screen reader pauses on.
    const statusParts = [batch.statusLabel, batch.countLabel].filter(Boolean);
    const statusText = statusParts.join(' · ');
    const spokenStatus = statusParts.join(', ');

    const row = document.createElement('button');
    row.type = 'button';
    row.className = `batch-row attention-${batch.attentionState}`;
    row.dataset.batchId = batch.id;
    row.setAttribute('aria-controls', childrenId);
    row.setAttribute(
      'aria-label',
      `Batch: ${batch.title}. ${spokenStatus}. Show the tasks in this batch.`
    );

    const disclosure = document.createElement('span');
    disclosure.className = 'batch-disclosure';
    disclosure.setAttribute('aria-hidden', 'true');
    disclosure.innerHTML = disclosureMark;
    row.appendChild(disclosure);

    const copy = document.createElement('span');
    copy.className = 'task-copy';

    const title = document.createElement('span');
    title.className = 'task-title';
    title.textContent = batch.title;
    copy.appendChild(title);

    const status = document.createElement('span');
    status.className = 'task-line batch-status';
    status.textContent = statusText;
    copy.appendChild(status);

    row.appendChild(copy);

    const children = document.createElement('div');
    children.className = 'batch-children task-list';
    children.id = childrenId;
    for (const task of Array.isArray(batch.tasks) ? batch.tasks : []) {
      children.appendChild(createTaskRow(project, task));
    }

    setBatchExpanded(row, children, expanded);
    row.addEventListener('click', () => {
      const next = !expandedBatchIds.has(batch.id);
      if (next) expandedBatchIds.add(batch.id);
      else expandedBatchIds.delete(batch.id);
      setBatchExpanded(row, children, next);
      requestAnimationFrame(reportContentHeight);
    });

    group.append(row, children);
    return group;
  }

  function createProject(project) {
    const section = document.createElement('section');
    section.className = 'project-group';
    section.setAttribute('aria-label', project.name);

    const heading = document.createElement('h2');
    heading.className = 'project-name';
    heading.textContent = project.name;
    section.appendChild(heading);

    const taskList = document.createElement('div');
    taskList.className = 'task-list';
    for (const task of project.tasks) {
      taskList.appendChild(
        isBatchEntry(task) ? createBatch(project, task) : createTaskRow(project, task)
      );
    }
    section.appendChild(taskList);
    return section;
  }

  function pruneExpandedBatches(projects) {
    const live = new Set();
    for (const project of projects) {
      for (const entry of Array.isArray(project?.tasks) ? project.tasks : []) {
        if (isBatchEntry(entry)) live.add(entry.id);
      }
    }
    for (const id of [...expandedBatchIds]) {
      if (!live.has(id)) expandedBatchIds.delete(id);
    }
  }

  function renderModel(model) {
    // The hovered row is about to be replaced; its card would otherwise outlive it.
    hideHover();
    lastRenderedModel=model;
    projectsHost.replaceChildren();
    const projects = Array.isArray(model?.projects) ? model.projects : [];
    pruneExpandedBatches(projects);
    for (const project of projects) {
      projectsHost.appendChild(createProject(project));
    }
    emptyState.hidden = projects.length !== 0;
    requestAnimationFrame(() => requestAnimationFrame(reportContentHeight));
  }

  async function refresh() {
    if (refreshInFlight || focusInFlight || document.hidden) return;
    refreshInFlight = true;
    try {
      const result = await api.getModel();
      if (!result?.ok) {
        showError(result?.error);
        return;
      }
      clearError();
      const modelJson = JSON.stringify(result.model);
      if (modelJson !== lastModelJson) {
        lastModelJson = modelJson;
        renderModel(result.model);
      }
    } catch {
      showError('Could not load tasks.');
    } finally {
      refreshInFlight = false;
    }
  }

  async function focusTask(row, projectId, taskId) {
    if (focusInFlight) return;
    focusInFlight = true;
    row.disabled = true;
    clearError();
    try {
      const result = await api.focusTask(projectId, taskId);
      if (!result?.ok) {
        showError(result?.error || 'Could not focus this task.');
      }
    } catch {
      showError('Could not focus this task.');
    } finally {
      row.disabled = false;
      focusInFlight = false;
    }
  }

  openButton.addEventListener('click', () => {
    api.openMain().catch(() => showError('Could not open Orchestra.'));
  });

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    api.hide();
  });

  // NOTE: there is deliberately no pointer-based dismissal here. An earlier version hid the panel
  // once the pointer had been inside it and then moved away, because the panel is shown with
  // showInactive() (electron/main.cjs showTrayPanel) and so never blurs. That made the panel
  // vanish when the user merely moved the mouse to the desktop, without clicking anything.
  // Dismissal is click- and key-driven instead: the tray icon toggles, Escape closes, focusing
  // another Orchestra window closes, and clicking any other menu bar item or activating another
  // app closes via the notifications in main.cjs (subscribeTrayForeignClickDismissal).

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refresh();
  });
  window.addEventListener('focus', refresh);

  // The main process re-derives the arrow position whenever it moves or resizes the window.
  if (typeof api.onArrow === 'function') {
    api.onArrow((arrow) => {
      const x = Number(arrow?.x);
      if (Number.isFinite(x) && x >= 0) {
        document.documentElement.style.setProperty('--arrow-x', `${Math.round(x)}px`);
      }
      document.body.dataset.placement = arrow?.placement === 'above' ? 'above' : 'below';
    });
  }

  const resizeObserver = new ResizeObserver(reportContentHeight);
  resizeObserver.observe(panel);
  window.setInterval(()=>{
    if(document.hidden)return;
    for(const finance of document.querySelectorAll('.task-financial[data-expires-at]'))if(Date.parse(finance.dataset.expiresAt) <= Date.now())finance.remove();
    // Decay confirmation even if the backend stops responding.
    for(const row of document.querySelectorAll('.task-row[data-background]')){
      const project=lastRenderedModel?.projects?.find(p=>p.id === row.dataset.projectId);
      const task=project && findTaskEntry(project.tasks,row.dataset.taskId);
      if(task)syncBackground(row,task);
    }
    refresh();
  }, 2_000);
  refresh();
})();
