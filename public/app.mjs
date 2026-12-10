import { renderBlock, proseEditor } from './latex.mjs';
import { closestBlock, evidenceFor, loadPaper, searchPaperBlocks } from './paper.mjs';
import { chatPanel } from './chat.mjs?v=2';
import { pdfPanel } from './pdf.mjs';
import { reviewPanel } from './review.mjs';
import { researchPanel } from './research.mjs';
import { readerTools } from './reader.mjs';
import { terminalPanel } from './terminal.mjs';
import { gitPanel } from './git.mjs';

const el = id => document.getElementById(id);
const refPanel = el('ref-panel'), refHome = refPanel.parentNode;
let token='', projects=[], paper=null, index=0, view='read', selection='', readingScroll=0, generation=0, refOrigin=null;
let draft=null, saving=false, editing=false, sourceMode=false, readProse=null, actionsShown=false;
const currentEntry=()=>paper?.blocks[index];
const notice=text=>{el('status').textContent=text || '';};
const report=e=>{el('error').textContent=e?.message || String(e);};
const clear=()=>{notice('');el('error').textContent='';};
function saved(key, storage=localStorage) { try{return JSON.parse(storage.getItem(key));}catch{return null;} }
async function api(url,body,headers={},retry=true) {
  const options={cache:'no-store',headers:{...headers}};
  if(body!==undefined) {
    options.method='POST';options.headers['Content-Type']='application/json';
    options.headers['X-Papilot-Token']=token;options.body=JSON.stringify(body);
  }
  const r=await fetch(url,options);
  let result;
  try { result=await r.json(); } catch { throw new Error('服务未返回有效响应。'); }
  if (!r.ok) {
    if(r.status===403 && retry && /expired/i.test(result.error||'')) {
      token=(await api('/api/state')).csrf;return api(url,body,headers,false);
    }
    const error=new Error(result.error || '请求失败 ('+r.status+')');error.status=r.status;throw error;
  }
  return result;
}
async function upload(url,file,retry=true) {
  const r=await fetch(url,{
    method:'POST',
    cache:'no-store',
    headers:{
      'Content-Type':'application/octet-stream',
      'X-Papilot-Token':token,
      'X-File-Name':encodeURIComponent(file.name || 'upload.bin'),
      'X-File-Type':file.type || '',
    },
    body:file,
  });
  let result;
  try { result=await r.json(); } catch { throw new Error('上传未返回有效响应。'); }
  if (!r.ok) {
    if(r.status===403 && retry && /expired/i.test(result.error||'')) {
      token=(await api('/api/state')).csrf;return upload(url,file,false);
    }
    const error=new Error(result.error || '上传失败 ('+r.status+')');error.status=r.status;throw error;
  }
  return result;
}
function current() {
  const entry=currentEntry();
  if(!entry)throw new Error('请先打开一篇论文。');
  return {projectId:paper.project.id,document:paper.main,file:entry.file,entry,
    revision:paper.sources.get(entry.file).revision,evidence:evidenceFor(paper,entry),selected:selection};
}
const reader=readerTools({api,paper:()=>paper,entry:currentEntry,move,replace:replaceFromTranslation,notice,report});
function openPaperLocation(file, line) {
  if (!paper || !file) return null;
  const clean = file.replace(/\/+$/, '');
  let best = null;
  for (const rel of paper.sources.keys()) {
    if ((clean === rel || clean.endsWith('/' + rel)) && paper.blocks.some(b => b.file === rel)) {
      if (!best || rel.length > best.length) best = rel;
    }
  }
  return best;
}
async function jumpToPaperFile(rel, line) {
  if (!paper || !rel) return;
  await switchView('read');
  move(closestBlock(paper, { file: rel, line: line || 1, raw: '' }), true);
}
const chat=chatPanel({api,upload,current,report,notice,neighbors:()=>{
  const b=currentEntry();
  return [[paper.blocks[b.index-1],'上一段'],[paper.blocks[b.index+1],'下一段']].filter(([x])=>x).map(([x,label])=>({label,file:x.file,line:x.line,text:x.raw}));
},locateFile:openPaperLocation,openFile:jumpToPaperFile,onLayoutChange:()=>{
  syncDesktopOutlineDefault();
  window.dispatchEvent(new Event('resize'));
},onFilesChanged:()=>{
  if(view==='read' && !editing)void reload().catch(report);
  void git.refreshBadge();
}}), pdf=pdfPanel({api,current,report,notice,
  async onLocate(file,line){
    const rel=openPaperLocation(file,line);
    if(!rel)throw new Error('找不到对应的论文源码文件：'+file);
    await jumpToPaperFile(rel,line);
  },
  onAskError(logText){
    void chat.openWithDraft('LaTeX 编译报错，请帮我定位并给出修复建议：\n\n```\n'+logText.slice(0,3000)+'\n```').catch(report);
  }});
const review=reviewPanel({api,project:()=>paper?.project.id,current,onApplied:async()=>{await reload();void git.refreshBadge();},notice,report,
  onDraft(target,value){
    const now=current();
    if(now.projectId!==target.projectId || now.revision!==target.revision || now.file!==target.file || now.entry.start!==target.entry.start)
      throw new Error('当前段落已变化，请重新打开这段的改稿建议。');
    if(editing)keepDraft();
    if(draft && draft.value!==draft.base)throw new Error('这段已有手动修改，请先保存或撤销草稿。');
    replaceFromTranslation({index:now.entry.index,file:now.file,blockRaw:now.entry.raw,offset:0,end:now.entry.raw.length},value);
  }});
const terminal=terminalPanel({api,project:()=>paper?.project,report,onReturn:async()=>{
  if(view==='read')await reload();
  if(view==='research')await research.open();
  if(view==='pdf')await pdf.open();
  void git.refreshBadge();
}});
const git=gitPanel({api,project:()=>paper?.project,onChanged:async()=>{await reload();void git.refreshBadge();},report,notice});
const research=researchPanel({api,project:()=>paper?.project,terminal:terminal.open,report});
const nav=Array.from(document.querySelectorAll('[data-view]'));
const guard=fn=>(...args)=>{Promise.resolve().then(()=>fn(...args)).catch(report);};

function closeRef(restore=false) {
  const origin=refOrigin;refOrigin=null;refPanel.hidden=true;
  if(refPanel.parentNode!==refHome)refHome.append(refPanel);
  if(restore && origin?.isConnected){origin.focus({preventScroll:true});origin.scrollIntoView({block:'nearest'});}
}
function renderReference(trigger) {
  const key=trigger.dataset.reference;
  const info=trigger.dataset.referenceType==='cite'?paper.bibliography.get(key):paper.labels.get(key);
  refOrigin=trigger;el('ref-body').replaceChildren();
  if(info?.entry) {
    const target=info.entry;el('ref-title').textContent=target.title || key;
    renderBlock(target,paper,el('ref-body'));
    const where=document.createElement('small');where.textContent=target.file+' · L'+target.line;el('ref-body').append(where);
  } else if(info) {
    el('ref-title').textContent=info.title || key;
    el('ref-body').textContent=[info.author,info.year,info.file].filter(Boolean).join(' · ');
    const open=document.createElement('button');open.type='button';open.className='button button-quiet';open.textContent='在资料库查看关联';
    open.onclick=guard(async()=>{await switchView('research');research.reference(key);});el('ref-body').append(open);
  } else {
    el('ref-title').textContent=key;el('ref-body').textContent='这处引用需要查看完整排版或原始文献。';
  }
  const block=trigger.closest('.reading-block');
  if(block)block.after(refPanel);
  refPanel.hidden=false;
  if(refPanel.getBoundingClientRect().bottom>innerHeight-64)refPanel.scrollIntoView({block:'center'});
}
refPanel.addEventListener('click',e=>{const a=e.target.closest('[data-reference]');if(a)renderReference(a);});
el('ref-close').onclick=()=>closeRef(true);

function rememberPlace() {
  const b=currentEntry();if(!b)return;
  localStorage.setItem('paper-mobile:place:'+paper.project.id,JSON.stringify({file:b.file,line:b.line,raw:b.raw.slice(0,500)}));
}
function activeBlock() {
  return el('passage').querySelector('[data-block="'+index+'"]');
}
function showActions(on){
  actionsShown=on;el('passage-actions').hidden=!on || view!=='read' || editing;
  el('selection-label').textContent=selection?'已选 '+[...selection].length+' 字':'本段';
}
function mark() {
  const b=currentEntry();
  reader.title(b.section.title);
  el('location').textContent=b.file+' · L'+b.line+(b.endLine!==b.line?'–'+b.endLine:'');
  for(const row of el('passage').querySelectorAll('[data-block]')) row.classList.toggle('selected-block',Number(row.dataset.block)===index);
  for(const link of el('outline').children) {
    if(Number(link.dataset.first)===b.section.first)link.setAttribute('aria-current','location');
    else link.removeAttribute('aria-current');
  }
  el('previous').disabled=index===0;el('next').disabled=index===paper.blocks.length-1;
  const secIdx=paper.sections.indexOf(b.section);
  const prevSec=el('prev-section'), nextSec=el('next-section');
  prevSec.disabled=secIdx<=0;
  prevSec.title=secIdx>0?'上一节：'+paper.sections[secIdx-1].title:'已是第一节';
  nextSec.disabled=secIdx<0 || secIdx>=paper.sections.length-1;
  nextSec.title=secIdx>=0 && secIdx<paper.sections.length-1?'下一节：'+paper.sections[secIdx+1].title:'已是最后一节';
}
function savedDraftFor(b){
  if(!paper || !b)return false;
  const key=draftKey(b);
  const found=saved(key,sessionStorage)||saved(key);
  return Boolean(found && found.value!==found.base);
}
function refreshDraftBadges(){
  if(!paper)return;
  for(const row of el('passage').querySelectorAll('.reading-block')){
    const b=paper.blocks[Number(row.dataset.block)];
    const has=savedDraftFor(b);
    row.classList.toggle('has-draft',has);
    const existing=row.querySelector('.reading-draft-tag');
    if(has && !existing && (!editing || b.index!==index)){
      const tag=document.createElement('button');tag.type='button';tag.className='reading-draft-tag';tag.textContent='未保存草稿';
      tag.onclick=e=>{e.stopPropagation();if(editing && index!==b.index)closeEdit();move(b.index,false);openEdit();};
      row.append(tag);
    }else if((!has || (editing && b.index===index)) && existing)existing.remove();
  }
  const buttons=Array.from(el('outline').children);
  paper.sections.forEach((s,i)=>{
    if(buttons[i])buttons[i].dataset.draft=String(s.blocks.some(savedDraftFor));
  });
}
function drawSection() {
  closeRef();const fragment=document.createDocumentFragment();
  for(const b of currentEntry().section.blocks) {
    const row=document.createElement('div');row.className='reading-block';row.dataset.block=b.index;
    const content=document.createElement('div');content.className='reading-content';row.tabIndex=0;
    renderBlock(b,paper,content);row.append(content);fragment.append(row);
  }
  el('passage').replaceChildren(fragment);mark();reader.mount();refreshDraftBadges();
}
function move(i,scroll=true) {
  if(saving || !paper || !paper.blocks[i])return;
  if(editing && i!==index)closeEdit();
  const old=currentEntry().section;index=i;selection='';reader.clearSelection();closeRef();
  if(old!==currentEntry().section)drawSection();else mark();
  rememberPlace();showActions(true);
  if(scroll)activeBlock()?.scrollIntoView({block:'center'});
}
function captureSelection(){
  const hit=reader.capture();if(!hit)return false;
  index=hit.index;selection=hit.text;mark();showActions(true);rememberPlace();return true;
}
el('passage').addEventListener('click',e=>{
  if(saving || e.target.closest('#pane-edit') || e.target.closest('#ref-panel'))return;
  const row=e.target.closest('.reading-block');if(!row)return;
  if(!editing && captureSelection())return;
  if(editing)closeEdit();
  move(Number(row.dataset.block),false);reader.pickSentence(e.target);
  const link=e.target.closest('[data-reference]');if(link)renderReference(link);
});
el('passage').addEventListener('keydown',e=>{
  if(e.target.matches('.reading-block') && e.key==='Enter'){e.preventDefault();move(Number(e.target.dataset.block),false);el('inline-edit').focus();}
});
document.addEventListener('selectionchange',()=>{
  if(editing){
    const active=window.getSelection();if(active?.rangeCount && readProse && el('edit-prose').contains(active.anchorNode) && el('edit-prose').contains(active.focusNode))
      lastEditRange=readProse.offsets(active.getRangeAt(0));
  }else if(view==='read' && paper && !document.querySelector('dialog[open]'))captureSelection();
});
const mobileOutlineQuery=window.matchMedia('(max-width: 48rem)');
function syncDesktopOutlineDefault(){
  if(mobileOutlineQuery.matches){
    document.body.classList.remove('outline-collapsed');
    el('outline-toggle').setAttribute('aria-expanded',String(document.body.classList.contains('outline-open')));
    return;
  }
  const savedPref=localStorage.getItem('paper-mobile:desktop-outline');
  const shouldCollapse=savedPref!==null?savedPref==='0':(document.body.classList.contains('chat-docked') && window.innerWidth<1360);
  document.body.classList.toggle('outline-collapsed',shouldCollapse);
  el('outline-toggle').setAttribute('aria-expanded',String(!shouldCollapse));
}
function outline(open) {
  if(mobileOutlineQuery.matches){
    document.body.classList.toggle('outline-open',open);
    el('outline-toggle').setAttribute('aria-expanded',String(open));
  }else{
    document.body.classList.toggle('outline-collapsed',!open);
    localStorage.setItem('paper-mobile:desktop-outline',open?'1':'0');
    el('outline-toggle').setAttribute('aria-expanded',String(open));
    window.dispatchEvent(new Event('resize'));
  }
}
mobileOutlineQuery.addEventListener('change',syncDesktopOutlineDefault);
syncDesktopOutlineDefault();
function getScrollTop(){return document.body.classList.contains('chat-docked')?el('manuscript').scrollTop:window.scrollY;}
function setScrollTop(y,smooth=false){
  const target=document.body.classList.contains('chat-docked')?el('manuscript'):window;
  target.scrollTo(smooth?{top:y,behavior:'smooth'}:{top:y});
}
function drawOutline() {
  el('outline').replaceChildren(...paper.sections.map(s=>{
    const b=document.createElement('button');b.type='button';b.textContent=s.title;b.dataset.first=s.first;
    b.dataset.draft=String(s.blocks.some(savedDraftFor));
    if(s.heading?.level>1)b.style.paddingInlineStart='1.5rem';
    b.onclick=guard(async()=>{if(mobileOutlineQuery.matches)outline(false);await switchView('read');move(s.first);});
    return b;
  }));
}
el('outline-toggle').onclick=()=>{
  if(mobileOutlineQuery.matches)outline(!document.body.classList.contains('outline-open'));
  else outline(document.body.classList.contains('outline-collapsed'));
};
el('outline-close').onclick=el('outline-backdrop').onclick=()=>{outline(false);el('outline-toggle').focus();};
const searchDialog=el('search-dialog'), searchInput=el('paper-search');
function highlightSnippet(host,text,terms){
  const safe=terms.filter(Boolean).map(t=>t.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'));
  if(!safe.length){host.textContent=text;return;}
  const re=new RegExp('('+safe.join('|')+')','gi');
  let last=0;
  for(const m of text.matchAll(re)){
    if(m.index>last)host.append(document.createTextNode(text.slice(last,m.index)));
    const mark=document.createElement('mark');mark.textContent=m[0];host.append(mark);
    last=m.index+m[0].length;
  }
  if(last<text.length)host.append(document.createTextNode(text.slice(last)));
}
function runSearch(){
  const list=el('search-results'), count=el('search-count'), q=searchInput.value;
  list.replaceChildren();
  if(!paper){count.textContent='请先打开一篇论文。';return;}
  if(!q.trim()){count.textContent='输入关键词搜索全篇正文、章节、公式或文件名。';return;}
  const {total,terms,hits}=searchPaperBlocks(paper,q,50);
  count.textContent=total?('找到 '+total+' 处'+(total>hits.length?'（显示前 '+hits.length+' 条）':'')):'没有匹配内容。';
  const frag=document.createDocumentFragment();
  for(const hit of hits){
    const btn=document.createElement('button');btn.type='button';btn.className='shelf-row search-hit';
    const meta=document.createElement('small');meta.textContent=hit.section+' · '+hit.file+' L'+hit.line;
    const excerpt=document.createElement('span');excerpt.className='search-snippet';excerpt.dir='auto';
    highlightSnippet(excerpt,hit.snippet,terms);
    btn.append(meta,excerpt);
    btn.onclick=guard(async()=>{searchDialog.close();await switchView('read');move(hit.index,true);});
    frag.append(btn);
  }
  list.append(frag);
}
function openSearch(){
  if(!paper)return;
  if(!searchDialog.open)searchDialog.showModal();
  runSearch();
  searchInput.focus();
  searchInput.select();
}
el('reader-search').onclick=openSearch;
searchInput.oninput=runSearch;
document.addEventListener('keydown',e=>{
  if(e.key==='Escape' && document.body.classList.contains('outline-open'))outline(false);
  if(e.key==='Escape' && !document.body.classList.contains('nav-collapsed') && !document.querySelector('dialog[open]'))setNavOpen(false);
  if((e.ctrlKey || e.metaKey) && e.key.toLowerCase()==='k' && paper && !document.querySelector('dialog[open]')){e.preventDefault();openSearch();}
});

function draftKey(b) { return 'paper-mobile:draft:'+paper.project.id+':'+b.file+':'+b.line; }
const conflict=document.createElement('div');conflict.className='draft-conflict';conflict.hidden=true;el('source').after(conflict);
function putEditor(){
  const row=activeBlock();if(!row)return;
  row.querySelector('.reading-content').hidden=true;
  row.append(el('pane-edit'));el('pane-edit').hidden=false;
}
let lastEditRange=null;
function openEdit(){
  if(!paper || saving)return;
  const b=currentEntry(),src=paper.sources.get(b.file),key=draftKey(b);
  let found=saved(key,sessionStorage)||saved(key);
  if(!found){
    const prefix='paper-mobile:draft:'+paper.project.id+':'+b.file+':';
    const same=Object.keys(localStorage).filter(k=>k.startsWith(prefix)).map(k=>saved(k)).filter(d=>d?.base===b.raw);
    if(same.length===1)found=same[0];
  }
  draft=found || {base:b.raw,value:b.raw,revision:src.revision,file:b.file,start:b.start,end:b.end,key};
  editing=true;lastEditRange=null;sourceMode=b.kind!=='paragraph';selection='';reader.clearSelection();putEditor();paintEditor();showActions(false);refreshDraftBadges();
  conflict.hidden=true;
  if(draft.base!==b.raw && draft.value!==draft.base)showConflict(b.raw,src.revision,b.start,b.end);
  el(sourceMode?'source':'edit-prose').focus({preventScroll:true});
  el('pane-edit').scrollIntoView({block:'nearest'});if(el('revision-tools').open)void review.refresh().catch(report);
}
function paintEditor(){
  el('edit-code').hidden=!sourceMode;el('edit-prose').hidden=sourceMode;
  el('edit-format').hidden=currentEntry().kind!=='paragraph';
  el('edit-format').textContent=sourceMode?'正文编辑':'LaTeX 源码';
  el('source').value=draft.value;
  readProse=sourceMode?null:proseEditor(el('edit-prose'),draft.value,paper);
  editButtons();
}
function closeEdit(remember=true){
  if(!editing)return;
  if(remember)keepDraft();editing=false;readProse=null;review.stop();
  const panel=el('pane-edit');panel.hidden=true;el('editor-home').append(panel);
  const content=activeBlock()?.querySelector('.reading-content');if(content)content.hidden=false;
  draft=null;showActions(true);refreshDraftBadges();
}
function editButtons() {
  const changed=Boolean(draft && draft.value!==draft.base);
  el('inline-edit').disabled=saving;el('save').disabled=saving || !changed;el('discard-draft').hidden=!changed;
  el('propose').disabled=saving || changed;
}
function keepDraft() {
  if(!draft)return;
  draft.value=sourceMode?el('source').value:readProse();
  for(const storage of [localStorage,sessionStorage]){
    if(draft.value===draft.base)storage.removeItem(draft.key);
    else storage.setItem(draft.key,JSON.stringify(draft));
  }
  editButtons();refreshDraftBadges();
}
function showConflict(latest,revision,start,end) {
  conflict.hidden=false;conflict.replaceChildren();el('pane-edit').insertBefore(conflict,el('save').parentElement);
  const title=document.createElement('p');title.textContent='电脑上的原文有更新。请对照最新段落调整你的草稿。';
  const quote=document.createElement('pre');quote.textContent=latest;
  const button=document.createElement('button');button.type='button';button.className='button button-outline';button.textContent='已对照，保留草稿继续编辑';
  button.onclick=()=>{Object.assign(draft,{base:latest,revision,start,end});keepDraft();conflict.hidden=true;clear();el(sourceMode?'source':'edit-prose').focus();};
  conflict.append(title,quote,button);
}
async function save() {
  if(saving || !draft || draft.base===draft.value)return;
  saving=true;editButtons();clear();
  const editDraft={...draft}, b=currentEntry(), p=paper.project.id;
  el('pane-edit').inert=true;
  try {
    const url=paper.base+'/manuscript/source', fresh=await api(url+'?file='+encodeURIComponent(b.file));
    let {start,end}=editDraft;
    if(fresh.revision!==editDraft.revision) {
      const parsed=(await import('./latex.mjs')).parseFile(fresh.text,b.file);
      const matches=parsed.filter(entry=>entry.raw===editDraft.base);
      if(matches.length===1){start=matches[0].start;end=matches[0].end;}
      else {
        const nearest=parsed.filter(entry=>entry.kind===b.kind).sort((x,y)=>Math.abs(x.line-b.line)-Math.abs(y.line-b.line))[0];
        if(!nearest)throw new Error('原段落已移除，你的草稿已留在本机。请从目录选择新的位置。');
        showConflict(nearest.raw,fresh.revision,nearest.start,nearest.end);return;
      }
    }
    if(fresh.text.slice(start,end)!==editDraft.base)throw new Error('原文已变化，请重新对照后保存。');
    const replacement=fresh.text.slice(0,start)+editDraft.value+fresh.text.slice(end);
    const body={id:crypto.randomUUID(),file:b.file,revision:fresh.revision,text:replacement};
    try{await api(url,body);}catch(e){if(!(e instanceof TypeError))throw e;await api(url,body);}
    if(p!==paper.project.id)return;
    for(const storage of [localStorage,sessionStorage]){
      if(saved(editDraft.key,storage)?.value===editDraft.value)storage.removeItem(editDraft.key);
    }
    closeEdit(false);
    await reload({file:b.file,line:b.line,raw:editDraft.value});
    await switchView('read');notice('已保存到 '+b.file+'。');void git.refreshBadge();void api(paper.base+'/manuscript?document='+encodeURIComponent(paper.main),{}).catch(report);
  } finally {saving=false;el('pane-edit').inert=false;editButtons();}
}
el('source').oninput=el('edit-prose').oninput=keepDraft;
el('inline-edit').onclick=guard(openEdit);el('edit-close').onclick=closeEdit;
el('discard-draft').onclick=()=>{
  if(!draft)return;
  for(const storage of [localStorage,sessionStorage])storage.removeItem(draft.key);
  closeEdit(false);notice('已撤销本段草稿。');
};
el('edit-format').onclick=()=>{keepDraft();sourceMode=!sourceMode;paintEditor();el(sourceMode?'source':'edit-prose').focus();};
el('edit-prose').onpaste=e=>{e.preventDefault();document.execCommand('insertText',false,e.clipboardData.getData('text/plain'));};
el('edit-prose').ondrop=e=>e.preventDefault();
el('edit-prose').onbeforeinput=e=>{if(e.inputType.startsWith('format'))e.preventDefault();};
el('pane-edit').onkeydown=e=>{if((e.ctrlKey || e.metaKey) && e.key==='Enter'){e.preventDefault();void save().catch(report);}};
el('revision-tools').ontoggle=()=>{if(editing && el('revision-tools').open)void review.refresh().catch(report);else review.stop();};
el('discuss-selection').onclick=guard(()=>chat.open(true));el('attach-selection').onclick=guard(()=>chat.addSelection());
el('passage-actions-close').onclick=()=>showActions(false);
el('open-discussion').onclick=guard(()=>{setNavOpen(false);return chat.toggle();});
el('split-chat-toggle').onclick=guard(()=>chat.toggle());
el('passage-actions').onpointerdown=e=>{if(selection && e.target.tagName==='BUTTON')e.preventDefault();};
el('save').onclick=guard(save);
function insertSyntax(template){
  const f=el('source');let start=f.selectionStart,end=f.selectionEnd;
  if(!sourceMode){
    keepDraft();[start,end]=lastEditRange || [draft.value.length,draft.value.length];
    sourceMode=true;paintEditor();
  }
  const [before,after='']=template.split('|');
  f.setRangeText(before+f.value.slice(start,end)+after,start,end,'end');f.focus();f.setSelectionRange(start+before.length,end+before.length);keepDraft();
}
for(const b of document.querySelectorAll('[data-insert]'))b.onclick=()=>insertSyntax(b.dataset.insert);
const syntaxGroups={
  '格式':[['加粗','\\textbf{|}'],['斜体','\\emph{|}'],['等宽','\\texttt{|}'],['下划线','\\underline{|}'],['脚注','\\footnote{|}']],
  '公式':[['行内公式','\\(|\\)'],['分式','\\frac{|}{}'],['平方根','\\sqrt{|}'],['上标','^{|}'],['下标','_{|}'],['求和','\\sum_{|}^{}'],['乘号','\\times |'],['小于等于','\\leq |']],
  '引用':[['文献','\\cite{|}'],['交叉引用','\\ref{|}'],['公式编号','\\eqref{|}'],['标签','\\label{|}'],['页码','\\pageref{|}']],
  '结构':[['小节','\\section{|}'],['子节','\\subsection{|}'],['无序列表','\\begin{itemize}\n  \\item |\n\\end{itemize}'],['有序列表','\\begin{enumerate}\n  \\item |\n\\end{enumerate}'],['带编号公式','\\begin{equation}\n  |\n\\end{equation}']]
};
const category=el('syntax-category');
for(const name of Object.keys(syntaxGroups))category.append(new Option(name,name));
function listSyntax(){
  const host=el('syntax-grid');host.replaceChildren();
  for(const [title,code] of syntaxGroups[category.value]){
    const b=document.createElement('button');b.type='button';b.className='shortcut';b.textContent=title;
    const small=document.createElement('small');small.textContent=code.split('\n')[0].replace('|','…');b.append(small);
    b.onpointerdown=e=>e.preventDefault();b.onclick=()=>insertSyntax(code);host.append(b);
  }
}
category.onchange=listSyntax;listSyntax();

function replaceFromTranslation(target,tex){
  const b=paper?.blocks[target.index];
  if(!b || b.raw!==target.blockRaw || b.file!==target.file)throw Error('原段落已变化，请重新选取后应用。');
  if(editing && index!==target.index)closeEdit();
  if(index!==target.index)move(target.index,false);
  if(!editing)openEdit();
  keepDraft();
  if(draft.base!==b.raw || draft.value.slice(0,target.end)!==b.raw.slice(0,target.end))
    throw Error('这处文字已有草稿修改。请在原位编辑里核对，或先复制译文。');
  draft.value=draft.value.slice(0,target.offset)+tex+draft.value.slice(target.end);
  paintEditor();keepDraft();el(sourceMode?'source':'edit-prose').focus({preventScroll:true});
}
el('propose').onclick=guard(async()=>{
  el('propose').disabled=true;
  try {await review.submit();} finally {editButtons();}
});

async function reload(anchor) {
  if(!paper)return;
  const chosen=paper.project,old=anchor || currentEntry(),n=++generation;
  const loaded=await loadPaper(api,chosen);
  if(n!==generation)return;
  const wasEditing=editing;if(wasEditing)closeEdit();
  paper=loaded;index=closestBlock(paper,old);reader.clearSelection();selection='';drawOutline();drawSection();if(wasEditing)openEdit();void reader.load().catch(report);
}
async function choose(id) {
  const chosen=projects.find(p=>p.id===id);if(!chosen)return;
  const n=++generation;clear();notice('正在打开论文…');
  if(editing)closeEdit();reader.reset();chat.reset();showActions(false);review.reset();pdf.reset();research.reset();terminal.reset();git.reset();closeRef();draft=null;selection='';
  el('manuscript').inert=true;el('outline-panel').inert=true;
  let loaded;
  try{loaded=await loadPaper(api,chosen);}
  catch(e){if(n===generation && paper)el('project').value=paper.project.id;notice('');throw e;}
  finally{if(n===generation){el('manuscript').inert=false;el('outline-panel').inert=false;}}
  if(n!==generation)return;
  paper=loaded;index=closestBlock(paper,saved('paper-mobile:place:'+id));view='read';readingScroll=0;
  localStorage.setItem('paper-mobile:project',id);el('project').value=id;
  localStorage.setItem('papilot:project',id);
  chat.loadProject();drawOutline();drawSection();void reader.load().catch(report);void git.refreshBadge();await switchView('read');setScrollTop(0);void chat.autoOpenDesktop().catch(report);
  if(paper.warnings.length)notice(paper.warnings.join(' · '));
}
async function projectMenu(value) {
  const [snapshot,home]=await Promise.all([api('/api/state'),api('/api/mobile/home')]);token=snapshot.csrf;projects=snapshot.projects;
  el('project').replaceChildren(...projects.map(p=>new Option(p.name==='example-paper'?'Latency under load · 示例稿':p.name,p.id)));
  const switched=home.project && localStorage.getItem('paper-mobile:default')!==home.project;
  const id=value || (switched && home.project) || localStorage.getItem('paper-mobile:project') || home.project;
  if(home.project)localStorage.setItem('paper-mobile:default',home.project);
  if(projects.length)await choose(projects.some(p=>p.id===id)?id:projects[0].id);
  else {notice('打开一个包含 LaTeX 主文件的论文目录。');el('project-dialog').showModal();}
}
async function openProject(copy) {
  const dialog=el('project-dialog'), msg=el('project-message');
  const path=el('project-path').value.trim(),main=el('project-main').value.trim();
  if(!path){msg.textContent='请输入服务器上的论文路径。';return;}
  el('project-open-submit').disabled=el('project-import-submit').disabled=true;msg.textContent='正在打开…';
  try{
    const result=await api('/api/mobile/'+(copy?'import':'open'),{path,main});
    if(!result.project) {msg.textContent='请填写主文件。'+(result.candidates||[]).slice(0,8).join('、');el('project-main').focus();return;}
    await projectMenu(result.project.id);dialog.close();msg.textContent='';notice((copy?'独立副本保存在 ':'已打开 ')+result.project.path);
  }catch(e){msg.textContent=e.message;}
  finally{el('project-open-submit').disabled=el('project-import-submit').disabled=false;}
}
el('project').onchange=guard(()=>choose(el('project').value));
el('open-project').onclick=()=>{el('project-message').textContent='';el('project-dialog').showModal();el('project-path').focus();};
el('project-close').onclick=()=>el('project-dialog').close();
el('project-open-submit').onclick=()=>void openProject(false);
el('project-import-submit').onclick=()=>void openProject(true);
el('project-set-default').onclick=guard(async()=>{
  if(!paper)return;
  await api('/api/mobile/projects/'+encodeURIComponent(paper.project.id)+'/default',{});
  localStorage.setItem('paper-mobile:default',paper.project.id);
  el('project-message').textContent='默认论文已设为 '+paper.project.name+'。';
});
el('native-link').onclick=()=>{if(paper)localStorage.setItem('papilot:project',paper.project.id);};

const viewMeta={read:{label:'阅读',icon:'icon-book'},pdf:{label:'PDF',icon:'icon-pdf'},research:{label:'资料库',icon:'icon-shelf'}};
function setNavOpen(open){
  document.body.classList.toggle('nav-collapsed',!open);
  el('nav-drawer-toggle')?.setAttribute('aria-expanded',String(open));
}
function syncNavToggleLabel(next){
  const meta=viewMeta[next] || viewMeta.read;
  const label=el('nav-current-label'), icon=el('nav-current-icon');
  if(label)label.textContent=meta.label;
  if(icon)icon.className='icon '+meta.icon;
}
setNavOpen(false);
syncNavToggleLabel(view);
el('nav-drawer-toggle')?.addEventListener('click',e=>{
  e.stopPropagation();
  setNavOpen(document.body.classList.contains('nav-collapsed'));
});
el('nav-drawer-close')?.addEventListener('click',e=>{
  e.stopPropagation();
  setNavOpen(false);
});
document.addEventListener('click',e=>{
  if(!document.body.classList.contains('nav-collapsed') && !e.target.closest('.view-navigation')){
    setNavOpen(false);
  }
});

async function switchView(next) {
  if(!paper)return;
  const previous=view;
  if(previous==='read' && next!=='read') {
    readingScroll=getScrollTop();
    const active=activeBlock()?.getBoundingClientRect();
    if(active && (active.bottom<0 || active.top>innerHeight)) {
      const row=Array.from(el('passage').querySelectorAll('[data-block]')).find(r=>{const rect=r.getBoundingClientRect();return rect.bottom>60 && rect.top<innerHeight-70;});
      if(row)move(Number(row.dataset.block),false);
    }
  }
  if(editing && next!=='read')closeEdit();
  if(next!=='read')reader.hideQuick();
  view=next;syncNavToggleLabel(next);showActions(actionsShown);clear();closeRef();pdf.stop();review.stop();
  el('chapter').hidden=next!=='read';el('location').parentElement.hidden=next!=='read';
  for (const b of nav) {
    const selected=b.dataset.view===next;
    b.setAttribute('aria-pressed',String(selected));el('pane-'+b.dataset.view).hidden=!selected;
  }
  if(next==='read'){
    mark();
    if(previous!=='read')setScrollTop(readingScroll);
    return;
  }
  setScrollTop(0);
  if(next==='pdf')await pdf.open();
  if(next==='research')await research.open();
}
for(const b of nav)b.onclick=guard(()=>{setNavOpen(false);return switchView(b.dataset.view);});
el('show-pdf').onclick=guard(()=>switchView('pdf'));
el('previous').onclick=()=>move(index-1);el('next').onclick=()=>move(index+1);
el('prev-section').onclick=()=>{
  if(!paper)return;
  const i=paper.sections.indexOf(currentEntry().section);
  if(i>0){move(paper.sections[i-1].first,false);setScrollTop(0,true);}
};
el('next-section').onclick=()=>{
  if(!paper)return;
  const i=paper.sections.indexOf(currentEntry().section);
  if(i>=0 && i<paper.sections.length-1){move(paper.sections[i+1].first,false);setScrollTop(0,true);}
};
window.addEventListener('beforeunload',e=>{if(editing && draft && draft.value!==draft.base){e.preventDefault();e.returnValue='';}});
document.addEventListener('visibilitychange',()=>{
  if(!document.hidden && paper && view==='read' && !editing && !document.querySelector('dialog[open]'))void reload().catch(report);
});
void projectMenu().catch(report);
