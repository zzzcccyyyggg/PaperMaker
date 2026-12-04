import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import Fastify from 'fastify';
import { registerResearch } from '../lib/research.mjs';

test('reference links and per-repository commits survive restarts and stay scoped to the paper', async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'paper-shelves-')),repo=path.join(dir,'repo');
  await mkdir(repo);
  const git=(...args)=>execFileSync('git',['-C',repo,...args],{encoding:'utf8'}).trim();
  git('init','-q');await writeFile(path.join(repo,'README'),'initial');git('add','README');
  git('-c','user.name=Fixture','-c','user.email=f@localhost','commit','-qm','Initial');
  const head=git('rev-parse','HEAD');
  const ref={id:'refs.bib#source',key:'source',title:'A reference'};
  const store={project:id=>({id,path:dir}),preference:()=>undefined};
  function start(){const server=Fastify();registerResearch(server,store,dir,async()=>[ref]);return server;}
  let app=start();
  t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true});});
  const call=async(p,action,payload)=>{
    const r=await app.inject({url:'/api/mobile/projects/'+p+'/research'+action,method:payload?'POST':'GET',payload});
    return {status:r.statusCode,data:r.json()};
  };
  const rq='3602ac2b-a6b4-42f0-960e-e27dea5e01da';
  const repoBody={kind:'repo',path:repo,name:'Code',notes:'',references:[ref.id],requestId:rq};
  const {data:{id:code}}=await call('a','/save',repoBody);
  assert.equal((await call('a','/save',repoBody)).data.id,code);
  const {data:{id:external}}=await call('a','/save',{kind:'repo',url:'https://example.org/paper/code',notes:''});
  const make={kind:'experiment',name:'Result',phase:'已完成',notes:'measurement',references:[ref.id],versions:[{repo:code,revision:''},{repo:external,revision:head}]};
  assert.equal((await call('b','/save',make)).status,404);
  assert.equal((await call('a','/save',{...make,versions:[{repo:external,revision:''}]})).status,400);
  assert.equal((await call('a','/save',{...make,versions:[{repo:code,revision:'0'.repeat(40)}]})).status,400);
  const {data:{id:experiment}}=await call('a','/save',make);
  await app.close();app=start();
  const {data:v}=await call('a','');assert.equal(v.items.length,3);
  assert.deepEqual(v.versions.map(row=>row.revision),[head,head]);
  assert.deepEqual(v.citations.map(c=>c.item).sort(),[code,experiment].sort());
  assert.equal((await call('a','/reference',{ref:ref.id,base:[],items:[code]})).status,409);
  assert.equal((await call('a','/reference',{ref:ref.id,base:[code,experiment],items:[experiment]})).status,200);
  const original=v.items.find(i=>i.id===code);
  assert.equal((await call('a','/save',{...repoBody,id:code,updated:original.updated})).status,409);
  const snap=(await call('a','')).data,record=snap.items.find(i=>i.id===code);
  assert.equal((await call('a','/remove',{id:code,updated:record.updated})).status,200);
  const last=(await call('a','')).data;assert.equal(last.versions.length,1);assert.equal(last.citations.length,1);
  assert.equal(await readFile(path.join(repo,'README'),'utf8'),'initial');
  assert.equal((await call('b','')).data.items.length,0);
});
