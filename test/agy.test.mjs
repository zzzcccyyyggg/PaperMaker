import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import Fastify from 'fastify';
import { Agy } from '../lib/agy.mjs';
import { Assistants } from '../lib/assistants.mjs';
import { registerReading } from '../lib/reading-jobs.mjs';

async function fixture(t) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'reader-agy-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const root=path.join(dir,'original paper'),other=path.join(dir,'older'),bin=path.join(dir,'agy');
  await Promise.all([fs.mkdir(root),fs.mkdir(other)]);
  const db=new DatabaseSync(path.join(dir,'conversation_summaries.db'));
  db.exec('CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY,workspace_uris TEXT,last_modified_time TEXT,title TEXT,preview TEXT)');
  const add=(folder,id=randomUUID())=>{
    db.prepare('INSERT INTO conversation_summaries VALUES(?,?,?,?,?)').run(id,JSON.stringify([pathToFileURL(folder).href]),'2026-12-04 01:41:39.78714482+00:00','A title','Preview');
    return id;
  };
  const id=add(root),otherId=add(other);
  const cli=[
    '#!/usr/bin/env node',
    "const fs=require('node:fs'),args=process.argv.slice(2),[id,other,root]="+JSON.stringify([id,otherId,root])+";",
    "if(args[0]==='conversations'){console.log(id+'  2.2 MB  2026-12-04 09:42  idle    active title');console.log(other+'  4 KB  2026-12-04 09:41  active  idle title');process.exit();}",
    "if(!args.includes('--disable-slash-commands') || args.includes('--dangerously-skip-permissions') || !JSON.parse(args[args.indexOf('--settings')+1]).permissions.deny.includes('write_file(*)') || process.cwd()!==root)process.exit(2);",
    "const input=JSON.parse(fs.readFileSync(0,'utf8')).message.content;",
    "const native=args.includes('--conversation')?args[args.indexOf('--conversation')+1]:id;",
    "console.log(JSON.stringify({event:'init',conversation_id:native}));",
    "if(input==='wait'){setInterval(()=>{},1000);}else{console.log(JSON.stringify({event:'result',result:{conversation_id:input==='wrong'?other:native,status:'SUCCESS',response:input}}));}",
  ].join('\n');
  await fs.writeFile(bin,cli,{mode:0o700});
  const logs=path.join(dir,'brain',id,'.system_generated','logs');await fs.mkdir(logs,{recursive:true});
  const step=(source,type,content,extra={})=>JSON.stringify({source,type,content,status:'DONE',...extra});
  const data=[step('USER_EXPLICIT','USER_INPUT','<USER_REQUEST>First question</USER_REQUEST>\n<ADDITIONAL_METADATA>private</ADDITIONAL_METADATA>'),
    step('MODEL','PLANNER_RESPONSE','First answer',{thinking:'hidden'}),
    step('MODEL','GENERIC','x'.repeat(160000)),step('SYSTEM','SYSTEM_MESSAGE','system'),
    step('MODEL','PLANNER_RESPONSE','',{thinking:'private'}),step('MODEL','PLANNER_RESPONSE','partial',{status:'ACTIVE'})];
  await fs.writeFile(path.join(logs,'transcript_full.jsonl'),data.join('\n')+'\n');
  return {root,other,add,db,dir,id,otherId,agy:new Agy({bin,dataDir:dir})};
}

test('AGY groups native workspaces and pages through tied timestamps without exposing other sessions',async t=>{
  const {agy,db,root,other,id,otherId,add}=await fixture(t);
  for(let i=0;i<25;i++)add(root);
  db.close();
  const groups=agy.workspaces(root);
  assert.deepEqual(groups.map(g=>[g.route.cwd,g.count,g.current]),[[root,26,true],[other,1,false]]);
  assert.ok(groups.every(g=>!('title' in g)));
  const a=agy.page(root,''),b=agy.page(root,a.nextCursor);
  assert.equal(a.sessions.length,20);assert.equal(b.sessions.length,6);assert.equal(b.nextCursor,null);
  assert.equal(new Set([...a.sessions,...b.sessions].map(s=>s.id)).size,26);
  assert.deepEqual(agy.page(other,'').sessions.map(s=>s.id),[otherId]);
  assert.throws(()=>agy.page(root,'invalid'),/分页/);
  assert.equal(agy.locate(id),root);assert.throws(()=>agy.locate(randomUUID()),/找不到/);
  assert.deepEqual(await agy.history(id),[{role:'user',text:'First question'},{role:'assistant',text:'First answer'}]);
  assert.equal(await agy.isOpen(id),false);assert.equal(await agy.isOpen(otherId),true);
});

test('AGY passes prompts on stdin, retains the native ID and cancels a running turn',async t=>{
  const {agy,db,root,id,other,otherId}=await fixture(t);db.close();
  const agents=new Assistants(agy);t.after(()=>agents.close());
  const controller=new AbortController(),ids=[];
  assert.equal(await agents.run({path:root},{agent:'agy'},'first',controller.signal,i=>ids.push(i)),'first');
  assert.equal(await agents.run({path:root},{agent:'agy',thread:id},'again',controller.signal,i=>ids.push(i)),'again');
  assert.deepEqual(ids,[id,id]);
  await assert.rejects(agents.run({path:root},{agent:'agy',thread:id},'wrong',controller.signal,()=>{}),/不一致/);
  await assert.rejects(agents.run({path:other},{agent:'agy',thread:otherId},'unused',controller.signal,()=>{}),/终端/);
  await assert.rejects(agents.run({path:other},{agent:'agy',thread:id},'unused',controller.signal,()=>{}),/另一个/);
  await assert.rejects(agents.run({path:root},{agent:'agy'},'wait',controller.signal,()=>controller.abort()),/停止/);
});

test('mobile AGY binds the verified native workspace, leaves a busy thread readable, and scopes a revision to its source version',async t=>{
  const {agy,db,dir,root,other,id,otherId}=await fixture(t);db.close();
  const app=Fastify(),store={project:id=>({id,path:root})};
  const stop=registerReading(app,store,dir,new Assistants(agy));
  t.after(async()=>{await stop();await app.close();});
  const api=(suffix,body)=>app.inject({url:'/api/mobile/projects/p'+suffix,method:body?'POST':'GET',payload:body});
  const folders=(await api('/discussions/discover',{agent:'agy',view:'workspaces'})).json();
  assert.equal(folders.workspaces[0].route.cwd,root);
  const page=(await api('/discussions/discover',{agent:'agy',route:{cwd:other},cursor:''})).json();
  assert.deepEqual(page.sessions.map(s=>s.id),[otherId]);
  const create={id:randomUUID(),thread:id.toUpperCase(),title:'Original',agent:'agy'};
  const bound=(await api('/discussions',create)).json();
  assert.equal(bound.thread,id);assert.deepEqual(JSON.parse(bound.route),{cwd:root});
  assert.equal((await api('/discussions/'+bound.id+'/messages')).json().messages[1].text,'First answer');
  const wrong=await api('/discussions',{...create,id:randomUUID(),cwd:other});
  assert.ok(wrong.statusCode>=400);
  const live=(await api('/discussions',{...create,id:randomUUID(),thread:otherId})).json();
  assert.equal((await api('/discussions/'+live.id+'/messages')).json().live,true);
  assert.equal((await api('/turns',{id:randomUUID(),discussion:live.id,prompt:'Hello',materials:[]})).statusCode,409);
  const file='paper.tex';await fs.writeFile(path.join(root,file),'An original paragraph.');
  const {readFile}=await import('papilot/src/server/manuscript-source.ts');
  const source=await readFile(root,file);
  const job={id:randomUUID(),agent:'agy',purpose:'revision',file,revision:source.revision,start:0,end:source.text.length,prompt:'Revise'};
  // The fixture returns the same native ID for first turns. Give revisions their own paper.
  const rev=body=>app.inject({url:'/api/mobile/projects/revision/turns',method:'POST',payload:body});
  assert.equal((await rev(job)).statusCode,200);assert.equal((await rev(job)).json().id,job.id);
  const proposal=async v=>(await app.inject({url:'/api/mobile/projects/revision/agy-revision?'+new URLSearchParams({file,revision:v,start:'0'})})).json().proposal;
  assert.equal((await proposal(source.revision)).id,job.id);
  assert.equal(await proposal('earlier-revision'),null);
  assert.equal(await fs.readFile(path.join(root,file),'utf8'),source.text);
});
