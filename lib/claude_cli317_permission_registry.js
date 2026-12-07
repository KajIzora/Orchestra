'use strict';
// Private product recovery only. A signed registration preserves an actual
// canonical handoff, never live values/capabilities or a replacement source.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),F=require('./claude_cli310_fork_metadata');
const MAX_RECORDS=64,MAX_BYTES=256*1024,DIR='claude-child-permission-continuations',FILE='registrations.json',KEY='instance.key';
const copy=x=>JSON.parse(JSON.stringify(x)),digest=x=>F.hash(JSON.stringify(x));
function directory(p){const s=fs.lstatSync(p);if(!s.isDirectory()||s.isSymbolicLink()||s.uid!==process.getuid()||(s.mode&0o077)||fs.realpathSync.native(p)!==p)throw Error('private continuation directory');return s;}
function read(p,max){const fd=fs.openSync(p,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);try{const a=fs.fstatSync(fd);if(!a.isFile()||a.uid!==process.getuid()||a.nlink!==1||(a.mode&0o077)||a.size<1||a.size>max)throw Error('private continuation file');const b=Buffer.alloc(a.size);let offset=0;while(offset<b.length){const n=fs.readSync(fd,b,offset,b.length-offset,offset);if(!n)throw Error('truncated continuation');offset+=n;}const z=fs.fstatSync(fd),s=fs.lstatSync(p);if(a.dev!==z.dev||a.ino!==z.ino||a.size!==z.size||a.mtimeMs!==z.mtimeMs||a.ctimeMs!==z.ctimeMs||a.dev!==s.dev||a.ino!==s.ino||a.size!==b.length||s.isSymbolicLink())throw Error('continuation changed while read');return b;}finally{fs.closeSync(fd);}}
function createRegistry(dataDir){
 const base=fs.realpathSync.native(dataDir),bs=fs.lstatSync(base);if(!bs.isDirectory()||bs.uid!==process.getuid()||(bs.mode&0o022))throw Error('owned data directory required');
 const dir=path.join(base,DIR),file=path.join(dir,FILE),keyFile=path.join(dir,KEY);
 function exists(){try{directory(dir);return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}}
 function key(create=false){if(!exists()){if(!create)return null;fs.mkdirSync(dir,{mode:0o700});}directory(dir);try{const b=read(keyFile,32);if(b.length!==32)throw Error('continuation key');return b;}catch(e){if(e.code!=='ENOENT'||!create)throw e;const b=crypto.randomBytes(32),fd=fs.openSync(keyFile,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);try{fs.writeFileSync(fd,b);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}return b;}}
 const mac=(row,k)=>crypto.createHmac('sha256',k).update(base+'\n'+JSON.stringify(row)).digest('hex');
 function load(){if(!exists())return [];let k;try{k=key();}catch(e){if(e.code==='ENOENT')throw Error('continuation key missing');throw e;}let b;try{b=read(file,MAX_BYTES);}catch(e){if(e.code==='ENOENT')return [];throw e;}const value=JSON.parse(b);F.inert(value);if(!F.closed(value,['version','records'])||value.version!==1||!Array.isArray(value.records)||value.records.length>MAX_RECORDS)throw Error('continuation registry');const ids=new Set();for(const x of value.records){if(!F.closed(x,['record','mac'])||typeof x.mac!=='string'||!/^[a-f0-9]{64}$/.test(x.mac)||!crypto.timingSafeEqual(Buffer.from(x.mac,'hex'),Buffer.from(mac(x.record,k),'hex')))throw Error('continuation signature');const id=slot(x.record);if(ids.has(id))throw Error('duplicate continuation');ids.add(id);}return value.records;}
 function slot(r){F.inert(r);if(!F.closed(r,['task_id','task_created_at','scope','watch_sha256','resume'])||typeof r.scope!=='string'||!/^[a-f0-9]{64}$/.test(r.scope)||r.task_id!==r.resume.task_id||r.task_created_at!==r.resume.task_created_at||!/^[a-f0-9]{64}$/.test(r.watch_sha256))throw Error('continuation record');return JSON.stringify([r.task_id,r.task_created_at,r.resume.child_id]);}
 function write(records,k){const b=Buffer.from(JSON.stringify({version:1,records}));if(records.length>MAX_RECORDS||b.length>MAX_BYTES)throw Error('continuation capacity');directory(dir);const tmp=path.join(dir,'.registration-'+crypto.randomUUID()),fd=fs.openSync(tmp,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);try{fs.writeFileSync(fd,b);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}try{fs.renameSync(tmp,file);const d=fs.openSync(dir,fs.constants.O_RDONLY);try{fs.fsyncSync(d);}finally{fs.closeSync(d);}}finally{try{fs.unlinkSync(tmp);}catch(e){if(e.code!=='ENOENT')throw e;}}}
 return Object.freeze({
  get(taskId,generation,childId){const id=JSON.stringify([taskId,generation,childId]);return copy(load().find(x=>slot(x.record)===id)?.record??null);},
  put(record){const row=copy(record),id=slot(row),records=load(),k=key(true),out=records.filter(x=>slot(x.record)!==id);out.push({record:row,mac:mac(row,k)});write(out,k);},
  revoke(taskId){const records=load(),next=records.filter(x=>x.record.task_id!==taskId);if(next.length!==records.length)write(next,key());},
  current(record){const x=this.get(record.task_id,record.task_created_at,record.resume.child_id);return !!x&&digest(x)===digest(record);}
 });
}
module.exports={createRegistry,MAX_RECORDS,MAX_BYTES,DIR,FILE,KEY};
