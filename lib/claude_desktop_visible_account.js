'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { desktopCancellationWatch } = require('./claude_desktop_cancellation');
const { bindingKeyForWatch } = require('./live_feed_archive_store');
const { readOwnedNativeFile } = require('./claude_desktop_context_window_source');
const { nativeAxDumpSource } = require('./native_ax_dump_source');

const SOURCE = 'claude-desktop-visible-settings';
const SCOPE = 'signed-in-desktop-settings-snapshot';
const MAX_AGE_MS = 75000;
const execFileAsync = promisify(execFile);
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const PAGE = /^https:\/\/claude\.ai\/epitaxy\/(local_[a-f0-9-]{36})#settings\/(usage|billing)$/;
const CLOUD_PAGE = /^https:\/\/claude\.ai\/epitaxy\/(session_[A-Za-z0-9]{1,160})#settings\/(usage|billing)$/;
const DOLLARS = /^\$(?:0|[1-9]\d{0,8}|[1-9]\d{0,2}(?:,\d{3}){1,2})(?:\.\d{2})?$/;
const DATE = /^(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (?:[1-9]|[12]\d|3[01]), 20\d{2}$/;
const RESET = /^Resets (?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday) (?:[1-9]|1[0-2]):[0-5]\d [AP]M$/;
const sha = value => createHash('sha256').update(value).digest('hex');
const headingRow = title => ({role:'AXHeading',title});
const staticRow = value_preview => ({role:'AXStaticText',value_preview});
const roleRow = role => ({role});
const CREDIT_COLUMNS = ['Credit type','Granted','Spent','Remaining'];
const PURCHASED_CELLS = ['Purchased','Not available','Not available',null];
const cell = value => [roleRow('AXCell'),staticRow(value)];
const PURCHASED_TABLE = [roleRow('AXTable'),roleRow('AXRow'),...CREDIT_COLUMNS.flatMap(cell),
  roleRow('AXRow'),...PURCHASED_CELLS.flatMap(cell),
  ...CREDIT_COLUMNS.flatMap((name,i)=>[roleRow('AXColumn'),...cell(name),...cell(PURCHASED_CELLS[i])])];
const PURCHASED_HEADER_MIRROR = [roleRow('AXGroup'),...CREDIT_COLUMNS.flatMap(cell)];
const SPEND_TITLE = 'Monthly spend limit';
const MONTHLY_SPEND = [headingRow(SPEND_TITLE),staticRow(SPEND_TITLE),roleRow('AXGroup'),
  staticRow(null),staticRow(' of '),staticRow(null),staticRow(' this month')];
const BALANCE_HELP = 'Buy usage credits so you can keep using Claude when you hit a plan limit. Your monthly spend limit still applies.';
const BALANCE_TITLE = 'Usage credits ' + BALANCE_HELP;
const BILLING_BALANCE = [headingRow(BALANCE_TITLE),staticRow('Usage credits'),staticRow(BALANCE_HELP),
  {role:'AXGroup',title:null,description:null},roleRow('AXGroup'),staticRow(null),roleRow('AXGroup'),staticRow('Current balance')];
const nonemptyLabel = value => typeof value === 'string' && value.trim() && value !== 'missing value';

function label(row) {
  return [row?.title, row?.description, row?.value_preview].find(nonemptyLabel) || '';
}

function hasLabel(row, expected) {
  return [row?.title,row?.description,row?.value_preview].some(value=>typeof value === 'string' && value.trim() === expected);
}

function amount(text) {
  if (typeof text !== 'string' || !DOLLARS.test(text)) return null;
  const [whole, cents = '00'] = text.slice(1).replaceAll(',','').split('.');
  return Number(whole) * 100 + Number(cents);
}

function unique(rows, predicate) {
  const matches = rows.filter(predicate);
  return matches.length === 1 ? matches[0] : null;
}

// The ordered reader keeps the AX structural roles and the exact operands.
// A null operand in a pattern denotes a dollar literal in that AX attribute.
function desktopAmountBlock(rows, start, pattern) {
  if (start < 0 || rows.length - start < pattern.length) return null;
  const block = [];
  for (const [offset, expected] of pattern.entries()) {
    const row = rows[start + offset], retained = {};
    if (!row) return null;
    // AXValue supplies the static operands, including the literal spend
    // separators. Title or description may repeat the same label on that node.
    const text = typeof row.value_preview === 'string' ? row.value_preview.trim() : '';
    if (expected.role === 'AXStaticText'
      && [row.title,row.description].some(value=>nonemptyLabel(value) && value.trim() !== text)) return null;
    if (Object.keys(expected).length === 1 && label(row)) return null;
    for (const [attribute, literal] of Object.entries(expected)) {
      const value = row?.[attribute];
      if (literal === null ? amount(value) === null : value !== literal) return null;
      retained[attribute] = value;
    }
    block.push(retained);
  }
  return block;
}

function purchasedTableBlock(section) {
  if (section.length > 80 || section.filter(r=>r.role === 'AXRow').length !== 2
    || section.filter(r=>r.role === 'AXColumn').length !== 4
    || section.filter(r=>hasLabel(r,'Purchased')).length !== 2) return null;
  const table = unique(section,r=>r.role === 'AXTable'), start = section.indexOf(table);
  const block = desktopAmountBlock(section,start,PURCHASED_TABLE);
  if (!block) return null;
  const remaining = section.filter(r=>hasLabel(r,'Remaining'));
  const hasHeaderMirror = desktopAmountBlock(section,start + block.length,PURCHASED_HEADER_MIRROR);
  return remaining.length === (hasHeaderMirror ? 3 : 2) ? block : null;
}

function cloudUsageAmounts(rows, afterUsage, credits, spend, values, evidence) {
  if (credits > afterUsage) {
    const next = rows.findIndex((row,index)=>index > credits && row.role === 'AXHeading');
    const section = rows.slice(credits + 1,next < 0 ? rows.length : next);
    const block = purchasedTableBlock(section);
    if (block) {
      const [rowAmount,columnAmount] = block.map(row=>amount(row.value_preview)).filter(value=>value!==null);
      if (rowAmount === columnAmount) {
        values.purchased_credit_remaining_minor = rowAmount;
        evidence?.push(headingRow('Usage credits'),...block);
      }
    }
  }
  if (spend <= Math.max(afterUsage,credits)) return;
  const next = rows.findIndex((row,index)=>index > spend && row.role === 'AXHeading');
  const section = rows.slice(spend,next < 0 ? rows.length : next);
  const block = desktopAmountBlock(section,0,MONTHLY_SPEND);
  if (!unique(section,row=>hasLabel(row,'of')) || !unique(section,row=>hasLabel(row,'this month'))) return;
  if (block) {
    const [used,limit] = block.map(row=>amount(row.value_preview)).filter(value=>value!==null);
    values.extra_usage = {used_minor:used,limit_minor:limit};
    evidence?.push(...block);
  }
}

function cloudBillingBalance(rows, payment, start, invoices, values, evidence) {
  if (start <= payment || invoices <= start || invoices - start > 24) return;
  const section = rows.slice(start,invoices);
  if (section.slice(1).some(row=>row.role === 'AXHeading')
    || !unique(section,row=>hasLabel(row,'Current balance'))) return;
  const block = desktopAmountBlock(section,0,BILLING_BALANCE);
  if (!block) return;
  const [group] = block.filter(row=>amount(row.title)!==null);
  const [display] = block.filter(row=>amount(row.value_preview)!==null);
  if (group.title !== group.description || group.title !== display.value_preview) return;
  values.credit_balance_minor = amount(group.title);
  evidence?.push(...block,headingRow('Invoices'));
}

function projectDesktopSettings(rows, { cloud = false, paneEvidence = null } = {}) {
  if (!Array.isArray(rows) || rows.length > 2000) return null;
  const web = unique(rows, row => row.role === 'AXWebArea' && /^https:\/\/claude\.ai\//.test(row.url));
  const route = (cloud ? CLOUD_PAGE : PAGE).exec(web?.url || '');
  if (!route || (!cloud && !UUID.test(route[1].slice(6)))) return null;
  const [, outer, pane] = route;
  const heading = text => rows.indexOf(unique(rows, row => row.role === 'AXHeading' && label(row) === text));
  const textRows = (start, end) => rows.slice(start, end)
    .filter(r => ['AXStaticText','AXGroup'].includes(r.role)).filter(r => label(r))
    .filter((row, i, all) => i === 0 || label(row) !== label(all[i - 1]));
  const text = (start, end) => textRows(start,end).map(label);
  const sectionRows = (start, next, maximum = 30) => start < 0 || next < start ? [] : textRows(start + 1, Math.min(next, start + maximum));
  const section = (...args) => sectionRows(...args).map(label);
  const after = (labels, name) => labels.filter(x => x === name).length === 1 ? labels[labels.indexOf(name) + 1] : null;
  const values = {};

  if (pane === 'usage') {
    const top = heading('Usage');
    if (top < 0) return null;
    const start = heading('Your usage'), next = heading('Limit resets');
    const weekly = section(start, next);
    const meter = start >= 0 && next > start && unique(rows.slice(start, next), row =>
      ['AXLevelIndicator','AXProgressIndicator'].includes(row.role)
        && [row.title,row.description].includes('This week'));
    const shown = unique(cloud ? [...new Set([...weekly, meter?.value_description])] : weekly,
      value => /^\d{1,3}% used$/.test(value || ''));
    const reset = unique(weekly, value => RESET.test(value));
    if (meter && shown && reset && (!cloud || /^\d+(?:\.\d+)?$/.test(String(meter.value_preview)))
      && +shown.split('%')[0] <= 100
      && [Number(meter.value_preview),Number(meter.value_preview) * 100].includes(+shown.split('%')[0])) values.weekly = { used_percent:+shown.split('%')[0], reset };
    if (cloud && paneEvidence && values.weekly) {
      const selected = new Set(sectionRows(start,next).filter(row => [shown,reset].includes(label(row))));
      selected.add(meter);
      const settingRows = rows.slice(start + 1,next).filter(row => selected.has(row)).map(row => row === meter
        ? { role:row.role,description:'This week',value_preview:row.value_preview,
          ...(row.value_description === shown ? {value_description:row.value_description}:{}) }
        : { role:row.role,title:label(row) });
      paneEvidence.push({role:'AXWebArea',url:web.url},{role:'AXHeading',title:'Usage'},
        {role:'AXHeading',title:'Your usage'},...settingRows,{role:'AXHeading',title:'Limit resets'});
    }
    if (cloud) {
      cloudUsageAmounts(rows,Math.max(top,next),heading('Usage credits'),heading(SPEND_TITLE),values,paneEvidence?.length ? paneEvidence : null);
    } else {
      const creditsStart = heading('Usage credits'), spendStart = heading('Monthly spend limit');
      const credits = section(creditsStart, spendStart);
      const amounts = [...new Set(credits.filter(value => amount(value) !== null))];
      const balance = amounts.length === 1 ? amounts[0] : null;
      if (balance) values.credit_balance_minor = amount(balance);
      const spend = spendStart >= 0 ? text(spendStart + 1, spendStart + 14).join(' ') : '';
      const monthly = [...spend.matchAll(/(\$[0-9,.]+)\s+of\s+(\$[0-9,.]+)\s+this month/g)];
      if (monthly.length === 1) {
        const [used, limit] = monthly[0].slice(1).map(amount);
        if (used !== null && limit !== null) values.extra_usage = { used_minor:used, limit_minor:limit };
      }
    }
  } else {
    const top = heading('Billing'), api = heading('API credits'), payment = heading('Payment');
    if (top < 0 || (cloud && (api <= top || payment <= api))) return null;
    const plan = section(top, api < 0 ? payment : api, 20);
    const renew = unique(plan, value => /^Your subscription will auto renew on .+\.$/.test(value));
    const renewal = renew?.slice('Your subscription will auto renew on '.length, -1);
    if (DATE.test(renewal || '')) values.billing_period = { next_renewal:renewal };
    const credits = section(api, payment);
    const monthlyLabel = after(credits,'Monthly credit');
    const nextLabel = after(credits,'Next credit');
    // Some AX presentations omit the caption node and leave the value at the
    // end of the same bounded API credits section.
    const monthly = amount(monthlyLabel || '') ?? (cloud ? null : amount(unique(credits,x=>amount(x)!==null) || ''));
    const next = DATE.test(nextLabel || '') ? nextLabel : cloud ? null : unique(credits,x=>DATE.test(x));
    if (monthly !== null && DATE.test(next || '')) values.ai_credits = { monthly_minor:monthly, next_credit:next };
    if (cloud && paneEvidence && values.billing_period && values.ai_credits) {
      const consumed = sectionRows(api,payment);
      const indices = ['Monthly credit','Next credit'].flatMap(name=>{
        const at = credits.indexOf(name);
        return [at,at+1];
      });
      const captions = consumed.filter((_,i)=>indices.includes(i)).map(row=>({role:row.role,title:label(row)}));
      paneEvidence.push({role:'AXWebArea',url:web.url},{role:'AXHeading',title:'Billing'},
        {role:'AXStaticText',title:renew},{role:'AXHeading',title:'API credits'},...captions,{role:'AXHeading',title:'Payment'});
    }
    if (cloud) {
      cloudBillingBalance(rows,payment,heading(BALANCE_TITLE),heading('Invoices'),values,paneEvidence?.length ? paneEvidence : null);
    } else {
      const start = rows.findIndex((row, i) => i > payment && row.role === 'AXHeading' && /^Usage credits(?:\s|$)/.test(label(row)));
      const end = heading('Invoices');
      const balances = section(start, end, 24);
      const labelAt = balances.indexOf('Current balance');
      const adjacent = labelAt >= 0 ? amount(balances[labelAt - 1] || '') : null;
      const amounts = [...new Set(balances.filter(value => amount(value) !== null))];
      const balance = adjacent ?? (amounts.length === 1 ? amount(amounts[0]) : null);
      if (balance !== null) values.credit_balance_minor = balance;
    }
  }
  return Object.keys(values).length ? { outer, pane, currency:'USD', ...values } : null;
}

function resolveDesktopSession(home, outer, watch) {
  // SSH tracking was cut (2026-11-18): a Desktop-over-SSH watch resolves no local Desktop session.
  if (watch.source === 'ssh') return null;
  if (watch.transcript_path !== path.join(home,'.claude/projects',
    watch.workspace_path.replace(/[^A-Za-z0-9]/g,'-'),watch.session_id + '.jsonl')) return null;
  const root = path.join(home,'Library/Application Support/Claude/claude-code-sessions');
  const entries = dir => fs.readdirSync(dir, { withFileTypes:true }).filter(e=>e.isDirectory() && UUID.test(e.name));
  const accounts = entries(root), matches = [];
  if (accounts.length > 64) return null;
  for (const account of accounts) {
    const base = path.join(root,account.name), orgs = entries(base);
    if (orgs.length > 64) return null;
    for (const org of orgs) {
      const p = path.join(base,org.name,outer + '.json');
      if (!fs.existsSync(p)) continue;
      const owned = readOwnedNativeFile(p,512 * 1024);
      if (!owned) return null;
      const meta = JSON.parse(owned.bytes);
      if (meta.sessionId !== outer || meta.cliSessionId !== watch.session_id || meta.cwd !== watch.workspace_path
        || meta.originCwd !== watch.workspace_path || meta.isArchived === true
        || !Number.isFinite(new Date(meta.createdAt).getTime())) return null;
      if (meta.sshConfig || meta.sshRemoteTranscriptPath || meta.sshHost || meta.remoteHost) return null;
      matches.push(sha(JSON.stringify([account.name,org.name,outer,meta.cliSessionId,meta.originCwd,meta.createdAt,watch.source,watch.host])));
    }
  }
  return matches.length === 1 ? matches[0] : null;
}

async function readDesktopSettings({ cloud = false } = {}) {
  if (process.platform !== 'darwin') return null;
  const { stdout } = await execFileAsync('/usr/bin/swift',[nativeAxDumpSource(),'--app',cloud?'com.anthropic.claudefordesktop':'Claude',
    ...(cloud?['--level-indicator-details']:[]),'--title-suffix','Claude','--all-roles','--ordered','--max-depth','25','--json','--value-preview-max','180'],
  { timeout:12000,maxBuffer:512 * 1024 });
  return JSON.parse(stdout);
}

function createDesktopVisibleAccount({ findTask, readRows = readDesktopSettings,
  resolveSession = resolveDesktopSession, home = os.homedir(), now = Date.now, observe = null } = {}) {
  const records = new WeakMap(), pending = new WeakMap();
  let reading = null;
  const watchFor = task => task.watch_tracking || task.completed_watch_tracking;
  const binding = (task,watch) => JSON.stringify([bindingKeyForWatch(watch),watch?.linked_at,watch?.source_epoch,watch?.workspace_path]);
  const slot = (task,watch) => task.watch_tracking === watch ? 'active' : 'completed';
  const eligible = (task,watch) => findTask(task.id) === task && desktopCancellationWatch(watch) && watch.stream_optin !== false;
  function notify(task,watch,input,output) {
    try { observe?.('retained-source-input',{task_id:task.id,watch,source_kind:SOURCE,input,output}); }
    catch { /* Recording cannot grant or withdraw a source. */ }
  }
  function dropSnapshot(task) {
    const before = records.get(task);
    records.delete(task);
    if (before) notify(task,before.watch,null,null);
  }
  function revoke(task) {
    pending.delete(task);
    dropSnapshot(task);
  }
  function get(task, at = now()) {
    const record = records.get(task);
    if (!record) return null;
    const watch = watchFor(task);
    if (!eligible(task,watch) || task.created_at !== record.created || record.key !== binding(task,watch)) {
      revoke(task);
      return null;
    }
    const current = Object.values(record.panes).filter(row => at >= row.at && at < row.at + MAX_AGE_MS);
    if (!current.length) { dropSnapshot(task); return null; }
    return {source:SOURCE,scope:SCOPE,execution_account_verified:false,
      session_id:watch.session_id,task_id:task.id,watch_binding:JSON.stringify(watch),
      snapshots:current.map(({at,values})=>({ ...values, observed_at:new Date(at).toISOString(), expires_at_ms:at + MAX_AGE_MS }))};
  }
  function refresh(task) {
    const watch = watchFor(task);
    if (!eligible(task,watch)) return Promise.resolve(null);
    const key = binding(task,watch);
    const watchSlot = slot(task,watch);
    const existing = pending.get(task);
    if (existing && existing.key === key && existing.created === task.created_at) return existing.promise;
    if (reading) return Promise.resolve({busy:true});
    const operation = {at:now(),key,created:task.created_at,watch,slot:watchSlot};
    pending.set(task,operation);
    reading = operation;
    operation.promise = acquire(task,watch,operation);
    return operation.promise;
  }
  async function acquire(task,watch,operation) {
    const {at,key,created,slot:watchSlot} = operation;
    try {
      const value = projectDesktopSettings(await readRows());
      const end = now();
      const current = watchFor(task);
      if (pending.get(task) !== operation || !eligible(task,current)
        || task.created_at !== created || key !== binding(task,current)) return null;
      const owner = value && resolveSession(home,value.outer,watch);
      if (!owner || !Number.isFinite(at) || !Number.isFinite(end) || end < at || end - at >= MAX_AGE_MS) {
        revoke(task); return null;
      }
      const previous = records.get(task);
      const { pane, outer, ...values } = value;
      const panes = previous?.owner === owner && previous.key === key
        ? { ...previous.panes } : {};
      panes[pane] = { at, values:{...values,pane} };
      records.set(task,{ watch,created,key,owner,panes,slot:watchSlot });
      const result = get(task,end);
      notify(task,watch,{ ...value, observed_at:new Date(at).toISOString() },result);
      return result;
    } catch {
      if (pending.get(task) === operation) revoke(task);
      return null;
    } finally {
      if (reading === operation) reading = null;
      if (pending.get(task) === operation) pending.delete(task);
    }
  }
  return { refresh, get, revoke };
}

module.exports = { createDesktopVisibleAccount, projectDesktopSettings, SOURCE, SCOPE, MAX_AGE_MS };
