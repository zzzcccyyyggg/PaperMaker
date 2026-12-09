import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp,mkdir,rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import Fastify from 'fastify';
import { registerReading } from '../lib/reading-jobs.mjs';
import { bridgeWorkspace } from '../lib/bridge.mjs';

test('a paper keeps the named native conversation in its original directory and sends only the chosen excerpts',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'reader-discussions-')),cwd=path.join(dir,'host-work');
  await mkdir(cwd);
  const ids={native:randomUUID(),discussion:randomUUID(),first:randomUUID()};
  const calls=[],transcript=[];
  const provider={
    check:async(p,a,id)=>{assert.equal(p.path,cwd);assert.equal(a,'claude');assert.equal(id,ids.native);},
    history:async()=>[...transcript],
    run:async(p,job,text,signal,found)=>{calls.push({p,job,text});found(job.thread);transcript.push({role:'user',text:job.prompt},{role:'assistant',text:'Fixture answer'});return 'Fixture answer';},
    close(){},
  };
  const store={project:id=>({id,path:dir})};
  let app,stop;
  function boot(){app=Fastify();stop=registerReading(app,store,dir,provider);}
  async function shut(){await stop();await app.close();}
  boot();t.after(async()=>{await shut();await rm(dir,{recursive:true,force:true});});
  const api=async(route,data,project='paper')=>{
    const r=await app.inject({method:data===undefined?'GET':'POST',url:'/api/mobile/projects/'+project+route,payload:data});
    return {status:r.statusCode,body:r.json()};
  };
  const d=(await api('/discussions',{id:ids.discussion,title:'Sources',agent:'claude',thread:ids.native,cwd})).body;
  assert.equal(JSON.parse(d.route).cwd,cwd);
  await api('/discussions/'+d.id+'/settings',{pinned:true,select:true});
  const materials=[{label:'选中文字',file:'intro.tex',line:3,text:'Only the selected sentence.'}];
  const body={id:ids.first,discussion:d.id,prompt:'Where is this claim from?',materials};
  assert.equal((await api('/turns',body)).status,200);
  assert.equal((await api('/turns',body)).status,200);
  assert.equal((await api('/turns',{...body,materials:[]})).status,409);
  assert.equal(calls.length,1);assert.equal(calls[0].p.path,cwd);assert.equal(calls[0].job.thread,ids.native);
  assert.deepEqual(JSON.parse(calls[0].text.split('论文摘录\n')[1]),materials);
  assert.equal((await api('/discussions/'+d.id+'/messages',undefined,'another')).status,404);
  await shut();boot();
  const list=(await api('/discussions')).body;assert.equal(list.selected,d.id);assert.equal(list.discussions[0].pinned,1);
  assert.deepEqual((await api('/discussions/'+d.id+'/messages')).body.messages[0].materials,materials);
  await api('/turns',{id:randomUUID(),discussion:d.id,prompt:'Explain that further.',materials:[]});
  assert.deepEqual(JSON.parse(calls[1].text.split('论文摘录\n')[1]),[]);assert.equal(calls[1].job.thread,ids.native);
});
test('legacy turns migrate once without losing their original session',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'reader-migration-')),agent='codex',thread=randomUUID();
  const db=new DatabaseSync(path.join(dir,'reading.sqlite'));
  db.exec('CREATE TABLE turns(id TEXT PRIMARY KEY, project TEXT, agent TEXT, thread TEXT,prompt TEXT,file TEXT,status TEXT,answer TEXT,error TEXT,created INTEGER,updated INTEGER,fingerprint TEXT)');
  for(const n of [1,2])db.prepare('INSERT INTO turns VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(randomUUID(),'p',agent,thread,'Question '+n,'a.tex','done','Answer',null,n,n,'x');
  db.close();t.after(()=>rm(dir,{recursive:true,force:true}));
  let id;
  for(let i=0;i<2;i++){
    const app=Fastify(),stop=registerReading(app,{project:()=>({id:'p',path:dir})},dir,{close(){},history:async()=>[]});
    const rows=(await app.inject('/api/mobile/projects/p/discussions')).json().discussions;
    assert.equal(rows.length,1);assert.equal(rows[0].thread,thread);
    if(id)assert.equal(rows[0].id,id);id=rows[0].id;
    assert.equal((await app.inject('/api/mobile/projects/p/discussions/'+id+'/messages')).json().messages.length,4);
    await stop();await app.close();
  }
});

test('Bridge binds a listed or pasted historical UUID to its original workspace across active-root changes',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'reader-old-bridge-'));
  const old=path.join(dir,'original'),thread=randomUUID(),identity={profile:'fixture',device:randomUUID()};
  const route={...identity,cwd:old,workspace:bridgeWorkspace({cwd:old})};
  let current=path.join(dir,'active');const calls=[];
  const bridge={route:async()=>({...identity,cwd:current}),request:async(target,action,args={})=>{
    calls.push({target,action,args});
    if(action==='workspaces'){
      assert.equal(target.cwd,current);
      return {workspaces:[{route,current:false,count:1,updated:1}]};
    }
    if(!args.all)assert.equal(target.cwd,old);
    const state={route,current:false,live:false,terminal:null};
    if(action==='list')return {sessions:[{id:thread,updated:1,title:'Original discussion',...state}],...(args.cursor!==undefined?{nextCursor:null}:{})};
    assert.equal(args.thread,thread);
    if(action==='history')return {...state,messages:[{role:'user',text:'Before binding'}]};
    if(action==='run')return {answer:'Continued in the same session'};
    return state;
  }};
  const app=Fastify(),stop=registerReading(app,{project:id=>({id,path:dir})},dir,{close(){}},bridge);
  t.after(async()=>{await stop();await app.close();await rm(dir,{recursive:true,force:true});});
  const req=(suffix,b)=>app.inject({url:'/api/mobile/projects/p'+suffix,method:b?'POST':'GET',payload:b});
  const folders=(await req('/discussions/discover',{agent:'bridge',view:'workspaces'})).json();
  assert.deepEqual(folders,{workspaces:[{route,current:false,count:1,updated:1}]});
  assert.deepEqual(calls.map(c=>c.action),['workspaces']);
  const scoped=(await req('/discussions/discover',{agent:'bridge',route:folders.workspaces[0].route,cursor:''})).json();
  assert.equal(scoped.sessions[0].id,thread);assert.equal(scoped.nextCursor,null);
  assert.deepEqual(calls.at(-1),{target:route,action:'list',args:{all:false,cursor:''}});
  assert.equal((await req('/discussions/discover',{agent:'bridge',cursor:''})).statusCode,400);
  const listed=(await req('/discussions/discover',{agent:'bridge',allWorkspaces:true})).json();
  assert.equal(listed.allWorkspaces,true);assert.equal(listed.sessions[0].route.cwd,old);
  assert.equal((await req('/discussions/discover',{agent:'bridge',cwd:old,allWorkspaces:true})).json().allWorkspaces,false);
  const create={id:randomUUID(),agent:'bridge',thread,title:'Selected'};
  const invalid=await req('/discussions',{...create,route:{...route,device:randomUUID()}});assert.equal(invalid.statusCode,409);
  assert.equal((await req('/discussions',{...create,cwd:current,route})).statusCode,409);
  const d=(await req('/discussions',create)).json();assert.deepEqual(JSON.parse(d.route),route);assert.equal(calls.at(-1).args.all,true);
  const again=(await req('/discussions',{...create,id:randomUUID(),route})).json();assert.equal(again.id,d.id);
  current=path.join(dir,'different-active');
  const messages=(await req('/discussions/'+d.id+'/messages')).json();
  assert.equal(messages.activeWorkspace,false);assert.equal(messages.messages[0].text,'Before binding');
  const turn=await req('/turns',{id:randomUUID(),discussion:d.id,prompt:'Explain this sentence',materials:[]});
  assert.equal(turn.statusCode,200);assert.equal(calls.at(-1).action,'run');assert.deepEqual(calls.at(-1).target,route);
  assert.equal(calls.at(-1).args.writable,false);
  const blockedWritable=await req('/turns',{id:randomUUID(),discussion:d.id,prompt:'Edit intro',materials:[],writable:true});
  assert.equal(blockedWritable.statusCode,409);
  assert.match(blockedWritable.json().message || blockedWritable.json().error,/工作区已切到别的目录/);
});

test('Bridge writable turns pass writable=true when the bound workspace is active',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'reader-bridge-writable-'));
  const cwd=path.join(dir,'paper-rewrite'),thread=randomUUID(),identity={profile:'fixture',device:randomUUID()};
  const route={...identity,cwd,workspace:bridgeWorkspace({cwd})};
  const calls=[];
  const bridge={route:async()=>({...identity,cwd}),request:async(target,action,args={})=>{
    calls.push({target,action,args});
    const state={route,current:true,live:false,terminal:null};
    if(action==='run')return {answer:'Updated via MCP bridge'};
    return state;
  }};
  const app=Fastify(),stop=registerReading(app,{project:id=>({id,path:dir})},dir,{close(){}},bridge);
  t.after(async()=>{await stop();await app.close();await rm(dir,{recursive:true,force:true});});
  const req=(suffix,b)=>app.inject({url:'/api/mobile/projects/p'+suffix,method:b?'POST':'GET',payload:b});
  const d=(await req('/discussions',{id:randomUUID(),agent:'bridge',thread,title:'Bridge rewrite',route})).json();
  const res=await req('/turns',{id:randomUUID(),discussion:d.id,prompt:'Fix typo in intro',materials:[{label:'选中文字',file:'intro.tex',line:5,text:'Howerver'}],writable:true});
  assert.equal(res.statusCode,200);
  const runCall=calls.find(c=>c.action==='run');
  assert.ok(runCall);
  assert.equal(runCall.args.writable,true);
  assert.doesNotMatch(runCall.args.prompt,/不修改文件或运行工具/);
  assert.match(runCall.args.prompt,/Fix typo in intro/);
  assert.match(runCall.args.prompt,/intro\.tex L5/);
});
