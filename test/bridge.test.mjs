import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash,randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp,mkdir,writeFile,rm,symlink,utimes } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function controller(dir,defaults){
  const helper=fileURLToPath(new URL('../lib/bridge-session.py',import.meta.url));
  return (action,extra={})=>new Promise((resolve,reject)=>{
    const code='import sys,runpy,pathlib,unittest.mock as m\nwith m.patch("pathlib.Path.home",return_value=pathlib.Path(sys.argv[2])):runpy.run_path(sys.argv[1],run_name="__main__")';
    const child=execFile('python3',['-c',code,helper,dir],{timeout:8000},(err,out)=>err?reject(err):resolve(JSON.parse(out)));
    child.stdin.on('error',()=>{});child.stdin.write(JSON.stringify({...defaults,action,...extra})+'\n');
    if(action!=='run')child.stdin.end();
  });
}

test('the bridge scopes its transcript to the device and resumes the same native conversation', async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'reader-bridge-')),profile='fixture',device=randomUUID(),cwd='/neutral/paper',thread=randomUUID();
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const config=path.join(dir,'.config/claude-workspace-bridge/profiles',profile);
  const group=path.join(dir,'.local/share/claude-workspace-bridge/sessions',profile,createHash('sha256').update(cwd).digest('hex').slice(0,16));
  const shelf=path.join(dir,'.claude/projects',group.replace(/[^a-zA-Z0-9]/g,'-')),bin=path.join(dir,'.local/bin');
  for(const location of [config,group,shelf,bin])await mkdir(location,{recursive:true});
  await writeFile(path.join(config,'device.json'),JSON.stringify({device_id:device}));
  const row=(uuid,parentUuid,type,content)=>({uuid,parentUuid,type,sessionId:thread,cwd:group,message:{content}});
  const records=[row('1',null,'user','Original question'),row('2','1','assistant','Old branch'),row('3','1','assistant','Current answer'),row('4','3','user','Current follow-up')];
  await writeFile(path.join(shelf,thread+'.jsonl'),records.map(x=>JSON.stringify(x)).join('\n'));
  await writeFile(path.join(bin,'claude-workspace'),[
    '#!/usr/bin/env python3','import sys,json','a=sys.argv',
    'assert a[1:3]==["--controller","connect"] and a[a.index("--expected-root")+1]=="/neutral/paper"',
    'assert a[a.index("--permission-mode")+1]=="dontAsk"',
    'if "--allowedTools" in a:',
    '  assert a[a.index("--allowedTools")+1]=="mcp__bridge__*" and "--disallowedTools" not in a',
    '  mode="writable:"',
    'else:',
    '  assert a[a.index("--disallowedTools")+1]=="mcp__bridge__*"',
    '  mode=""',
    'model=(a[a.index("--model")+1]+":") if "--model" in a else ""',
    'effort=(a[a.index("--effort")+1]+":") if "--effort" in a else ""',
    'p_idx=a.index("-p")',
    'prompt=a[p_idx+1] if p_idx+1<len(a) and not a[p_idx+1].startswith("--") else sys.stdin.read()',
    'print(json.dumps({"result":mode+model+effort+prompt,"session_id":a[a.index("--resume")+1]}))'
  ].join('\n'),{mode:0o700});
  const run=controller(dir,{profile,device,cwd,thread});
  assert.equal((await run('list')).sessions[0].id,thread);
  assert.deepEqual((await run('history')).messages.map(r=>r.text),['Original question','Current answer','Current follow-up']);
  assert.match((await run('check',{device:randomUUID()})).error,/设备/);
  assert.match((await run('check',{thread:randomUUID()})).error,/会话 ID/);
  assert.equal((await run('run',{prompt:'Exact test question'})).answer,'Exact test question');
  assert.equal((await run('run',{prompt:'Edit main.tex',writable:true})).answer,'writable:Edit main.tex');
  assert.equal((await run('run',{prompt:'Check abstract',model:'sonnet',effort:'high'})).answer,'sonnet:high:Check abstract');
  assert.equal((await run('slash',{prompt:'/usage'})).output,'/usage');
  assert.equal((await run('slash',{prompt:'/context',model:'sonnet'})).output,'sonnet:/context');
  const modelsRes=await run('models');
  assert.ok(Array.isArray(modelsRes.models) && modelsRes.models.some(m=>m.id==='opus'));

  const oldRoot='/neutral/older workspace',oldId=randomUUID();
  const oldHash=createHash('sha256').update(oldRoot).digest('hex').slice(0,16);
  const oldGroup=path.join(path.dirname(group),oldHash);
  const oldShelf=path.join(dir,'.claude/projects',oldGroup.replace(/[^a-zA-Z0-9]/g,'-'));
  await mkdir(oldGroup);await mkdir(oldShelf);
  const older=(id,actual=oldGroup)=>JSON.stringify({uuid:randomUUID(),sessionId:id,cwd:actual,type:'user',message:{content:'Earlier context'},workspace:{root:oldRoot}});
  await writeFile(path.join(oldShelf,oldId+'.jsonl'),older(oldId));
  const otherId=randomUUID();await writeFile(path.join(oldShelf,otherId+'.jsonl'),older(otherId,'/different-controller-shelf'));
  const list=await run('list',{all:true});
  assert.deepEqual(new Set(list.sessions.map(s=>s.id)),new Set([thread,oldId]));
  const old=list.sessions.find(s=>s.id===oldId);
  assert.equal(old.current,false);assert.deepEqual(old.route,{profile,device,cwd:oldRoot,workspace:oldHash});
  assert.equal((await run('check',{all:true,thread:oldId})).route.cwd,oldRoot);
  assert.equal((await run('list',{cwd:oldRoot,activeRoot:cwd})).sessions[0].id,oldId);
  assert.equal((await run('history',{cwd:null,workspace:oldHash,activeRoot:cwd,thread:oldId})).messages[0].text,'Earlier context');
  assert.match((await run('check',{cwd,workspace:oldHash,thread:oldId})).error,/不一致/);
  await writeFile(path.join(bin,'claude'),[
    '#!/usr/bin/env python3','import sys,json,os','a=sys.argv',
    'assert os.getcwd()=='+JSON.stringify(oldGroup),
    'assert a[a.index("--tools")+1]=="" and "--safe-mode" in a and "--strict-mcp-config" in a',
    'assert json.loads(a[a.index("--mcp-config")+1])=={"mcpServers":{}} and a[a.index("--permission-mode")+1]=="dontAsk"',
    'assert "WORKSPACE_BRIDGE_TOKEN" not in os.environ and "WORKSPACE_BRIDGE_BINDING" not in os.environ',
    'print(json.dumps({"result":"native "+sys.stdin.read(),"session_id":a[a.index("--resume")+1]}))'
  ].join('\n'),{mode:0o700});
  const resume={...old.route,activeRoot:cwd,thread:oldId,prompt:'continue'};
  assert.equal((await run('run',resume)).answer,'native continue');
  assert.match((await run('run',{...resume,writable:true})).error,/工作区已切到别的目录/);
  const registry=path.join(dir,'.claude/sessions');await mkdir(registry);
  await writeFile(path.join(registry,process.pid+'.json'),JSON.stringify({sessionId:oldId,cwd:oldGroup,pid:process.pid}));
  assert.equal((await run('check',resume)).live,true);assert.match((await run('run',resume)).error,/原终端/);
  await writeFile(path.join(oldShelf,thread+'.jsonl'),older(thread));
  assert.match((await run('check',{all:true})).error,/多个工作区/);
  assert.equal((await run('check')).current,true);
});

test('workspace counts include quiet histories and scoped pages reach older sessions with tied timestamps',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'reader-bridge-folders-')),profile='fixture',device=randomUUID();
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const config=path.join(dir,'.config/claude-workspace-bridge/profiles',profile);
  await mkdir(config,{recursive:true});await writeFile(path.join(config,'device.json'),JSON.stringify({device_id:device}));
  async function folder(cwd){
    const workspace=createHash('sha256').update(cwd).digest('hex').slice(0,16);
    const group=path.join(dir,'.local/share/claude-workspace-bridge/sessions',profile,workspace);
    const shelf=path.join(dir,'.claude/projects',group.replace(/[^a-zA-Z0-9]/g,'-'));
    await mkdir(group,{recursive:true});await mkdir(shelf,{recursive:true});
    return {group,shelf,cwd,workspace};
  }
  async function add(f,mtime,hint=true){
    const id=randomUUID(),file=path.join(f.shelf,id+'.jsonl');
    const row={type:'user',sessionId:id,cwd:f.group,message:{content:'Fixture prompt'},root:hint?f.cwd:null};
    await writeFile(file,JSON.stringify(row));await utimes(file,mtime,mtime);return id;
  }
  const busy=await folder('/paper/current'),quiet=await folder('/paper/older'),unknown=await folder('/paper/unlabelled');
  await folder('/paper/empty');
  const ids=await Promise.all(Array.from({length:63},()=>add(busy,200)));
  const quietId=await add(quiet,120),unknownId=await add(unknown,100,false);
  await writeFile(path.join(quiet.shelf,randomUUID()+'.jsonl'),JSON.stringify({cwd:'/unrelated',type:'user'}));
  await symlink(path.join(quiet.shelf,quietId+'.jsonl'),path.join(quiet.shelf,randomUUID()+'.jsonl'));
  const run=controller(dir,{profile,device,cwd:busy.cwd,activeRoot:busy.cwd});
  const inventory=await run('workspaces');
  assert.deepEqual(Object.keys(inventory),['workspaces']);
  assert.deepEqual(inventory.workspaces.map(({route:r,count,current,updated})=>[r.cwd,count,current,updated]),[
    [busy.cwd,63,true,200000],[quiet.cwd,1,false,120000],[null,1,false,100000]]);
  assert.ok(inventory.workspaces.every(w=>!('sessions' in w) && !('title' in w) && !('id' in w)));
  assert.equal((await run('list',{all:true})).sessions.length,60);
  const first=await run('list',{cursor:''});
  assert.equal(first.sessions.length,20);
  await add(busy,240);
  const found=first.sessions.map(s=>s.id);let cursor=first.nextCursor;
  assert.ok(cursor);
  while(cursor){
    const page=await run('list',{cursor});
    assert.ok(page.sessions.length>0 && page.sessions.length<=20);
    found.push(...page.sessions.map(s=>s.id));cursor=page.nextCursor;
    assert.ok(found.length<=ids.length);
  }
  assert.deepEqual(found,ids.sort().reverse());
  const hidden=await run('list',{...inventory.workspaces[2].route,cursor:''});
  assert.deepEqual(hidden.sessions.map(s=>s.id),[unknownId]);assert.equal(hidden.nextCursor,null);
  assert.match((await run('list',{cursor:'bad'})).error,/分页/);
});
