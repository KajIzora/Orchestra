'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { assertAllowedGeminiTranscriptPath } = require('./gemini_tracker');
const { agyTranscriptFullPath } = require('./live_agy_tail_adapter');
const { reconstructProviderHistory, providerSurfaceKey } = require('./live_feed_provider_backfill');
const { agyHistoryProvenance, watchBinding, reconciledWatchFrontend, nativeDigest } = require('./agy_parent_invocation_reconciliation');
const { rawEventMatchesWatch } = require('./live_turn_normalizer');
const leases = new WeakMap();
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const pathKeys = ['transcript_path','transcriptPath','transcript_full_path'];
const directoryKeys = ['artifactDirectoryPath','artifact_directory_path'];
const optionalKeys = new Set(['source','host','remote_host','linked_at',...pathKeys,...directoryKeys,
  'agent_id','agentId','child_id','childId','subagent_id','subagentId','parent_session_id','parentSessionId',
  'parent_conversation_id','parentConversationId','parent_id','parentId','parent_tool_use_id','parentToolUseId']);
const identityKeys = ['kind','provider','surface','source','host','remote_host','session_id','sessionId',
  'conversation_id','conversationId','linked_at',...pathKeys,...directoryKeys,
  'agent_id','agentId','child_id','childId','subagent_id','subagentId','parent_session_id','parentSessionId',
  'parent_conversation_id','parentConversationId','parent_id','parentId','parent_tool_use_id','parentToolUseId'];
const laneKeys = identityKeys.slice(identityKeys.indexOf('agent_id'));
const plain = v=>v && typeof v==='object' && !Array.isArray(v)
  && [Object.prototype,null].includes(Object.getPrototypeOf(v));
const dataOnly = v=>plain(v) && Object.values(Object.getOwnPropertyDescriptors(v))
  .every(d=>Object.hasOwn(d,'value'));

function originalIdentity(watch) {
  if (!watch || typeof watch!=='object' || Array.isArray(watch)) return null;
  const identity = {};
  for (const key of identityKeys) {
    const d = Object.getOwnPropertyDescriptor(watch,key);
    if (!d) continue;
    if (Object.hasOwn(d,'value') && d.value===undefined && optionalKeys.has(key)) continue;
    if (!Object.hasOwn(d,'value') || d.value !== null && typeof d.value !== 'string') return null;
    if (typeof d.value==='string' && d.value.length>4096) return null;
    identity[key]=d.value;
  }
  return nativeDigest(identity) ? Object.freeze(identity) : null;
}
function allowedSourcePath(candidate,homeDir) {
  try {return assertAllowedGeminiTranscriptPath(candidate,homeDir);}
  catch {return assertAllowedGeminiTranscriptPath(candidate,fs.realpathSync(homeDir));}
}

function qualifiedSource(watch, homeDir) {
  const identity=originalIdentity(watch);
  if (!identity || identity.source==='ssh') throw Error('binding');
  const allowed=allowedSourcePath(agyTranscriptFullPath(identity,homeDir),homeDir);
  const realHome=fs.realpathSync(homeDir);
  const real=assertAllowedGeminiTranscriptPath(fs.realpathSync(allowed),realHome);
  // The frontends typed reconciliation admits (resolved, never the display surface) bind exactly.
  if (identity.kind==='ide_agent' && identity.provider==='gemini' && reconciledWatchFrontend(identity,real)
    && typeof identity.session_id==='string'
    && !real.endsWith(`/brain/${identity.session_id}/.system_generated/logs/transcript_full.jsonl`)) throw Error('binding');
  // Every explicitly supplied source alias must resolve to this same native
  // source; an explicit path never conceals a conflicting artifact directory.
  for (const key of [...pathKeys,...directoryKeys]) {
    if (identity[key]==null || identity[key]==='') continue;
    const p=allowedSourcePath(agyTranscriptFullPath({[key]:identity[key]},homeDir),homeDir);
    if (assertAllowedGeminiTranscriptPath(fs.realpathSync(p),realHome)!==real) throw Error('binding');
  }
  const effective={...identity};
  for (const key of pathKeys) if (Object.hasOwn(effective,key)) effective[key]=real;
  effective.transcript_path=real;
  // The qualified copy exists only in the private lease. The original watch,
  // its configured aliases and the public result are never rewritten.
  return {real,identity,effective:Object.freeze(effective)};
}

function signature(stat) {
  if (!stat.isFile() || stat.size<=0n || stat.size>BigInt(Number.MAX_SAFE_INTEGER)) throw Error('file');
  return [stat.dev,stat.ino,stat.mode,stat.size,stat.mtimeNs,stat.ctimeNs].map(String).join(':');
}
function fileIdentity(stat) {
  if (!stat.isFile()) throw Error('file');
  return [stat.dev,stat.ino,stat.mode,stat.uid,stat.gid].map(String).join(':');
}

function stableRead(source, maxBytes, homeDir) {
  const before=fs.statSync(source.real,{bigint:true}),beforeSignature=signature(before);
  const fd=fs.openSync(source.real,fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    if (signature(fs.fstatSync(fd,{bigint:true}))!==beforeSignature) throw Error('changed');
    const size=Number(before.size),length=Math.min(size,maxBytes),offset=size-length;
    const buffer=Buffer.alloc(length);
    let consumed=0;
    while (consumed<length) {
      const n=fs.readSync(fd,buffer,consumed,length-consumed,offset+consumed);
      if (!n) throw Error('partial');
      consumed+=n;
    }
    if (signature(fs.fstatSync(fd,{bigint:true}))!==beforeSignature
      || signature(fs.statSync(source.real,{bigint:true}))!==beforeSignature
      || qualifiedSource(source.identity,homeDir).real!==source.real) throw Error('changed');
    const newline=offset>0?buffer.indexOf(10):-1;
    const selected=offset>0?(newline===-1?Buffer.alloc(0):buffer.subarray(newline+1)):buffer;
    const text=selected.toString('utf8');
    if (!Buffer.from(text,'utf8').equals(selected)) throw Error('encoding');
    return {text,signature:beforeSignature,file_identity:fileIdentity(before),
      content_sha256:hash(buffer),source_sha256:hash(text),offset,length};
  } finally {fs.closeSync(fd);}
}

function loadLocalAgyHistoryWithLease(watch, {homeDir,maxBytes} = {}) {
  try {
    if (!Number.isSafeInteger(maxBytes) || maxBytes<=0 || maxBytes>16*1024*1024) return null;
    const home=path.resolve(homeDir),source=qualifiedSource(watch,home);
    const read=stableRead(source,maxBytes,home);
    const result=reconstructProviderHistory({watch:source.effective,text:read.text});
    // Source qualification is private; it must not migrate public route labels
    // simply because a formerly derived path is now explicit in that copy.
    result.surface=providerSurfaceKey(watch);
    const provenance=agyHistoryProvenance(result),query=provenance?.queries.at(-1);
    // Legacy wire reconstruction remains available; unsupported provenance
    // receives no typed source lease and cannot authorize reconciliation.
    if (!provenance || !query || query.next_user_step!=null || provenance.source_sha256!==read.source_sha256) return result;
    const originalBinding=nativeDigest(source.identity),effectiveBinding=watchBinding(source.effective);
    function sourceStatus(originalWatch) {
      const original=originalIdentity(originalWatch);
      if (!original || nativeDigest(original)!==originalBinding) return 'binding-changed';
      try {
        const now=qualifiedSource(original,home);
        if (now.real!==source.real || signature(fs.statSync(now.real,{bigint:true}))!==read.signature) return 'source-changed';
        return 'current';
      } catch {return 'source-unavailable';}
    }
    function current(originalWatch, expected) {
      if (!expected || expected.query_step!==query.user_step || expected.query_sha256!==query.user_sha256
        || sourceStatus(originalWatch)!=='current') return false;
      try {
        const now=stableRead(qualifiedSource(originalWatch,home),maxBytes,home);
        return now.signature===read.signature && now.content_sha256===read.content_sha256
          && now.source_sha256===read.source_sha256 && sourceStatus(originalWatch)==='current'
          && agyHistoryProvenance(result)===provenance;
      } catch {return false;}
    }
    function sameFile(originalWatch) {
      const original=originalIdentity(originalWatch);
      if (!original || nativeDigest(original)!==originalBinding) return false;
      try {
        const now=qualifiedSource(original,home);
        return now.real===source.real && fileIdentity(fs.statSync(now.real,{bigint:true}))===read.file_identity;
      } catch {return false;}
    }
    function qualifyHookRows(rows,originalWatch,expected) {
      if (!Array.isArray(rows) || rows.length>10000 || !current(originalWatch,expected)) return null;
      const qualified=[],rejected=[];
      for (const row of rows) {
        if (!dataOnly(row) || !Number.isSafeInteger(row.seq) || row.seq<0 || !dataOnly(row.body)) return null;
        const body=row.body;
        if (Object.hasOwn(body,'payload') && !dataOnly(body.payload)) {rejected.push(row.seq);continue;}
        const layers=[body,...(Object.hasOwn(body,'payload')?[body.payload]:[])];
        const ids=layers.flatMap(layer=>['session_id','sessionId','conversation_id','conversationId']
          .filter(k=>Object.hasOwn(layer,k)).map(k=>layer[k]));
        if (!ids.length || ids.some(id=>id!==source.identity.session_id)
          || layers.some(layer=>laneKeys.some(k=>Object.hasOwn(layer,k) && layer[k]!=null && layer[k]!=='')
            || layer.source_kind==='scan' || layer.event_source_kind==='scan')) {rejected.push(row.seq);continue;}
        const projected=[];let pathCount=0;
        try {
          for (const layer of layers) {
            const copy={...layer};
            for (const key of [...pathKeys,...directoryKeys]) {
              if (!Object.hasOwn(layer,key)) continue;
              const value=layer[key];
              if (typeof value!=='string' || !value || value.length>4096 || /[\0\r\n]/.test(value)
                || !path.isAbsolute(value)) throw Error('alias');
              const stated=allowedSourcePath(agyTranscriptFullPath({[key]:value},home),home);
              const real=assertAllowedGeminiTranscriptPath(fs.realpathSync(stated),fs.realpathSync(home));
              if (real!==source.real || fileIdentity(fs.statSync(real,{bigint:true}))!==read.file_identity) throw Error('alias');
              if (pathKeys.includes(key)) {copy[key]=source.real;pathCount++;}
              else copy[key]=path.dirname(path.dirname(path.dirname(source.real)));
            }
            projected.push(copy);
          }
          if (!pathCount) throw Error('path-only');
          const copyBody=projected[0];
          if (projected.length>1) copyBody.payload=projected[1];
          if (!rawEventMatchesWatch('gemini',copyBody,source.effective)) throw Error('authority');
          qualified.push({...row,body:copyBody});
        } catch {rejected.push(row.seq);}
      }
      // Source replacement or query/binding loss while resolving aliases cannot
      // publish old private copies. No original row/path/clock is rewritten.
      if (!current(originalWatch,expected)) return null;
      return {rows:qualified,qualified_seqs:qualified.map(row=>row.seq),rejected_seqs:rejected};
    }
    leases.set(result,Object.freeze({effective_watch:source.effective,original_binding_sha256:originalBinding,
      effective_binding_sha256:effectiveBinding,source_sha256:read.source_sha256,content_sha256:read.content_sha256,
      source_signature_sha256:hash(read.signature),query_step:query.user_step,query_sha256:query.user_sha256,
      read_offset:read.offset,read_length:read.length,sourceStatus,
      signatureCurrent:originalWatch=>sourceStatus(originalWatch)==='current',current,sameFile,qualifyHookRows}));
    return result;
  } catch {return null;}
}

function agyHistorySourceLease(result) {return leases.get(result) || null;}
module.exports={loadLocalAgyHistoryWithLease,agyHistorySourceLease};
