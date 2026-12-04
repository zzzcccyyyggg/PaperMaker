import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,readFile,rm,stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { translationServices } from '../lib/translation-services.mjs';

const ok=body=>Response.json(body);

test('Google sends text in the body, maps batched lines and repairs altered TeX markers',async()=>{
  const calls=[];
  const services=translationServices('',{request:async(url,init)=>{
    assert.equal(url.host,'translate.googleapis.com');assert.equal(init.method,'POST');
    assert(!url.searchParams.has('q'));assert(!init.headers.Authorization);
    const lines=init.body.get('q').split('\n');calls.push(lines);
    return ok({sentences:lines.map((line,i)=>{
      const br=i===lines.length-1?'':'\n';
      const trans=line.includes('⟦')?'markers lost':line.toUpperCase();
      return {orig:line+br,trans:trans+br};
    })});
  }});
  const translated=await services.translate('google','en','zh',['abc\r\nxyz','by ⟦1⟧ and ⟦2⟧.']);
  assert.deepEqual(translated,['ABC\r\nXYZ','BY ⟦1⟧ AND ⟦2⟧.']);assert.equal(calls.length,2);
});

test('Google keeps 12k-character inputs and single-sentence alignment when the provider merges lines',async()=>{
  const lengths=[];
  const service=translationServices('',{request:async(url,init)=>{
    const q=init.body.get('q');lengths.push(q.length);
    return ok({sentences:[{orig:q,trans:q.replaceAll('\n',' ')}]});
  }});
  const big='Stable values. '.repeat(700)+'结束。';
  assert.deepEqual(await service.translate('google','zh','en',[big,'单独一句。']),[big,'单独一句。']);
  assert(lengths.length>=3);assert(Math.max(...lengths)<=4200);
});

test('a rate-limited provider is paused, with no automatic provider switch',async()=>{
  let calls=0;
  const services=translationServices('',{request:async()=>{calls++;return new Response('',{status:429,headers:{'retry-after':'30'}});}});
  for(let i=0;i<2;i++)await assert.rejects(services.translate('google','en','zh',['Test.']),{statusCode:429});
  assert.equal(calls,1);
});

test('DeepL validates credentials at the free endpoint and never returns the saved key',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'reader-deepl-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const key='test-only-free-key:fx';let limit=false;
  const request=async(url,init)=>{
    assert.equal(new URL(url).origin,'https://api-free.deepl.com');
    if(init.headers.Authorization!=='DeepL-Auth-Key '+key)return new Response('',{status:403});
    if(url.endsWith('/usage'))return ok({character_count:10,character_limit:500000});
    const body=JSON.parse(init.body);assert.equal(body.target_lang,'EN-US');assert.equal(body.source_lang,'ZH');
    return limit?new Response('',{status:456}):ok({translations:body.text.map(s=>({text:'EN '+s}))});
  };
  const make=()=>translationServices(dir,{request,environmentKey:''});
  const api=make();assert.equal((await api.keyState()).configured,false);
  await assert.rejects(api.translate('deepl','zh','en',['实验']),{statusCode:409});
  const state=await api.verifyKey(key);assert.deepEqual(state,{configured:true,managed:false});
  assert.equal((await stat(path.join(dir,'deepl-free.key'))).mode&0o777,0o600);
  await assert.rejects(api.verifyKey('another-test-fake-key'),{statusCode:422});
  assert.equal((await readFile(path.join(dir,'deepl-free.key'),'utf8')).trim(),key);
  assert.deepEqual(await make().translate('deepl','zh','en',['实验','结论']),['EN 实验','EN 结论']);
  limit=true;await assert.rejects(api.translate('deepl','zh','en',['实验']),{statusCode:429});
  assert.deepEqual(await api.clearKey(),{configured:false,managed:false});
});

test('paid DeepL keys are verified without translating and are used only for the selected plan',async t=>{
  const dir=await mkdtemp(path.join(os.tmpdir(),'reader-deepl-paid-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const paidKey='test-only-paid-key',freeKey='test-only-legacy-key:fx';
  const calls=[];
  const request=async(url,init)=>{
    const {hostname,pathname}=new URL(url);
    calls.push([hostname,pathname]);
    const key=hostname==='api.deepl.com'?paidKey:freeKey;
    if(init.headers.Authorization!=='DeepL-Auth-Key '+key)return new Response('',{status:403});
    if(pathname==='/v2/usage'){
      assert.equal(init.method??'GET','GET');assert.equal(init.body,undefined);
      return ok({character_count:0,character_limit:100000});
    }
    assert.equal(pathname,'/v2/translate');assert.equal(init.method,'POST');
    return ok({translations:[{text:'Translated.'}]});
  };
  const make=()=>translationServices(dir,{request,environmentKey:'',paidEnvironmentKey:''});
  const api=make();
  await assert.rejects(api.verifyKey(paidKey,'other'),{statusCode:400});
  assert.deepEqual(calls,[]);
  await assert.rejects(api.verifyKey(paidKey),{statusCode:422});
  assert.deepEqual(calls,[['api-free.deepl.com','/v2/usage']]);
  assert.deepEqual(await api.verifyKey(paidKey,'deepl-paid'),{configured:true,managed:false});
  assert.equal((await stat(path.join(dir,'deepl-paid.key'))).mode&0o777,0o600);
  await assert.rejects(api.translate('deepl','zh','en',['样句']),{statusCode:409});
  assert.deepEqual(calls.at(-1),['api.deepl.com','/v2/usage']);
  assert.equal(calls.length,2);
  await api.verifyKey(freeKey);
  assert.deepEqual(await make().translate('deepl-paid','zh','en',['样句']),['Translated.']);
  assert.deepEqual(calls.at(-1),['api.deepl.com','/v2/translate']);
  await api.clearKey('deepl-paid');
  assert.deepEqual(await api.keyState('deepl-paid'),{configured:false,managed:false});
  assert.deepEqual(await api.keyState(),{configured:true,managed:false});
  assert.deepEqual(await api.translate('deepl','zh','en',['样句']),['Translated.']);
  assert.deepEqual(calls.at(-1),['api-free.deepl.com','/v2/translate']);
});
