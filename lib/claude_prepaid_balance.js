'use strict';

// Native CLI317 QNe / Ft teleport-org: one first-party GET, never a purchase,
// OAuth refresh, browser cookie read or execution-account assertion. The native
// Gs formatter defines this selected USD amount as integer cents.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const crypto = require('node:crypto');
const { types } = require('node:util');
const leases = require('./claude_account_limits');

const SOURCE = 'claude-native-prepaid-balance';
const ENDPOINT = '/api/oauth/organizations/:orgUUID/prepaid/credits';
const MIN_INTERVAL_MS = 60000, MAX_AGE_MS = 750000, TIMEOUT_MS = 5000;
const MAX_RESPONSE_BYTES = 65536, SHA = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const clone = value => JSON.parse(JSON.stringify(value));
const plain = value => !!value && typeof value === 'object' && !Array.isArray(value) && !types.isProxy(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value))
  && Reflect.ownKeys(value).every(k => typeof k === 'string' && Object.hasOwn(Object.getOwnPropertyDescriptor(value, k), 'value'));
const stamp = s => [s.dev,s.ino,s.uid,s.mode,s.size,s.mtimeMs,s.ctimeMs].join(':');
const OVERRIDES = ['CLAUDE_CONFIG_DIR','CLAUDE_CODE_ORGANIZATION_UUID','CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR','CLAUDE_CODE_OAUTH_REFRESH_TOKEN','CLAUDE_CODE_SESSION_ACCESS_TOKEN',
  'CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR','ANTHROPIC_API_KEY','ANTHROPIC_AUTH_TOKEN','ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_CUSTOM_OAUTH_URL','CLAUDE_CODE_USE_BEDROCK','CLAUDE_CODE_USE_VERTEX','CLAUDE_CODE_USE_FOUNDRY',
  'HTTPS_PROXY','https_proxy','HTTP_PROXY','http_proxy','ALL_PROXY','all_proxy','SSL_CERT_FILE','SSL_CERT_DIR','NODE_EXTRA_CA_CERTS','NODE_TLS_REJECT_UNAUTHORIZED'];

function readNativeAccount(homeDir = os.homedir()) {
  const file = path.join(homeDir,'.claude.json');
  let fd;
  try {
    const before=fs.lstatSync(file);
    if(!before.isFile() || before.isSymbolicLink() || before.uid!==process.getuid() || before.nlink!==1 || before.size>8388608)return null;
    fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
    if(stamp(before)!==stamp(fs.fstatSync(fd)))return null;
    const account=JSON.parse(fs.readFileSync(fd,'utf8')).oauthAccount;
    if(stamp(before)!==stamp(fs.fstatSync(fd)) || stamp(before)!==stamp(fs.lstatSync(file)))return null;
    if(!plain(account) || !UUID.test(account.accountUuid) || !UUID.test(account.organizationUuid))return null;
    return { accountUuid:account.accountUuid, organizationUuid:account.organizationUuid,
      account_id_sha256:hash(JSON.stringify(['claude-oauth-account',account.accountUuid,account.organizationUuid])),
      proof:stamp(before) };
  } catch { return null; }
  finally { if(fd!==undefined)try{fs.closeSync(fd);}catch{} }
}

function fetchNative({token,organizationUuid,signal}) {
  if(typeof token!=='string' || !token || /[\r\n]/.test(token) || !UUID.test(organizationUuid))return Promise.reject(Error('invalid-source'));
  return new Promise((resolve,reject)=>{
    const request=https.request({hostname:'api.anthropic.com',port:443,method:'GET',rejectUnauthorized:true,
      path:ENDPOINT.replace(':orgUUID',organizationUuid),signal,
      headers:{Authorization:'Bearer '+token,'x-organization-uuid':organizationUuid,
        'anthropic-version':'2023-06-01','Content-Type':'application/json'}},response=>{
      const parts=[];let size=0;
      response.on('data',chunk=>{size+=chunk.length;if(size>MAX_RESPONSE_BYTES){request.destroy(Error('response-bound'));return;}parts.push(chunk);});
      response.on('end',()=>{
        if(size>MAX_RESPONSE_BYTES)return;
        const raw=Buffer.concat(parts).toString('utf8');
        if(response.statusCode!==200)return resolve({status:response.statusCode,retry_after:response.headers['retry-after']||null});
        try {resolve({status:200,body:JSON.parse(raw),raw});}catch{reject(Error('invalid-json'));}
      });
      response.on('error',()=>reject(Error('response-failed')));
    });
    request.setTimeout(TIMEOUT_MS,()=>request.destroy(Error('timeout')));
    request.on('error',()=>reject(Error('request-failed')));
    request.end();
  });
}

function snapshotGeneration(snapshot) {
  return hash(JSON.stringify([SOURCE,ENDPOINT,snapshot.account_id_sha256,snapshot.account_subject_sha256,
    snapshot.source_lease,snapshot.acquired_at_ms,snapshot.native]));
}
function project(snapshot, nowMs) {
  if(!plain(snapshot) || Object.keys(snapshot).length!==8
    || !['source','endpoint','account_id_sha256','account_subject_sha256','source_lease','acquired_at_ms','native','generation_sha256'].every(k=>Object.hasOwn(snapshot,k))
    || snapshot.source!==SOURCE || snapshot.endpoint!==ENDPOINT
    || ![snapshot.account_id_sha256,snapshot.account_subject_sha256,snapshot.generation_sha256].every(v=>typeof v==='string'&&SHA.test(v))
    || !plain(snapshot.source_lease)||Object.keys(snapshot.source_lease).length!==4
    || !leases.sameClaudeSourceLease(snapshot.source_lease,snapshot.source_lease)
    || !Number.isSafeInteger(snapshot.acquired_at_ms) || snapshot.acquired_at_ms<=0
    || !Number.isSafeInteger(nowMs) || nowMs<snapshot.acquired_at_ms || nowMs>=snapshot.acquired_at_ms+MAX_AGE_MS
    || snapshot.source_lease.expires_at<=nowMs || !plain(snapshot.native) || Object.keys(snapshot.native).length!==2
    || snapshot.native.currency!=='USD' || !Number.isSafeInteger(snapshot.native.amount) || snapshot.native.amount<0
    || snapshot.generation_sha256!==snapshotGeneration(snapshot))return null;
  return {version:1,source:SOURCE,quota_scope:'current-local-native-sign-in',execution_account_verified:false,
    observed_at:new Date(snapshot.acquired_at_ms).toISOString(),
    expires_at:new Date(Math.min(snapshot.acquired_at_ms+MAX_AGE_MS,snapshot.source_lease.expires_at)).toISOString(),
    account_id_sha256:snapshot.account_id_sha256,generation_sha256:snapshot.generation_sha256,
    amounts:[{kind:'balance',native_kind:'prepaid-usage-credits',label:'Usage credits balance',
      native_field:'prepaid/credits.amount',value_minor:snapshot.native.amount,decimal_places:2,currency:'USD'}]};
}

function createSource(options = {}) {
  const now=options.now||Date.now,env=options.env||process.env,home=options.homeDir||os.homedir();
  const readCredentials=options.readCredentials||(()=>leases.readDefaultClaudeCredentialSources({homeDir:home}));
  const readAccount=options.readAccount||(()=>readNativeAccount(home));
  const request=options.fetchNative||fetchNative;
  const enabled=options.enabled||(()=>leases.sourceEnabled(env));
  let snapshot=null,pending=null,nextAt=-Infinity,closed=false,controller=null;
  let leaseAt=-Infinity,lease=null;
  const injected=!!(options.readCredentials&&options.readAccount&&options.fetchNative);
  const leaseMemoMs=injected?0:2000;
  function permitted(){return !closed&&enabled()&&!OVERRIDES.some(k=>env[k])
    &&(!((env.ORCHESTRA_TEST_MODE==='1')||env.NODE_TEST_CONTEXT)||injected);}
  function credentialScope(force=false){
    const at=now();let rows;
    if(force||at<leaseAt||at-leaseAt>=leaseMemoMs){
      lease=null;leaseAt=at;
      rows=readCredentials();lease=leases.claudeCredentialSourceLease(rows);
    }
    const account=readAccount();
    if(!lease||lease.expires_at<=at||!plain(account)||!UUID.test(account.accountUuid)||!UUID.test(account.organizationUuid)
      || account.account_id_sha256!==hash(JSON.stringify(['claude-oauth-account',account.accountUuid,account.organizationUuid]))
      || typeof account.proof!=='string'||!account.proof)return null;
    return {lease,account:{accountUuid:account.accountUuid,organizationUuid:account.organizationUuid,
      account_id_sha256:account.account_id_sha256,proof:account.proof},rows};
  }
  function sameOwner(a,b){return !!a&&!!b&&leases.sameClaudeSourceLease(a.lease,b.lease)
    &&a.account.account_id_sha256===b.account.account_id_sha256&&a.account.proof===b.account.proof;}
  function validFor(scope,at){return scope&&snapshot&&leases.sameClaudeSourceLease(scope.lease,snapshot.source_lease)
    &&scope.account.account_id_sha256===snapshot.account_id_sha256
    &&hash(scope.account.organizationUuid)===snapshot.account_subject_sha256&&project(snapshot,at);}
  function refresh(){
    if(pending)return pending;
    if(!permitted()){snapshot=null;return Promise.resolve({ok:false,reason:'source-disabled'});}
    if(now()<nextAt)return Promise.resolve({ok:false,reason:'read-floor'});
    const started=now();nextAt=started+MIN_INTERVAL_MS;
    pending=(async()=>{
      let before;
      try{
        before=credentialScope(true);
        if(!before||before.lease.expires_at<=started+TIMEOUT_MS)throw Error('source');
        const selected=before.rows?.find(r=>r.source===before.lease.source&&r.expiresAt===before.lease.expires_at);
        if(!selected||!Array.isArray(selected.oauth?.scopes)||!selected.oauth.scopes.includes('user:inference'))throw Error('scope');
        controller=new AbortController();
        const reply=await request({token:selected.oauth.accessToken,organizationUuid:before.account.organizationUuid,signal:controller.signal});
        const acquired=now(),after=credentialScope(true);
        if(!permitted()||!sameOwner(before,after)||acquired<started||acquired-started>TIMEOUT_MS+1000||after.lease.expires_at<=acquired)throw Error('changed');
        if(reply?.status!==200){
          if(reply?.status===429)nextAt=Math.max(nextAt,acquired+300000);
          snapshot=null;return {ok:false,reason:reply?.status===401||reply?.status===403?'credential-refused':reply?.status===429?'throttled':'endpoint-unavailable'};
        }
        if(!plain(reply.body)||reply.body.currency!=='USD'||!Number.isSafeInteger(reply.body.amount)||reply.body.amount<0)throw Error('money');
        const value={source:SOURCE,endpoint:ENDPOINT,account_id_sha256:before.account.account_id_sha256,
          account_subject_sha256:hash(before.account.organizationUuid),source_lease:clone(before.lease),
          acquired_at_ms:acquired,native:{amount:reply.body.amount,currency:reply.body.currency},generation_sha256:''};
        value.generation_sha256=snapshotGeneration(value);if(!project(value,acquired))throw Error('snapshot');
        // Optional private independent capture receives no token or request headers.
        if(options.onNativeResponse)options.onNativeResponse({body:clone(reply.body),raw:reply.raw,
          requested_at_ms:started,acquired_at_ms:acquired,snapshot:clone(value)});
        if(!permitted()||!sameOwner(after,credentialScope(true)))throw Error('changed');
        snapshot=value;return {ok:true};
      }catch{snapshot=null;return {ok:false,reason:'unqualified-source'};}
      finally{controller=null;}
    })().finally(()=>{pending=null;});
    return pending;
  }
  function read(context={}){
    if(!permitted()||!snapshot){snapshot=null;return null;}
    try{
      const before=credentialScope(),at=now(),value=validFor(before,at);
      if(!value){snapshot=null;return null;}
      const observer=context.recordingObserver||options.recordingObserver;
      if(typeof observer==='function')try{observer('claude_prepaid_snapshot',{input:clone(snapshot),output:clone(value),now_ms:at});}catch{}
      if(!permitted()||!sameOwner(before,credentialScope())||!validFor(before,now())){snapshot=null;return null;}
      return clone(value);
    }catch{snapshot=null;return null;}
  }
  return Object.freeze({refresh,read,snapshot:()=>snapshot?clone(snapshot):null,
    close(){closed=true;snapshot=null;lease=null;controller?.abort();},reset(){snapshot=null;lease=null;leaseAt=-Infinity;}});
}

module.exports={SOURCE,ENDPOINT,MIN_INTERVAL_MS,MAX_AGE_MS,TIMEOUT_MS,MAX_RESPONSE_BYTES,
  readNativeAccount,fetchNative,snapshotGeneration,project,createSource};
