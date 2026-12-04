import { renderBlock, paragraphSources } from './latex.mjs';
import { sentences, language, other, templateOf, translatedTex, visibleText, sourcePoint, selectionSlice, locateExcerpt } from './reader-text.mjs';

const el=id=>document.getElementById(id);
const node=(tag,text,cls)=>{const e=document.createElement(tag);if(text!=null)e.textContent=text;if(cls)e.className=cls;return e;};
const button=(text,fn,cls='button button-quiet')=>{const b=node('button',text,cls);b.type='button';b.onclick=fn;return b;};
const face={serif:'var(--serif)',sans:'var(--ui)',system:'system-ui, sans-serif'};
const tones={auto:['随系统',null,null],white:['白纸','#fffefb','#232922'],cream:['暖纸','#f5ecd9','#3a3026'],night:['夜读','#202727','#e5e6db']};
const noteColors={gold:['琥珀','#e5c066'],mint:['薄荷','#83c7a5'],rose:['玫瑰','#dd99aa']};
const langName={en:'英文',zh:'中文'};
const providers={google:'Google 翻译',deepl:'DeepL 免费 API','deepl-paid':'DeepL 付费 API',local:'论文机离线翻译'};
const settingsKey='paper-mobile:reader-appearance';
const opposite=lang=>langName[other(lang)];
const css=document.documentElement.style;
const legacy=[19,22,25][Number(localStorage.getItem('paper-mobile:font'))||0] || 19;
const defaults={size:legacy,font:'serif',leading:'1.7',tone:'auto',bg:'#fffefb',ink:'#232922',layout:'off',automatic:true,provider:'google'};
function preferences(){
  let p;try{p=JSON.parse(localStorage.getItem(settingsKey))||{};}catch{p={};}
  return {...defaults,size:Math.min(36,Math.max(14,Number(p.size)||legacy)),font:Object.hasOwn(face,p.font)?p.font:defaults.font,
    leading:['1.45','1.7','2'].includes(p.leading)?p.leading:defaults.leading,tone:[...Object.keys(tones),'custom'].includes(p.tone)?p.tone:'auto',
    bg:/^#\w{6}$/.test(p.bg)?p.bg:defaults.bg,ink:/^#\w{6}$/.test(p.ink)?p.ink:defaults.ink,
    layout:['zh','en'].includes(p.layout)?p.layout:'off',automatic:p.automatic??true,
    provider:Object.hasOwn(providers,p.provider)?p.provider:defaults.provider};
}

export function readerTools({api,paper,entry,move,replace,notice,report}) {
  let prefs=preferences(), id='', notes=[], corrections=[], selected=null, picked=null;
  let notesGeneration=0, rendering=0, observer, lookupTimer,lookupSeq=0, lookupKey='', dismissed='', editNote=null, noteDraft=null, settingsDirty=false;
  let tr=null, trSeq=0, trTimer, typo=false, translating=false, noteBusy=false;
  const deeplConnections={deepl:{configured:false,managed:false},'deepl-paid':{configured:false,managed:false}};
  let keyUpdating=false,keyRevision=0;
  const cache=new Map(), sentenceNodes=new WeakMap(), paragraphOffsets=new WeakMap(), anchorsOnPage=new Map();
  const displayEngine=new Map();let headingKey='',headingEpoch=0;
  const base=(project=id)=>'/api/mobile/projects/'+encodeURIComponent(project)+'/reader';
  const rowFor=i=>el('passage').querySelector('[data-block="'+i+'"]');
  const act=(f,failure=report)=>(...args)=>{void Promise.resolve().then(()=>f(...args)).catch(failure);};
  const show=d=>{if(!d.open)d.showModal();};
  const colorBtns=(host,options,set)=>{for(const [key,[label,swatch]] of Object.entries(options)){const b=button(label,()=>set(key),'');b.dataset.key=key;b.style.setProperty('--swatch',swatch||'#b7bdb8');host.append(b);}};
  function setPressed(id,key){for(const b of el(id).children)b.setAttribute('aria-pressed',String(b.dataset.key===key));}
  function updateBilingualProvider(){
    const label=el('bilingual-provider');
    label.hidden=prefs.layout==='off';
    let name=providers[prefs.provider];
    if(!label.hidden && prefs.provider==='google'){
      const has=provider=>document.querySelector('#passage .bi-translated[data-provider="'+provider+'"],#chapter [data-provider="'+provider+'"]');
      if(has('deepl'))name=has('google')?'Google 翻译 / DeepL 免费 API':'DeepL 免费 API（Google 限流）';
    }
    label.textContent='双语对照 · '+name;
  }
  function markProvider(element,provider){
    if(!provider){delete element.dataset.provider;return;}
    element.dataset.provider=provider;
    if(prefs.provider==='google' && provider==='deepl'){
      const tag=node('span','DeepL','bi-source');
      tag.title='Google 限流，本句由 DeepL 免费 API 翻译';tag.setAttribute('aria-label',tag.title);element.append(tag);
    }
  }
  function applyPrefs(){
    const p=prefs,colors=tones[p.tone];
    css.setProperty('--reader-size',p.size+'px');css.setProperty('--reading-face',face[p.font]);css.setProperty('--reading-leading',p.leading);
    for(const [name,value] of [['--reader-paper',colors?colors[1]:p.bg],['--reader-ink',colors?colors[2]:p.ink]]) {
      if(value)css.setProperty(name,value);else css.removeProperty(name);
    }
    el('size-value').value=p.size+' px';el('reading-size').value=p.size;el('size-up').disabled=p.size>=36;el('size-down').disabled=p.size<=14;
    el('reading-font').value=p.font;el('reading-leading').value=p.leading;el('reader-layout').value=p.layout;el('auto-translate').checked=p.automatic;
    el('reading-provider').value=p.provider;
    const biBtn=el('bilingual-toggle');
    if(biBtn){
      const on=p.layout!=='off';
      biBtn.setAttribute('aria-pressed',String(on));
      biBtn.title=on?'点击关闭双语对照':'点击开启双语对照';
    }
    if(p.layout!=='off')localStorage.setItem('paper-mobile:last-bilingual',p.layout);
    updateBilingualProvider();
    el('provider-hint').textContent=p.provider==='local'?'划词和双语正文在论文机上翻译。':'划词和双语正文的选文会发送到 '+providers[p.provider]+'。';
    if(p.provider==='google')el('provider-hint').textContent+='Google 限流时，自动用已连接的 DeepL 免费 API 翻译。';
    if(p.provider==='deepl-paid')el('provider-hint').textContent+='新翻译按你的 API 套餐计量。';
    const dark=matchMedia('(prefers-color-scheme: dark)').matches;
    el('background-color').value=p.tone==='auto'?(dark?'#1d2420':'#fffefb'):colors?.[1]||p.bg;
    el('text-color').value=p.tone==='auto'?(dark?'#e9ece4':'#232922'):colors?.[2]||p.ink;
    setPressed('paper-tones',p.tone);localStorage.setItem(settingsKey,JSON.stringify(p));
    document.documentElement.dataset.paperTone=p.tone;
    if(!p.automatic)hideQuick();
  }
  function change(key,value){prefs[key]=value;applyPrefs();if(key==='layout' || key==='provider')settingsDirty=true;}
  colorBtns(el('paper-tones'),tones,k=>change('tone',k));
  el('reader-settings').onclick=()=>show(el('appearance'));
  el('bilingual-toggle').onclick=()=>{
    const preferred=localStorage.getItem('paper-mobile:last-bilingual');
    const target=prefs.layout==='off'?(preferred==='en'?'en':'zh'):'off';
    prefs.layout=target;applyPrefs();settingsDirty=false;redraw();
  };
  el('reading-size').oninput=e=>change('size',Number(e.target.value));
  el('size-down').onclick=()=>change('size',Math.max(14,prefs.size-1));el('size-up').onclick=()=>change('size',Math.min(36,prefs.size+1));
  for(const [field,key] of [['reading-font','font'],['reading-leading','leading'],['reader-layout','layout'],['reading-provider','provider']])el(field).onchange=e=>change(key,e.target.value);
  el('auto-translate').onchange=e=>change('automatic',e.target.checked);
  for(const field of ['background-color','text-color'])el(field).oninput=()=>{prefs.bg=el('background-color').value;prefs.ink=el('text-color').value;change('tone','custom');};
  el('reset-appearance').onclick=()=>{settingsDirty=settingsDirty || prefs.layout!==defaults.layout || prefs.provider!==defaults.provider;prefs={...defaults};applyPrefs();};
  el('appearance').addEventListener('close',()=>{el('deepl-key').value='';if(settingsDirty){settingsDirty=false;redraw();}});
  for(const b of document.querySelectorAll('.reader-dialog [data-dismiss]'))b.onclick=()=>b.closest('dialog').close();
  applyPrefs();

  function showConnections(){
    for(const select of [el('reading-provider'),el('translation-engine')]){
      for(const [engine,state] of Object.entries(deeplConnections)){
        const option=select.querySelector('option[value="'+engine+'"]');
        option.disabled=!state.configured;option.textContent=providers[engine]+(state.configured?'':'（需密钥）');
      }
    }
    const engine=el('deepl-plan').value,state=deeplConnections[engine];
    el('deepl-key-field').hidden=el('deepl-save').hidden=state.managed;
    el('deepl-remove').hidden=!state.configured || state.managed;el('deepl-remove').textContent='移除密钥';
    const status=state.managed?'已使用服务器配置的密钥。':state.configured?'密钥已验证。':'';
    const hint=engine==='deepl-paid'?'选择「DeepL 付费 API」翻译时按套餐计量。验证密钥只查询用量。':
      state.configured?'可在「阅读翻译服务」中选择 DeepL 免费 API。':'可填写免费 API 密钥。普通翻译器 Pro 会员可以在翻译器里点「在 DeepL 网页打开」。';
    el('deepl-state').textContent=status+hint;
  }
  el('deepl-plan').onchange=()=>{el('deepl-key').value='';showConnections();};
  async function updateKey(remove){
    const plan=el('deepl-plan'),engine=plan.value;
    if(keyUpdating || deeplConnections[engine].managed)return;
    const field=el('deepl-key'),value=field.value.trim();
    if(!remove && !value){field.focus();return;}
    keyUpdating=true;++keyRevision;plan.disabled=el('deepl-save').disabled=el('deepl-remove').disabled=true;
    el('deepl-state').textContent=remove?'正在移除…':'正在验证密钥…';
    try{
      deeplConnections[engine]=await api(base()+'/deepl-key',remove?{engine,remove:true}:{engine,key:value});
      field.value='';showConnections();
    }catch(e){el('deepl-state').textContent=e.message;}
    finally{keyUpdating=false;plan.disabled=el('deepl-save').disabled=el('deepl-remove').disabled=false;}
  }
  el('deepl-save').onclick=()=>void updateKey(false);
  el('deepl-remove').onclick=()=>{if(el('deepl-remove').textContent==='确认移除')void updateKey(true);else el('deepl-remove').textContent='确认移除';};
  showConnections();

  function clearSelection(){selected=null;picked=null;lookupKey='';dismissed='';hideQuick();}
  function hideQuick(){clearTimeout(lookupTimer);lookupSeq++;el('quick-translation').hidden=true;}
  function reset(){
    clearSelection();clearTimeout(trTimer);trSeq++;notesGeneration++;rendering++;observer?.disconnect();
    for(const d of document.querySelectorAll('.reader-dialog[open]'))d.close();
    for(const key of Object.keys(noteColors))globalThis.CSS?.highlights?.delete('reader-'+key);
    id='';headingKey='';headingEpoch++;notes=[];corrections=[];tr=null;editNote=null;anchorsOnPage.clear();cache.clear();
    el('notes-count').textContent='';
  }
  async function load(){
    const p=paper();if(!p)return;
    const project=p.project.id,n=++notesGeneration,keyVersion=keyRevision;
    if(id!==project){id=project;notes=[];corrections=[];}
    const data=await api(base(project));
    if(n!==notesGeneration || id!==project)return;
    notes=data.notes;corrections=data.corrections;
    if(data.deepl && !keyUpdating && keyVersion===keyRevision){
      deeplConnections.deepl=data.deepl;
      if(data.deeplPaid)deeplConnections['deepl-paid']=data.deeplPaid;
      showConnections();
    }
    const engine=el('translation-engine'),option=engine.querySelector('option[value="bridge"]');
    if(data.precision && !option)engine.append(new Option('Claude 精译 · Bridge','bridge'));
    if(!data.precision && option)option.remove();
    refreshNotes();for(const pair of el('passage').querySelectorAll('.bi-pair')){const info=sentenceNodes.get(pair);if(info && correction(info))paintPair(info,correction(info));}
    updateBilingualProvider();
  }
  const correction=info=>corrections.find(c=>c.file===info.file && c.source===info.raw && c.lang===other(info.lang));
  function appendOriginal(host,raw,block,offset){
    const fragment=node('div');renderBlock({kind:'paragraph',raw,file:block.file},paper(),fragment);
    const p=fragment.firstElementChild;p.className='bi-line bi-original';paragraphOffsets.set(p,{offset,raw});host.append(p);return p;
  }
  function pairStatus(info,label,retry=false){
    delete info.secondary.dataset.provider;
    info.secondary.replaceChildren();info.secondary.classList.add('bi-status');
    if(retry)info.secondary.append(button(label,act(()=>fetchPairs([info],rendering))));else info.secondary.textContent=label;
  }
  function paintPair(info,result){
    if(result.error){pairStatus(info,result.error+' · 重试',true);return;}
    const value=result.text;
    const secondary=info.secondary;secondary.classList.remove('bi-status');
    if(!value){secondary.replaceChildren();return;}
    const frag=node('span');renderBlock({kind:'paragraph',raw:translatedTex(value,info.slots),file:info.file},paper(),frag);
    secondary.replaceChildren(...frag.firstElementChild.childNodes);secondary.lang=other(info.lang);
    info.translation=value;markProvider(secondary,result.provider);
  }
  const keyFor=(provider,from,text)=>provider+'\0'+from+'\0'+text;
  async function translateTexts(from,texts,project=id,provider=prefs.provider){
    const errors=new Map();
    const missing=[...new Set(texts.filter(t=>!cache.has(keyFor(provider,from,t))))];
    if(missing.length){
      const request={engine:provider,from,to:other(from),texts:missing};
      if(provider==='google')request.fallback='deepl';
      const r=await api(base(project)+'/translate',request);
      if(project!==id)throw Error('论文已切换。');
      missing.forEach((text,i)=>{
        if(r.errors?.[i]){errors.set(text,{error:r.errors[i]});return;}
        const result={text:r.texts[i],provider:r.providers?.[i]||provider};
        cache.set(keyFor(provider,from,text),result);
        if(result.provider!==provider)cache.set(keyFor(result.provider,from,text),result);
      });
    }
    return texts.map(t=>cache.get(keyFor(provider,from,t))||errors.get(t));
  }
  async function fetchPairs(infos,epoch){
    for(const from of ['en','zh']){
      const toFetch=infos.filter(i=>i.lang===from && !correction(i));
      for(let at=0;at<toFetch.length;){
        const group=[];let total=0;
        while(at<toFetch.length && group.length<8 && (!group.length || total+toFetch[at].text.length<=15000)){
          const item=toFetch[at++];group.push(item);total+=item.text.length;
        }
        if(epoch!==rendering)return;
        try{
          const values=await translateTexts(from,group.map(i=>i.text));
          if(epoch!==rendering)return;
          group.forEach((info,i)=>paintPair(info,correction(info)||values[i]));
        }catch(error){
          if(epoch!==rendering)return;
          for(const info of group)pairStatus(info,error.message+' · 重试',true);
        }
        updateBilingualProvider();
      }
    }
  }
  function title(text){
    const project=paper()?.project.id,key=JSON.stringify([project,prefs.layout,prefs.provider,text]);
    if(headingKey===key)return;headingKey=key;const n=++headingEpoch,h=el('chapter');h.textContent=text;
    h.dataset.front=String(text==='正文' && !entry()?.section.heading);
    if(!project || prefs.layout==='off' || !text || text==='正文')return;
    const from=language(text);
    void translateTexts(from,[text],project).then(([result])=>{
      if(n!==headingEpoch)return;
      const value=result.text;
      const primary=node('span',prefs.layout===from?text:value), secondary=node('small',prefs.layout===from?value:text);
      primary.lang=prefs.layout;secondary.lang=other(prefs.layout);h.replaceChildren(primary,secondary);
      markProvider(prefs.layout===from?secondary:primary,result.provider);updateBilingualProvider();
    }).catch(()=>{if(n===headingEpoch)headingKey='';});
  }
  function mount(){
    const p=paper();if(!p)return;
    id=p.project.id;title(entry().section.title);
    const epoch=++rendering;observer?.disconnect();const queue=new Set();let pumping=false;
    async function pump(){
      if(pumping)return;pumping=true;
      try{while(queue.size && epoch===rendering){const group=[...queue].slice(0,8);for(const i of group)queue.delete(i);await fetchPairs(group,epoch);}}
      finally{pumping=false;}
    }
    observer=typeof IntersectionObserver==='function'?new IntersectionObserver(items=>{
      for(const item of items)if(item.isIntersecting){observer.unobserve(item.target);const info=sentenceNodes.get(item.target);if(info)queue.add(info);}
      if(queue.size)void pump();
    },{rootMargin:'180px 0px'}):null;
    for(const row of el('passage').querySelectorAll('.reading-block')){
      const block=p.blocks[Number(row.dataset.block)],content=row.querySelector('.reading-content');let search=0;
      for(const original of [...content.querySelectorAll('p,figcaption')]){
        const raw=paragraphSources.get(original);if(!raw)continue;
        const offset=block.raw.indexOf(raw,search);if(offset<0)continue;search=offset+raw.length;
        paragraphOffsets.set(original,{offset,raw});
        if(prefs.layout==='off')continue;
        const pieces=sentences(raw);if(!pieces.some(s=>/[\p{L}]/u.test(s.text.replace(/⟦\d+⟧/g,''))))continue;
        const group=document.createDocumentFragment();let end=0;
        for(const s of pieces){
          if(s.start>end)group.append(document.createTextNode(raw.slice(end,s.start)));end=s.end;
          const pair=node('div',null,'bi-pair');group.append(pair);
          const primary=appendOriginal(pair,s.raw,block,offset+s.start);
          const secondary=node('div',null,'bi-line bi-translated');pair.append(secondary);primary.lang=s.lang;
          (s.lang===prefs.layout?secondary:primary).classList.add('bi-secondary');
          const info={...s,index:block.index,file:block.file,offset:offset+s.start,secondary,pair,primary};
          sentenceNodes.set(pair,info);
          const got=correction(info) || cache.get(keyFor(prefs.provider,s.lang,s.text));
          if(got)paintPair(info,got);
          else if(!/[\p{L}]/u.test(s.text.replace(/⟦\d+⟧/g,'')))secondary.hidden=true;
          else {pairStatus(info,'正在翻译…');if(observer)observer.observe(pair);else queue.add(info);}
        }
        if(end<raw.length)group.append(document.createTextNode(raw.slice(end)));if(original.tagName==='FIGCAPTION')original.replaceChildren(group);else original.replaceWith(group);
      }
    }
    if(queue.size)void pump();
    refreshNotes();updateBilingualProvider();
  }
  function redraw(){
    if(!paper())return;
    clearSelection();
    for(const row of el('passage').querySelectorAll('.reading-block'))renderBlock(paper().blocks[Number(row.dataset.block)],paper(),row.querySelector('.reading-content'));
    mount();
  }
  const parent=n=>n?.nodeType===1?n:n?.parentElement;
  function anchor(block,model,start,end){
    return {file:block.file,line:block.line,offset:start,exact:model.text.slice(start,end),before:model.text.slice(Math.max(0,start-64),start),after:model.text.slice(end,end+64)};
  }
  function rangeInfo(){
    const sel=getSelection();if(!sel?.rangeCount || sel.isCollapsed)return null;
    const range=sel.getRangeAt(0),a=parent(range.startContainer),b=parent(range.endContainer);
    const first=a?.closest('.reading-content'),last=b?.closest('.reading-content');
    if(!first || !last || !el('passage').contains(first) || !el('passage').contains(last))return null;
    const primaryRow=first.closest('.reading-block'),index=Number(primaryRow.dataset.block),block=paper().blocks[index];
    const trans=a.closest('.bi-translated'),samePair=a.closest('.bi-pair')===b.closest('.bi-pair')?sentenceNodes.get(a.closest('.bi-pair')):null;
    let anchors=[],mapped=null,text='';
    if(trans && trans===b.closest('.bi-translated') && samePair){
      const section=visibleText(trans,true),at=selectionSlice(section,range);
      if(!at)return null;text=section.text.slice(at.start,at.end);
      const model=visibleText(first),r=document.createRange();r.selectNodeContents(samePair.primary);
      const part=selectionSlice(model,r);if(part)anchors.push(anchor(block,model,part.start,part.end));
      return {index,text,anchors,lang:other(samePair.lang),mapped:null,sentence:samePair,translated:true};
    }
    for(const row of el('passage').querySelectorAll('.reading-block')){
      const content=row.querySelector('.reading-content');if(!range.intersectsNode(content))continue;
      const model=visibleText(content),part=selectionSlice(model,range);if(!part)continue;
      anchors.push(anchor(paper().blocks[Number(row.dataset.block)],model,part.start,part.end));
    }
    text=anchors.map(m=>m.exact).join('\n\n');if(!text)return null;
    const para=a.closest('p,figcaption'),r=paragraphOffsets.get(para);
    if(r && b.closest('p,figcaption')===para){
      const lo=sourcePoint(range.startContainer,range.startOffset),hi=sourcePoint(range.endContainer,range.endOffset);
      if(lo!==null && hi!==null && lo<hi){
        let start=r.offset+lo,end=r.offset+hi;
        while(start<end && /\s/.test(block.raw[start]))start++;
        while(end>start && /\s/.test(block.raw[end-1]))end--;
        // A partial selection across different formatting wrappers cannot be replaced unambiguously.
        if(parent(range.startContainer)===parent(range.endContainer) && start<end)mapped=makeTarget(block,start,end);
      }
    }
    if(!mapped && samePair && visibleText(samePair.primary).text.trim()===text)mapped=makeTarget(block,samePair.offset,samePair.offset+samePair.raw.length);
    if(!mapped && first===last && block.kind==='paragraph' && visibleText(first).text.trim()===text)mapped=makeTarget(block,0,block.raw.length);
    return {index,text,anchors,mapped,lang:language(text),sentence:samePair};
  }
  function makeTarget(block,start,end) {
    const raw=block.raw.slice(start,end);
    return {...templateOf(raw),raw,offset:start,end,index:block.index,file:block.file,blockRaw:block.raw};
  }
  function pickSentence(target){
    picked=sentenceNodes.get(target.closest('.bi-pair'))||null;
    if(picked)return;
    const p=target.closest('p,figcaption'),part=paragraphOffsets.get(p),block=entry();
    if(part && block && part.raw!==block.raw) picked={...templateOf(part.raw),raw:part.raw,offset:part.offset,index:block.index,file:block.file,primary:p};
  }
  function context(){
    const block=entry();if(selected?.index===block.index)return selected;
    const content=rowFor(block.index)?.querySelector('.reading-content');if(!content)throw Error('请先打开一段正文。');
    const model=visibleText(content);
    if(picked && picked.index===block.index){
      const r=document.createRange();r.selectNodeContents(picked.primary);const q=selectionSlice(model,r);
      return {index:block.index,text:picked.text,lang:picked.lang,sentence:picked,mapped:makeTarget(block,picked.offset,picked.offset+picked.raw.length),
        anchors:q?[anchor(block,model,q.start,q.end)]:[]};
    }
    const txt=model.text.trim();const at=model.text.indexOf(txt);
    return {index:block.index,text:txt,lang:language(txt),anchors:txt?[anchor(block,model,at,at+txt.length)]:[],
      mapped:block.kind==='paragraph'?makeTarget(block,0,block.raw.length):null};
  }
  function capture(){
    const info=rangeInfo();if(!info)return null;selected=info;picked=info.sentence||null;
    const key=info.index+' '+info.text;
    if(prefs.automatic && key!==dismissed && key!==lookupKey){lookupKey=key;scheduleLookup(info,key);}
    return info;
  }
  function scheduleLookup(info,key){
    hideQuick();const n=lookupSeq;
    lookupTimer=setTimeout(async()=>{
      if(!selected || key!==lookupKey || el('translator').open || document.querySelector('dialog[open]'))return;
      const chosen=prefs.provider,direction=langName[info.lang]+' → '+opposite(info.lang);
      el('quick-direction').textContent=providers[chosen]+' · '+direction;el('quick-result').textContent='正在翻译…';el('quick-translation').hidden=false;
      try{
        const [result]=await translateTexts(info.lang,[info.text],id,chosen);
        if(n!==lookupSeq)return;
        el('quick-direction').textContent=providers[result.provider]+(result.provider!==chosen?'（Google 限流）':'')+' · '+direction;
        el('quick-result').textContent=result.text;
      }
      catch(e){if(n===lookupSeq)el('quick-result').textContent=e.message;}
    },550);
  }
  el('quick-close').onclick=()=>{dismissed=lookupKey;hideQuick();};
  function refreshNotes(){
    el('notes-count').textContent=notes.length?' '+notes.length:'';
    if(!paper())return;
    anchorsOnPage.clear();
    const rows=[...el('passage').querySelectorAll('.reading-block')].map(row=>{
      row.querySelector('.reading-note-tag')?.remove();row.classList.remove('with-notes');
      return {row,block:paper().blocks[Number(row.dataset.block)],model:visibleText(row.querySelector('.reading-content')),notes:new Set()};
    });
    const ranges={gold:[],mint:[],rose:[]};
    for(const note of notes)for(const a of note.anchors){
      const candidates=[];
      for(const r of rows)if(r.block.file===a.file){
        const match=locateExcerpt(r.model.text,a);
        if(match)candidates.push({r,...match,d:Math.abs(r.block.line-a.line)});
      }
      candidates.sort((x,y)=>y.score-x.score || x.d-y.d);
      const hit=candidates[0];if(!hit || (candidates[1]?.score===hit.score && candidates[1].d===hit.d))continue;
      // If a distant unqualified quote occurs repeatedly in this file, wait for better context.
      if(hit.d && !hit.score && paper().blocks.some(b=>b!==hit.r.block && b.file===a.file && b.raw.includes(a.exact)))continue;
      const {r,at}=hit;r.notes.add(note);
      if(!anchorsOnPage.has(note.id))anchorsOnPage.set(note.id,r.block.index);
      for(const item of r.model.nodes){
        const lo=Math.max(at,item.start),hi=Math.min(at+a.exact.length,item.end);
        if(lo<hi){const range=document.createRange();range.setStart(item.node,lo-item.start);range.setEnd(item.node,hi-item.start);ranges[note.color].push(range);}
      }
    }
    if(globalThis.CSS?.highlights && 'Highlight' in globalThis){
      for(const c of Object.keys(ranges)){const h=new Highlight();for(const range of ranges[c])h.add(range);CSS.highlights.set('reader-'+c,h);}
    }
    for(const r of rows)if(r.notes.size){
      r.row.classList.add('with-notes');
      const b=button(r.notes.size+' 条批注',e=>{e.stopPropagation();if(r.notes.size===1)openNote([...r.notes][0]);else book([...r.notes]);},'reading-note-tag');r.row.append(b);
    }
  }
  function book(list=notes){
    const host=el('note-list');host.replaceChildren();
    if(!list.length)host.append(node('p','选中正文后点「批注」，就能在这里找回标记。'));
    for(const n of list){
      const box=node('section',null,'note-entry'),a=n.anchors[0];
      box.append(node('small',a.file+' · L'+a.line),node('blockquote',n.quote),node('p',n.body));
      box.append(button('定位原文',()=>jump(n)),button('编辑批注',()=>openNote(n)));host.append(box);
    }
    show(el('note-book'));
  }
  function jump(n){
    const a=n.anchors[0],p=paper();let i=anchorsOnPage.get(n.id);
    if(i===undefined){
      const blocks=p.blocks.filter(b=>b.file===a.file).sort((x,y)=>Math.abs(x.line-a.line)-Math.abs(y.line-a.line));
      const b=blocks.find(b=>b.raw.includes(a.exact))||blocks[0];
      if(!b){notice('原文件已移动，批注本保留了当时的选文。');el('note-book').close();return;}i=b.index;
    }
    el('note-book').close();move(i);const found=anchorsOnPage.get(n.id);
    if(found===undefined)notice('已定位到原文件附近。正文有变动，批注本保留了当时的选文。');
    else {const r=rowFor(found);r?.scrollIntoView({block:'center'});}
  }
  const noteState=t=>{el('note-state').textContent=t;};
  function openNote(existing=null){
    const c=existing?null:context();
    if(!existing && (!c.anchors.length || c.text.length>16000 || c.anchors.some(a=>a.exact.length>12000)))throw Error('请选取较短的正文再批注。');
    const n=existing || {id:crypto.randomUUID(),version:0,anchors:c.anchors,quote:c.text,body:'',color:'gold'};
    const key='paper-mobile:note-draft:'+id+':'+(existing?n.id:JSON.stringify(n.anchors));
    let d;try{d=JSON.parse(sessionStorage.getItem(key));}catch{}
    editNote={...n};noteDraft=key;noteBusy=false;
    el('note-title').textContent=existing?'编辑批注':'写批注';el('note-quote').textContent=n.quote;
    el('note-body').value=d?.body??n.body;editNote.color=d?.color||n.color;setPressed('note-colors',editNote.color);
    el('note-remove').hidden=!n.version;el('note-remove').textContent='删除批注';el('note-save').disabled=false;noteState('');hideQuick();show(el('note-editor'));
  }
  function stashNote(){if(noteDraft && editNote)sessionStorage.setItem(noteDraft,JSON.stringify({body:el('note-body').value,color:editNote.color}));}
  el('note-body').oninput=stashNote;colorBtns(el('note-colors'),noteColors,k=>{editNote.color=k;setPressed('note-colors',k);stashNote();});
  function noteDone(){
    sessionStorage.removeItem(noteDraft);noteDraft=null;editNote=null;el('note-editor').close();refreshNotes();if(el('note-book').open)book();
  }
  async function saveNote(remove=false){
    if(noteBusy)return;
    const n=editNote,p=id;noteBusy=true;el('note-save').disabled=true;
    try{
      if(remove){
        await api(base(p)+'/notes/'+n.id+'/remove',{version:n.version});if(id!==p)return;notes=notes.filter(x=>x.id!==n.id);
      }else{
        const saved=await api(base(p)+'/notes',{...n,body:el('note-body').value});if(id!==p)return;
        notes=[saved,...notes.filter(x=>x.id!==saved.id)];
      }
      if(editNote===n)noteDone();else refreshNotes();
    }catch(e){noteState(e.message);if(e.status===409)await load();}
    finally{noteBusy=false;el('note-save').disabled=false;}
  }
  el('notes-open').onclick=act(async()=>{await load();book();});
  el('annotate').onclick=act(()=>openNote());el('note-save').onclick=()=>saveNote();
  el('note-remove').onclick=()=>{if(el('note-remove').textContent==='确认删除')void saveNote(true);else el('note-remove').textContent='确认删除';};

  const trState=t=>{el('translation-state').textContent=t;};
  function labels(){
    el('from-label').textContent=langName[tr.from]+'原文';el('to-label').textContent=opposite(tr.from)+'译文'+(tr.fallback?' · DeepL（Google 限流）':'');
    el('translation-input').lang=tr.from;el('translation-output').lang=other(tr.from);
    el('keep-translation').hidden=!tr.keep;el('use-translation').hidden=!tr.target;
    el('use-translation').textContent='将'+opposite(tr.from)+'放入原稿草稿';
    const ready=!!el('translation-output').value.trim() && !translating;
    el('use-translation').disabled=el('copy-translation').disabled=!ready;
    el('keep-translation').disabled=!(tr.from===tr.target?.lang?ready:el('translation-input').value.trim()) || translating;
    el('translate-now').disabled=!el('translation-input').value.trim() || translating;
  }
  function stashTranslation(){
    if(!tr)return;
    try{sessionStorage.setItem('paper-mobile:translator:'+id,JSON.stringify({from:tr.from,input:el('translation-input').value,output:el('translation-output').value,engine:el('translation-engine').value,fallback:tr.fallback}));}catch{}
  }
  function startTranslation(info=null){
    hideQuick();clearTimeout(trTimer);trSeq++;translating=false;typo=false;
    let old={};if(!info)try{old=JSON.parse(sessionStorage.getItem('paper-mobile:translator:'+id))||{};}catch{}
    const target=info?.mapped||null;
    const keep=target && (info.sentence?.raw===target.raw || [...rowFor(target.index).querySelectorAll('p,figcaption')].some(p=>{
      const part=paragraphOffsets.get(p);return part && sentences(part.raw).some(s=>part.offset+s.start===target.offset && s.raw===target.raw);
    }));
    tr={from:target?.lang||info?.lang||old.from||'en',target,keep,project:id,fallback:!info && !!old.output && old.fallback===true};
    el('translation-input').value=target?.text||info?.text||old.input||'';
    const stored=target && correction(target);
    el('translation-output').value=stored?.text || (info?'':old.output||'');
    el('translation-engine').value=prefs.provider;el('translation-markers').hidden=!target?.slots.length;
    el('translation-markers').querySelector('div').textContent=target?.slots.map((s,i)=>'⟦'+(i+1)+'⟧  '+s).join('\n')||'';
    trState(stored?'已载入校订译文。':(!info && old.output && old.engine!==prefs.provider?'已保留上次的译文，可点「翻译」用'+providers[prefs.provider]+'重译。':''));
    show(el('translator'));labels();
    if(info && !stored)void runTranslation();
  }
  async function runTranslation(){
    if(!tr)return;
    const session=tr,input=el('translation-input').value.trim(),from=tr.from,n=++trSeq;
    clearTimeout(trTimer);if(!input){el('translation-output').value='';tr.fallback=false;translating=false;labels();return;}
    translating=true;typo=false;labels();trState('正在翻译…');
    try{
      const chosen=el('translation-engine').value;
      let value,actual=chosen;
      if(el('translation-engine').value==='browser'){
        const instance=displayEngine.get(from) || await window.Translator.create({sourceLanguage:from,targetLanguage:other(from)});
        displayEngine.set(from,instance);value=await instance.translate(input);
      }else if(el('translation-engine').value==='bridge'){
        const r=await api(base(session.project)+'/translate',{engine:'bridge',from,to:other(from),texts:[input]});value=r.texts[0];
      }else {
        const [result]=await translateTexts(from,[input],session.project,chosen);
        value=result.text;actual=result.provider;
      }
      if(n!==trSeq || session!==tr)return;
      session.fallback=actual!==chosen;el('translation-output').value=value;stashTranslation();trState('');
    }catch(e){if(n===trSeq)trState(e.message);}
    finally{if(n===trSeq){translating=false;labels();}}
  }
  function scheduleTranslation(){
    trSeq++;clearTimeout(trTimer);translating=false;typo=false;tr.fallback=false;el('translation-output').value='';stashTranslation();labels();trState('');
    if(el('translation-engine').value==='bridge')trState('点「翻译」将本栏文字交给 Bridge 精译。');
    else if(el('translation-input').value.trim())trTimer=setTimeout(runTranslation,450);
  }
  el('translation-input').oninput=e=>{if(!e.isComposing)scheduleTranslation();};
  el('translation-input').oncompositionend=scheduleTranslation;
  el('translation-output').oninput=()=>{trSeq++;clearTimeout(trTimer);typo=true;translating=false;tr.fallback=false;trState('译文已编辑。');labels();stashTranslation();};
  el('swap-languages').onclick=()=>{
    const input=el('translation-input'),output=el('translation-output'),changed=typo;
    ++trSeq;clearTimeout(trTimer);translating=false;typo=false;tr.fallback=false;
    [input.value,output.value]=[output.value,input.value];tr.from=other(tr.from);labels();stashTranslation();trState('');
    if(changed && input.value.trim()){if(el('translation-engine').value==='bridge')scheduleTranslation();else void runTranslation();}
  };
  if('Translator' in window)el('translation-engine').append(new Option('浏览器本地翻译','browser'));
  el('translation-engine').onchange=()=>{
    const service=el('translation-engine').value;
    if(Object.hasOwn(providers,service) && prefs.provider!==service){
      prefs.provider=service;applyPrefs();if(prefs.layout!=='off')redraw();
    }
    el('translation-output').value='';typo=false;tr.fallback=false;stashTranslation();
    if(service==='bridge'){++trSeq;clearTimeout(trTimer);translating=false;labels();trState('点「翻译」将本栏文字交给 Bridge 精译。');}
    else void runTranslation();
  };
  for(const provider of ['google','deepl']){
    const link=el('open-'+provider+'-translate');
    link.onclick=()=>{
      const text=el('translation-input').value.trim(),from=tr.from,to=other(from);
      if(provider==='google'){
        const url=new URL('https://translate.google.com/');
        url.search=new URLSearchParams({sl:from==='zh'?'zh-CN':'en',tl:to==='zh'?'zh-CN':'en',text,op:'translate'});
        link.href=url.href;
      }else link.href='https://www.deepl.com/translator#'+from+'/'+(to==='zh'?'zh-Hans':'en')+'/'+encodeURIComponent(text);
    };
  }
  el('translate-now').onclick=()=>void runTranslation();
  el('copy-translation').onclick=act(async()=>{await navigator.clipboard.writeText(el('translation-output').value);trState('已复制译文。');},e=>trState(e.message));
  el('keep-translation').onclick=act(async()=>{
    const session=tr,t=tr.target,v=(tr.from===t.lang?el('translation-output'):el('translation-input')).value.trim();
    translatedTex(v,t.slots);
    const c=correction(t),body={file:t.file,source:t.raw,lang:other(t.lang),text:v,version:c?.version||0};
    const saved=await api(base(tr.project)+'/corrections',body);if(tr!==session)return;
    corrections=corrections.filter(r=>r!==c);corrections.push({...body,...saved});
    for(const pair of el('passage').querySelectorAll('.bi-pair')){const info=sentenceNodes.get(pair);if(info.file===t.file && info.raw===t.raw)paintPair(info,{text:v});}
    updateBilingualProvider();
    trState('已保存这句的对照译文。');
  },async e=>{trState(e.message);if(e.status===409)await load();});
  el('use-translation').onclick=act(()=>{
    if(tr.project!==id)throw Error('论文已切换，请重新选句。');
    const t=tr.target,tex=translatedTex(el('translation-output').value.trim(),t.slots);
    replace(t,tex);el('translator').close();notice('译文已放入该段草稿。核对后点「保存本段」。');
  },e=>trState(e.message));
  el('translator').addEventListener('close',()=>{++trSeq;clearTimeout(trTimer);stashTranslation();translating=false;});
  el('open-translator').onclick=el('reader-translate').onclick=()=>startTranslation();
  el('translate-selection').onclick=el('quick-open').onclick=act(()=>startTranslation(context()));
  return {mount,title,load,reset,clearSelection,hideQuick,capture,pickSentence,
    get busy(){return !!document.querySelector('.reader-dialog[open]');}};
}
