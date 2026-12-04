import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { sentences, templateOf, translatedTex, locateExcerpt } from '../public/reader-text.mjs';
import { registerReaderTools } from '../lib/reader-tools.mjs';
import { translationServices } from '../lib/translation-services.mjs';

test('paired prose keeps sentence offsets, TeX, style boundaries and ambiguous quote anchors', () => {
  const raw=String.raw`Fig. 2 shows $a.b$ and \textbf{rates from 1.2 to 1.6}.  See~\cite{a.b}. 下一句是中文。还有一句。`;
  const parts=sentences(raw);
  assert.equal(parts[0].raw,raw.slice(0,raw.indexOf('.  See')+1));
  assert.equal(parts.at(-1).lang,'zh');
  for(const p of parts){
    assert.equal(raw.slice(p.start,p.end),p.raw);
    assert.equal(translatedTex(p.text,p.slots),p.raw);
  }
  const p=templateOf(String.raw`Gain $g$ relative to \ref{baseline}.`);
  assert.equal(translatedTex('比 ⟦1⟧ 提高 5%（⟦2⟧）。',p.slots),String.raw`比 $g$ 提高 5\%（\ref{baseline}）。`);
  assert.throws(()=>translatedTex('漏了 ⟦2⟧',p.slots));
  assert.equal(locateExcerpt('new. left word right. word', {exact:'word',before:'left ',after:' right.',offset:5}).at,10);
  assert.equal(locateExcerpt('word and word',{exact:'word',before:'',after:'',offset:2}),null);
});

test('paper notes and corrected translations survive restart, compare revisions, and scope writes',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'mobile-notes-'));
  const calls=[],engine={translate:async(from,to,texts)=>{calls.push([from,to,texts]);return texts.map(s=>'译 '+s);},stop(){}};
  let app;
  function boot(){app=Fastify();registerReaderTools(app,{project:id=>({id})},dir,engine);}
  boot();t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true});});
  const req=(p,route,b)=>app.inject({method:b?'POST':'GET',url:'/api/mobile/projects/'+p+'/reader'+route,payload:b});
  const n={id:randomUUID(),version:0,color:'gold',body:'核对原文',quote:'text',anchors:[{file:'main.tex',line:12,offset:2,exact:'text',before:'a ',after:'.'}]};
  assert.equal((await req('a','/notes',n)).json().version,1);
  assert.equal((await req('a','/notes',n)).json().version,1);
  assert.equal((await req('b','/notes',n)).statusCode,404);
  assert.equal((await req('a','/notes',{...n,version:1,body:'改过了'})).json().version,2);
  assert.equal((await req('a','/notes',{...n,version:1,body:'旧稿'})).statusCode,409);
  assert.equal((await req('a','/notes/'+n.id+'/remove',{version:1})).statusCode,409);
  const c={file:'main.tex',source:'Value $x$.',lang:'zh',text:'数值 ⟦1⟧。',version:0};
  assert.equal((await req('a','/corrections',c)).json().version,1);
  assert.equal((await req('a','/corrections',{...c,text:'漏记号'})).statusCode,400);
  assert.equal((await req('a','/corrections',{...c,text:'旧 ⟦1⟧'})).statusCode,409);
  await app.close();boot();
  const data=(await req('a','')).json();assert.equal(data.corrections[0].text,c.text);assert.equal(data.notes[0].body,'改过了');
  assert.equal((await req('b','')).json().notes.length,0);
  const b={from:'en',to:'zh',texts:['test','test']};
  assert.deepEqual((await req('a','/translate',b)).json().texts,['译 test','译 test']);
  await req('a','/translate',b);assert.deepEqual(calls,[['en','zh',['test']]]);
  await req('a','/notes/'+n.id+'/remove',{version:2});assert.equal((await req('a','')).json().notes.length,0);
});

test('the deployed entry point loads the relay owner before reader dependencies initialize Papilot',async () => {
  const {cp,mkdir,symlink,writeFile} = await import('node:fs/promises');
  const {spawn} = await import('node:child_process');
  const {createServer} = await import('node:net');
  const {once} = await import('node:events');
  const {setTimeout:wait} = await import('node:timers/promises');
  const root = new URL('../',import.meta.url), dir=await mkdtemp(path.join(os.tmpdir(),'reader-relay-'));
  const sock=createServer();sock.listen(0,'127.0.0.1');await once(sock,'listening');
  const port=sock.address().port;await new Promise(resolve=>sock.close(resolve));
  let child,exited;
  try {
    await cp(new URL('server.mjs',root),path.join(dir,'server.mjs'));
    for(const name of ['public','lib','node_modules','example'])await symlink(new URL(name,root),path.join(dir,name),'dir');
    await mkdir(path.join(dir,'.runtime/relay'),{recursive:true});
    await writeFile(path.join(dir,'.runtime/relay/papilot.env'),'PAPILOT_TAILSCALE_LOGIN=reader-test\nPAPILOT_PUBLIC_ORIGIN=https://reader.test\n');
    const env={...process.env,PAPER_MOBILE_PORT:String(port),PAPER_MOBILE_DATA:path.join(dir,'fixture-data'),
      PAPILOT_CODEX_BIN:'/bin/false',PAPILOT_CLAUDE_BIN:'/bin/false'};
    delete env.PAPILOT_PUBLIC_ORIGIN;delete env.PAPILOT_TAILSCALE_LOGIN;
    child=spawn(process.execPath,['--import','tsx','server.mjs'],{cwd:dir,env,stdio:'ignore'});
    exited=once(child,'exit');
    let response;
    for(let i=0;i<100 && child.exitCode===null;i++){
      try{response=await fetch('http://127.0.0.1:'+port+'/mobile/',{headers:{'Tailscale-User-Login':'reader-test',Host:'reader.test'}});break;}
      catch{await wait(80);}
    }
    assert.equal(response?.status,200);assert((await response.text()).includes('reader-layout'));
  } finally {
    if(child && child.exitCode===null && child.signalCode===null)child.kill('SIGTERM');
    if(exited)await exited;
    await rm(dir,{recursive:true,force:true});
  }
});

test('overlapping on-page and standalone translations share work only within the chosen service',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'reader-provider-cache-'));
  const seen=[];
  let start,finish;
  const started=new Promise(resolve=>{start=resolve;});
  const unblock=new Promise(resolve=>{finish=resolve;});
  const remote={keyState:async()=>({configured:true,managed:false}),close(){},async translate(service,from,to,texts){
    seen.push({service,texts:[...texts]});
    if(service==='google'){start();await unblock;}
    return texts.map(s=>service+' '+s);
  }};
  const app=Fastify();
  registerReaderTools(app,{project:id=>({id})},dir,{async translate(a,b,texts){return texts.map(s=>'offline '+s);},stop(){}},remote);
  t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true});});
  const call=(engine,texts)=>app.inject({method:'POST',url:'/api/mobile/projects/p/reader/translate',payload:{engine,from:'en',to:'zh',texts}}).then(r=>r.json().texts);
  const first=call('google',['Latency.','Rate.']);await started;
  const second=call('google',['Rate.','Rate.']);
  await new Promise(resolve=>setImmediate(resolve));finish();
  assert.deepEqual(await first,['google Latency.','google Rate.']);assert.deepEqual(await second,['google Rate.','google Rate.']);
  assert.deepEqual(await call('deepl',['Rate.']),['deepl Rate.']);assert.deepEqual(await call('local',['Rate.']),['offline Rate.']);
  assert.deepEqual(await call('deepl-paid',['Rate.']),['deepl-paid Rate.']);
  assert.deepEqual(await call('google',['Rate.']),['google Rate.']);
  assert.deepEqual(seen,[{service:'google',texts:['Latency.','Rate.']},{service:'deepl',texts:['Rate.']},{service:'deepl-paid',texts:['Rate.']}]);
});

test('Google 429 falls back only for missing lines, shares the free cache, and recovers after Retry-After',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'reader-fallback-'));
  let now=Date.now(),googleStatus=200,freeStatus=200;
  t.mock.method(Date,'now',()=>now);
  const requests=[];
  const request=async(url,init)=>{
    const host=new URL(url).hostname;
    if(host==='translate.googleapis.com'){
      const text=init.body.get('q');requests.push({host,text});
      if(googleStatus!==200)return new Response('',{status:googleStatus,headers:{'retry-after':'3'}});
      return Response.json({sentences:[{orig:text,trans:'G '+text}]});
    }
    assert.equal(host,'api-free.deepl.com');
    const {text}=JSON.parse(init.body);requests.push({host,text});
    return freeStatus===200?Response.json({translations:text.map(s=>({text:'D '+s}))}):new Response('',{status:freeStatus});
  };
  const services=translationServices(dir,{request,environmentKey:'test-only-free',paidEnvironmentKey:'test-only-paid'});
  const app=Fastify();registerReaderTools(app,{project:id=>({id})},dir,{stop(){}},services);
  t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true});});
  const post=(engine,texts,fallback)=>app.inject({method:'POST',url:'/api/mobile/projects/p/reader/translate',payload:{engine,texts,from:'en',to:'zh',fallback}});
  assert.deepEqual((await post('google',['warm Google'],'deepl')).json(),{texts:['G warm Google'],providers:['google']});
  await post('deepl',['warm DeepL']);
  googleStatus=503;
  assert.equal((await post('google',['unavailable'],'deepl')).statusCode,503);
  assert.equal(requests.at(-1).host,'translate.googleapis.com');
  googleStatus=429;
  const batch=await post('google',['warm Google','cold','warm DeepL','cold'],'deepl');
  assert.deepEqual(batch.json(),{texts:['G warm Google','D cold','D warm DeepL','D cold'],providers:['google','deepl','deepl','deepl']});
  assert.deepEqual(requests.at(-1),{host:'api-free.deepl.com',text:['cold']});
  const count=requests.length;
  assert.deepEqual((await post('deepl',['cold'])).json().texts,['D cold']);
  assert.equal((await post('google',['only Google'])).statusCode,429);
  assert.equal((await post('google',['paid'],'deepl-paid')).statusCode,400);
  assert.equal(requests.length,count);
  assert.deepEqual((await post('google',['next'],'deepl')).json().providers,['deepl']);
  assert.deepEqual(requests.slice(count),[{host:'api-free.deepl.com',text:['next']}]);
  freeStatus=456;
  const partial=(await post('google',['warm Google','no quota','cold'],'deepl')).json();
  assert.deepEqual(partial.texts,['G warm Google',null,'D cold']);
  assert.deepEqual(partial.providers,['google',null,'deepl']);
  assert.match(partial.errors[1],/Google.*限流.*DeepL 免费 API.*用量上限/u);
  assert.equal((await post('google',['no quota'],'deepl')).statusCode,429);
  now+=3100;googleStatus=200;
  assert.deepEqual((await post('google',['cold'],'deepl')).json(),{texts:['G cold'],providers:['google']});
});

test('an absent free key or a busy local queue never selects the paid DeepL plan',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'reader-missing-fallback-'));
  const requests=[];
  const services=translationServices(dir,{environmentKey:'',paidEnvironmentKey:'test-only-paid',request:async url=>{
    requests.push(new URL(url).hostname);return new Response('',{status:429});
  }});
  const app=Fastify();registerReaderTools(app,{project:id=>({id})},dir,{stop(){}},services);
  t.after(async()=>{await app.close();await rm(dir,{recursive:true,force:true});});
  const payload={engine:'google',fallback:'deepl',from:'en',to:'zh',texts:['example']};
  const post=()=>app.inject({method:'POST',url:'/api/mobile/projects/p/reader/translate',payload});
  const missing=await post();
  assert.equal(missing.statusCode,409);assert.match(missing.body,/DeepL 免费 API/);
  assert.deepEqual(requests,['translate.googleapis.com']);
  const engines=[];
  t.mock.method(services,'translate',async engine=>{engines.push(engine);throw Object.assign(new Error('Queue busy'),{statusCode:429});});
  assert.equal((await post()).statusCode,429);
  assert.deepEqual(engines,['google']);
});
