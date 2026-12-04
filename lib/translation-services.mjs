import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { EnvHttpProxyAgent, fetch } from 'undici';

const google = 'https://translate.googleapis.com/translate_a/single';
const marker = /⟦[1-9]\d*⟧/gu;
const serviceName = {google:'Google 翻译', deepl:'DeepL 免费 API', 'deepl-paid':'DeepL 付费 API'};
const problem = (message,statusCode=502) => Object.assign(new Error(message),{statusCode});
const upstreamLimit = service => Object.assign(problem(serviceName[service]+' 暂时限流，请稍后重试。',429),{rateLimitedBy:service});

function normalizeMarkers(source, translated) {
  const repaired=translated.replace(/⟦\s*([\d０-９]+)\s*⟧/gu,(_,n)=>'⟦'+n.normalize('NFKC')+'⟧');
  const tokens=s=>(s.match(marker)||[]).join(',');
  return tokens(source)===tokens(repaired)?repaired:null;
}

async function withMarkers(texts, translate) {
  const output=await translate(texts), retry=[], joins=[];
  if(output.length!==texts.length || output.some(s=>typeof s!=='string' || !s.trim()))throw problem('翻译服务返回的句数不完整。');
  for(const [i,source] of texts.entries()){
    const repaired=normalizeMarkers(source,output[i]);
    if(repaired!==null){output[i]=repaired;continue;}
    // If the provider moved a formatting boundary, translate the prose between
    // boundaries and reinsert each original TeX object in its exact position.
    const pieces=source.split(/(⟦[1-9]\d*⟧)/u);
    for(let j=0;j<pieces.length;j+=2){
      const raw=pieces[j];
      if(!/[\p{L}\p{N}]/u.test(raw))continue;
      const k=retry.push(raw.trim())-1;
      joins.push(values=>{pieces[j]=raw.match(/^\s*/u)[0]+values[k]+raw.match(/\s*$/u)[0];});
    }
    joins.push(()=>{output[i]=pieces.join('');});
  }
  if(joins.length){
    const fixed=retry.length?await translate(retry):[];
    if(fixed.length!==retry.length || fixed.some(s=>typeof s!=='string' || !s.trim()))throw problem('服务未能保留公式或引用标记。');
    for(const join of joins)join(fixed);
    if(texts.some((s,i)=>normalizeMarkers(s,output[i])===null))throw problem('服务未能保留公式或引用标记。');
  }
  return output;
}

// Google returns sentence fragments. Preserve authors' hard line breaks and
// batch independent lines only when the response maps back to those lines.
const googleLimit=4200;
function splitLine(line) {
  const pieces=[];
  while(line.length>googleLimit){
    let end=googleLimit;
    const tail=line.slice(Math.floor(end/2),end);
    const breaks=[...tail.matchAll(/[。！？.!?](?:\s+|$)|\s+/gu)];
    if(breaks.length){const last=breaks.at(-1);end=Math.floor(end/2)+last.index+last[0].length;}
    if(/[\uD800-\uDBFF]/u.test(line[end-1]))end--;
    const unclosed=line.lastIndexOf('⟦',end-1);
    if(unclosed>0 && line.indexOf('⟧',unclosed)>=end && end-unclosed<12)end=unclosed;
    pieces.push(line.slice(0,end));line=line.slice(end);
  }
  pieces.push(line);return pieces;
}

export function translationServices(data, options={}) {
  const dispatcher=options.request?null:new EnvHttpProxyAgent();
  const request=options.request || ((url,init)=>fetch(url,{...init,dispatcher}));
  const plans={
    deepl:{endpoint:'https://api-free.deepl.com/v2/',file:path.join(data,'deepl-free.key'),
      environmentKey:(options.environmentKey ?? process.env.PAPER_MOBILE_DEEPL_FREE_KEY ?? '').trim()},
    'deepl-paid':{endpoint:'https://api.deepl.com/v2/',file:path.join(data,'deepl-paid.key'),
      environmentKey:(options.paidEnvironmentKey ?? process.env.PAPER_MOBILE_DEEPL_PAID_KEY ?? '').trim()}
  };
  const blockedUntil=new Map();
  function planFor(service) {
    if(typeof service!=='string' || !Object.hasOwn(plans,service))throw problem('请选择有效的 DeepL API 套餐。',400);
    return plans[service];
  }
  async function readKey(plan) {
    if(plan.environmentKey)return plan.environmentKey;
    try{return (await readFile(plan.file,'utf8')).trim();}catch(e){if(e.code==='ENOENT')return '';throw e;}
  }
  async function keyState(service='deepl') {
    const plan=planFor(service);
    return {configured:Boolean(await readKey(plan)),managed:Boolean(plan.environmentKey)};
  }
  async function json(service,url,init={}) {
    const name=serviceName[service];
    if((blockedUntil.get(service)||0)>Date.now())throw upstreamLimit(service);
    let response;
    try{
      response=await request(url,{...init,redirect:'error',signal:AbortSignal.timeout(15000),
        headers:{Accept:'application/json','User-Agent':'PaperMobile/1.0 (personal paper reader)',...init.headers}});
      if(response.ok)return await response.json();
    }catch{throw problem('论文机暂时连不上'+name+'，请稍后重试。',503);}
    await response.body?.cancel().catch(()=>{});
    if(response.status===429){
      const wait=response.headers.get('retry-after');
      const until=wait && /^\d+$/.test(wait)?Date.now()+Number(wait)*1000:Date.parse(wait);
      blockedUntil.set(service,Number.isFinite(until)?Math.max(Date.now()+1000,until):Date.now()+60000);
      throw upstreamLimit(service);
    }
    if(Object.hasOwn(plans,service)){
      if(response.status===401 || response.status===403)throw problem(name+' 未接受这把密钥，请核对密钥和所选的 API 套餐。',422);
      if(response.status===456)throw problem(name+' 已达到用量上限。',429);
    }
    throw problem(name+' 暂时无法返回译文（'+response.status+'）。',503);
  }
  async function verifyKey(key,service='deepl') {
    const plan=planFor(service);
    if(plan.environmentKey)throw problem('请在服务器环境中管理这把 DeepL 密钥。',409);
    if(typeof key!=='string' || !/^[!-~]{12,200}$/.test(key))throw problem('请填写有效的 DeepL API 密钥。',400);
    await json(service,plan.endpoint+'usage',{headers:{Authorization:'DeepL-Auth-Key '+key}});
    const temp=plan.file+'.'+randomUUID();
    try{
      await writeFile(temp,key+'\n',{flag:'wx',mode:0o600});
      await rename(temp,plan.file);
    }finally{await rm(temp,{force:true});}
    return keyState(service);
  }
  async function clearKey(service='deepl'){
    const plan=planFor(service);
    if(plan.environmentKey)throw problem('请在服务器环境中管理这把 DeepL 密钥。',409);
    await rm(plan.file,{force:true});return keyState(service);
  }

  async function googleTexts(from,to,texts) {
    const endpoint=new URL(google);
    endpoint.search=new URLSearchParams({client:'gtx',sl:from==='zh'?'zh-CN':'en',tl:to==='zh'?'zh-CN':'en',dt:'t',dj:'1'});
    async function send(lines) {
      const result=await json('google',endpoint,{method:'POST',body:new URLSearchParams({q:lines.join('\n')})});
      const pieces=result?.sentences?.filter(s=>typeof s.trans==='string');
      if(!pieces?.length)throw problem('Google 的网页翻译通道暂时没有返回译文。');
      const value=pieces.map(s=>s.trans).join('').replace(/\r\n?/g,'\n').trim();
      if(lines.length===1)return [value];
      const output=value.split('\n');
      const original=pieces.map(s=>s.orig||'').join('').replace(/\r\n?/g,'\n').trim().split('\n');
      if(output.length===lines.length && original.length===lines.length && lines.every((s,i)=>original[i].trim()===s))return output;
      const separate=[];
      for(const line of lines)separate.push((await send([line]))[0]);
      return separate;
    }
    const pending=[],documents=texts.map(text=>{
      const parts=[];
      for(const line of text.split(/(\r\n|\n|\r)/u)){
        if(!line.trim()){parts.push(line);continue;}
        for(const chunk of splitLine(line)){
          if(!chunk.trim()){parts.push(chunk);continue;}
          const part={text:chunk.trim(),value:''};
          pending.push(part);parts.push(chunk.match(/^\s*/u)[0],part,chunk.match(/\s*$/u)[0]);
        }
      }
      return parts;
    });
    for(let i=0;i<pending.length;){
      const group=[];let length=0;
      while(i<pending.length && group.length<16 && length+pending[i].text.length+(group.length?1:0)<=googleLimit){
        length+=pending[i].text.length+(group.length?1:0);group.push(pending[i++]);
      }
      const output=await send(group.map(p=>p.text));
      group.forEach((p,j)=>{p.value=output[j];});
    }
    return documents.map(parts=>parts.map(p=>typeof p==='string'?p:p.value).join(''));
  }
  async function deepLTexts(service,from,to,texts,key){
    const result=[];
    for(let i=0;i<texts.length;i+=50){
      const batch=texts.slice(i,i+50);
      const r=await json(service,planFor(service).endpoint+'translate',{method:'POST',headers:{Authorization:'DeepL-Auth-Key '+key,'Content-Type':'application/json'},
        body:JSON.stringify({source_lang:from.toUpperCase(),target_lang:to==='zh'?'ZH-HANS':'EN-US',text:batch,preserve_formatting:true})});
      if(!Array.isArray(r?.translations) || r.translations.length!==batch.length)throw problem('DeepL 返回的句数不完整。');
      result.push(...r.translations.map(item=>item.text));
    }
    return result;
  }
  async function run(service,from,to,texts){
    if(service==='google')return withMarkers(texts,lines=>googleTexts(from,to,lines));
    const key=await readKey(planFor(service));
    if(!key)throw problem('请在阅读设置连接'+serviceName[service]+'，或在翻译器中打开 DeepL 网页。',409);
    return withMarkers(texts,lines=>deepLTexts(service,from,to,lines,key));
  }
  const queues=new Map();
  function translate(service,from,to,texts){
    const queue=queues.get(service) || {tail:Promise.resolve(),size:0};
    if(queue.size>=24)throw problem('翻译请求较多，请稍后重试。',429);
    queue.size++;queues.set(service,queue);
    const task=queue.tail.then(()=>run(service,from,to,texts));
    queue.tail=task.catch(()=>{}).finally(()=>{queue.size--;});
    return task;
  }
  return {translate,keyState,verifyKey,clearKey,close:()=>dispatcher?.close()};
}
