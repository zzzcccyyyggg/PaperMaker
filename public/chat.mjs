import { hostPicker, workspaceLocation } from './host-picker.mjs';

const el = id => document.getElementById(id);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
function appendLinks(host, text) {
  const links = /\[([^\]\n]+)\]\((https?:\/\/(?:[^\s()<>"\x60]|\([^\s()<>"\x60]*\))+)\)|(https?:\/\/(?:[^\s()<>"\x60，。；！？【】（）《》、]|\([^\s()<>"\x60]*\))+)/gi;
  let end = 0;
  for (const match of text.matchAll(links)) {
    const target = match[2] || match[3].replace(/[.,;:!?]+$/, '');
    let url;
    try { url = new URL(target); } catch { continue; }
    if (url.username || url.password) continue;
    host.append(document.createTextNode(text.slice(end, match.index)));
    const link = document.createElement('a');
    link.href = url.href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = match[1] || target;
    host.append(link);
    end = match.index + (match[2] ? match[0].length : target.length);
  }
  host.append(document.createTextNode(text.slice(end)));
}
function answerText(host, text) {
  const pattern=/(\x60\x60\x60[\s\S]*?\x60\x60\x60|\x60[^\x60\n]+\x60|\\\[[\s\S]*?\\\]|\\\([\s\S]*?\\\)|\$\$[\s\S]*?\$\$|\$[^$\n]+\$|\*\*[^*]+\*\*)/g;
  for (const part of text.split(pattern)) {
    if (!part) continue;
    if(part.startsWith('\x60\x60\x60') || part.startsWith('\x60')) {
      const fence=part.startsWith('\x60\x60\x60'), code=document.createElement(fence?'pre':'code');
      code.textContent=fence?part.slice(3,-3).replace(/^[\w+-]*\n/,''):part.slice(1,-1);host.append(code);
    } else if(part.startsWith('**') && part.endsWith('**')) {
      const strong=document.createElement('strong');appendLinks(strong,part.slice(2,-2));host.append(strong);
    } else if((part.startsWith('\\(')||part.startsWith('\\[')||part.startsWith('$')) && window.katex) {
      const node=document.createElement('span'), display=part.startsWith('\\[')||part.startsWith('$$'), n=part.startsWith('$')&&!display?1:2;
      try{window.katex.render(part.slice(n,-n),node,{displayMode:display,trust:false,throwOnError:true});host.append(node);}
      catch{host.append(document.createTextNode(part));}
    }else appendLinks(host,part);
  }
}
const names={codex:'Codex',claude:'Claude Code',bridge:'Claude Workspace · Bridge',agy:'Antigravity CLI'};
function savedFolders(choices){
  const entries=choices.map(d=>({d,route:d.route?JSON.parse(d.route):{}}));
  const knownPaths=new Map(), groups=new Map();
  const nativeKey=route=>JSON.stringify([route.profile,route.device,route.workspace]);
  for(const {d,route} of entries){
    if(d.agent==='bridge' && route.workspace && route.cwd)knownPaths.set(nativeKey(route),route.cwd);
  }
  for(const {d,route} of entries){
    const bridge=d.agent==='bridge';
    const location=route.cwd || (bridge && knownPaths.get(nativeKey(route))) || workspaceLocation(route);
    const key=JSON.stringify([bridge?'bridge':'local',route.profile,route.device,location]);
    if(!groups.has(key))groups.set(key,{key,location:location || '工作目录未记录',source:bridge?'Bridge':'本机',items:[]});
    groups.get(key).items.push(d);
  }
  return groups.values();
}
function button(label,fn){
  const node=document.createElement('button');node.type='button';node.className='button button-outline';node.textContent=label;node.onclick=fn;return node;
}
const shellQuote=s=>"'"+s.replaceAll("'","'\"'\"'")+"'";
export function chatPanel({api,current,neighbors,report,notice}){
  const dialog=el('discussion-dialog'), picker=el('discussion-picker'), question=el('question');
  let sshUrl=null,terminalTarget=null,activeWorkspace=null;
  let projectId='',chosen=null,choices=[],materials=[],epoch=0,running=null,live=false,posting=false;
  const base=(id=projectId)=>'/api/mobile/projects/'+encodeURIComponent(id);
  const host=hostPicker(body=>api(base()+'/discussions/discover',body));
  const url=(d=chosen)=>base()+'/discussions/'+encodeURIComponent(d.id);
  const status=t=>{el('chat-status').textContent=t || '';};
  const pickerStatus=t=>{el('picker-status').textContent=t || '';};
  const action=(fn,onError=status)=>(...args)=>{void Promise.resolve().then(()=>fn(...args)).catch(e=>onError(e.message));};
  const draftKey=()=> 'paper-mobile:composer:'+projectId;
  function shortcuts(){el('question-shortcuts').hidden=!materials.length || Boolean(question.value.trim());}
  function persist(){shortcuts();if(projectId)localStorage.setItem(draftKey(),JSON.stringify({question:question.value,materials}));}
  function loadProject(){
    const id=current().projectId;
    if(projectId===id)return;
    projectId=id;chosen=null;choices=[];activeWorkspace=null;host.reset();let d;
    try{d=JSON.parse(localStorage.getItem(draftKey()) || '{}');}catch{d={};}
    question.value=d.question ?? localStorage.getItem('paper-mobile:question:'+id) ?? '';
    materials=Array.isArray(d.materials)?d.materials:[];renderMaterials();
  }
  function updateMaterialSummary(){
    el('materials-summary').textContent='本次摘录（'+materials.length+'）'+(materials.length?' · '+materials[0].text.replace(/\s+/g,' ').slice(0,35):'');
  }
  function renderMaterials(){
    shortcuts();
    el('context-count').textContent=materials.length?' · '+materials.length:'';
    updateMaterialSummary();
    el('material-list').replaceChildren();
    for(const [i,m] of materials.entries()){
      const row=document.createElement('div'),label=document.createElement('label'),text=document.createElement('textarea');
      label.className='field';label.append(m.label+' · '+m.file+' L'+m.line);
      text.rows=2;text.value=m.text;text.setAttribute('aria-label','摘录 '+(i+1));text.oninput=()=>{m.text=text.value;updateMaterialSummary();persist();};
      label.append(text);row.append(label,button('移除',()=>{materials.splice(i,1);persist();renderMaterials();}));el('material-list').append(row);
    }
  }
  function add(items){
    loadProject();
    const next=[...materials];
    for(const m of items){
      if(!m.text?.trim())continue;
      if(!next.some(x=>x.file===m.file && x.line===m.line && x.text===m.text))next.push({...m});
    }
    if(next.length>16 || next.some(m=>m.text.length>32000) || next.reduce((n,m)=>n+m.text.length,0)>48000)throw new Error('摘录过多，请移除部分材料或选中较短的原文。');
    materials=next;persist();renderMaterials();
  }
  function selectedItem(){const c=current();return {label:c.selected?'选中文字':'正文段落',file:c.file,line:c.entry.line,text:c.selected || c.entry.raw};}
  function controls(){
    el('ask-send').disabled=posting || !!running || live;
    el('ask-stop').hidden=!running;el('pick-discussion').disabled=posting;
    el('discussion-title').textContent=chosen?.title || '选择讨论对象';
    el('pick-discussion').textContent=chosen?'切换对话':'连接主机对话';
    el('ask-send').textContent=chosen?'发送':'选择对话';
    el('discussion-origin').textContent=chosen?(chosen.pinned?'已固定 · ':'')+names[chosen.agent]+(chosen.thread?' · '+chosen.thread.slice(0,8):''):'接回主机会话，或新建对话';
    el('handoff-panel').hidden=true;
  }
  function message(m){
    const wrap=document.createElement('section'),label=document.createElement('strong'),p=document.createElement('p');
    wrap.dataset.role=m.role;label.textContent=m.role==='user'?'你':m.role==='status'?'状态':names[chosen?.agent] || '助手';
    if(m.role==='assistant')answerText(p,m.text);else p.textContent=m.text;
    wrap.append(label,p);
    if(m.materials?.length){
      const det=document.createElement('details'),summary=document.createElement('summary');summary.textContent='当时附带的 '+m.materials.length+' 条摘录';det.append(summary);
      for(const item of m.materials){const block=document.createElement('blockquote');block.textContent=item.file+' L'+item.line+'\n'+item.text;det.append(block);}wrap.append(det);
    }
    el('messages').append(wrap);
  }
  async function history(n,follow=true){
    if(!chosen || n!==epoch)return;
    const d=chosen, r=await api(url(d)+'/messages');
    if(n!==epoch || chosen?.id!==d.id)return;
    chosen=r.discussion;live=r.live;terminalTarget=r.terminal;activeWorkspace=r.activeWorkspace;running=r.running;controls();el('messages').replaceChildren();r.messages.forEach(message);
    const scroll=el('chat-scroll');scroll.scrollTop=scroll.scrollHeight;
    status(r.running?'正在回答，可返回阅读。':r.warning || (live?'原会话正在主机终端打开，可在「主机终端」复制问题和摘录。':activeWorkspace===false?'已接回历史工作区。这里可用原对话和摘录继续讨论。':''));
    if(r.running && follow)void watch(d.id,r.running,n).catch(e=>{if(n===epoch)status(e.message);});
  }
  async function watch(d,id,n){
    while(n===epoch && chosen?.id===d && dialog.open){
      const j=await api(base()+'/turns/'+encodeURIComponent(id));
      if(n!==epoch)return;
      if(j.status!=='running'){running=null;await history(n,false);if(j.error)status(j.error);return;}
      await wait(950);
    }
  }
  async function menu(n){
    const r=await api(base()+'/discussions');if(n!==epoch)return false;
    sshUrl=r.ssh;choices=r.discussions;
    const agent=localStorage.getItem('paper-mobile:agent:'+projectId),previous=localStorage.getItem('paper-mobile:chat:'+projectId+':'+agent);
    chosen=choices.find(d=>d.id===r.selected) || choices.find(d=>d.pinned) || choices.find(d=>d.agent===agent && d.thread===previous) || null;
    return true;
  }
  async function open(attach=false){
    loadProject();if(attach)add([selectedItem()]);
    const n=++epoch;if(!dialog.open)dialog.showModal();el('materials').open=false;
    running=null;live=false;terminalTarget=null;activeWorkspace=null;posting=true;controls();el('messages').replaceChildren();status('读取对话…');
    try{
      if(!await menu(n))return;
      status('');
      if(chosen)await history(n);
    }catch(e){if(n===epoch)status(e.message);}
    finally{if(n===epoch){posting=false;controls();}}
  }
  async function use(row){
    if(!dialog.open || (row.project && row.project!==projectId))return;
    const n=++epoch;chosen=row;running=null;live=false;terminalTarget=null;activeWorkspace=null;posting=true;controls();
    if(picker.open)picker.close();el('messages').replaceChildren();status('读取原会话…');
    try{await api(url(row)+'/settings',{select:true});if(n===epoch)await history(n);}
    finally{if(n===epoch){posting=false;controls();}}
  }
  function renderPicker(){
    const rows=el('saved-discussions');
    const expanded=new Set(Array.from(rows.querySelectorAll('details[open]'),group=>group.dataset.folder));
    rows.replaceChildren();el('saved-discussion-section').hidden=!choices.length;
    for(const {key,location,source,items} of savedFolders(choices)){
      const group=document.createElement('details'),summary=document.createElement('summary'),meta=document.createElement('small');
      group.className='saved-folder';group.dataset.folder=key;group.open=expanded.has(key);
      meta.textContent=source+' · '+items.length+' 条对话'+(items.some(d=>d.id===chosen?.id)?' · 含当前对话':'');
      summary.append(location,meta);group.append(summary);
      for(const d of items){
        const b=button((d.pinned?'★ ':'')+d.title,action(()=>use(d),pickerStatus));b.className='shelf-row';
        const small=document.createElement('small');small.textContent=names[d.agent]+(d.id===chosen?.id?' · 当前对话':'');
        b.append(small);group.append(b);
      }
      rows.append(group);
    }
    el('manage-discussion').hidden=!chosen;el('discussion-name').value=chosen?.title || '';
    el('pin-discussion').textContent=chosen?.pinned?'取消固定':'固定这条对话';
  }
  async function pick(){
    if(!picker.open){el('saved-discussions').replaceChildren();picker.showModal();}
    pickerStatus('');el('connect-host').open=!chosen;host.open();renderPicker();
    const n=epoch;if(await menu(n))renderPicker();
  }
  async function settings(change){
    const row=await api(url()+'/settings',change);chosen=row;await menu(epoch);renderPicker();controls();pickerStatus('已保存。');
  }
  async function create(bound){
    const thread=bound?el('host-thread').value.trim():null;
    if(bound && !thread)throw new Error('请选择记录或输入原会话的 ID。');
    const agent=el(bound?'host-provider':'new-agent').value;
    const title=el(bound?'host-alias':'new-name').value.trim() || (bound?names[agent]+' · '+thread.slice(0,8):'论文讨论');
    const b={id:crypto.randomUUID(),agent,title,thread};
    if(bound)Object.assign(b,host.source());
    pickerStatus('连接中…');const d=await api(base()+'/discussions',b);await use(d);
  }
  async function send(){
    if(posting || running || live)return;
    if(!chosen){await pick();return;}
    const prompt=question.value.trim();if(!prompt){question.focus();return;}
    if(materials.some(m=>!m.text.trim()))throw new Error('请移除空摘录。');
    const n=epoch,p=projectId,id=crypto.randomUUID(),picked=materials.map(m=>({...m}));
    posting=true;controls();status('发送中…');
    try{
      const d=chosen;
      const body={id,discussion:d.id,prompt,materials:picked};
      try{await api(base(p)+'/turns',body);}catch(e){if(!(e instanceof TypeError))throw e;await api(base(p)+'/turns',body);}
      if(projectId===p){
        if(question.value.trim()===prompt)question.value='';
        materials=materials.filter(m=>!picked.some(x=>m.text===x.text && m.file===x.file && m.line===x.line));persist();renderMaterials();
      }
      if(n!==epoch)return;
      chosen=d;running=id;message({role:'user',text:prompt,materials:picked});status('正在回答，可返回阅读。');
      void watch(d.id,id,n).catch(e=>{if(n===epoch)status(e.message);});
    }finally{if(n===epoch){posting=false;controls();}}
  }
  function handoff(){
    const box=el('handoff-panel');box.hidden=!box.hidden;
    if(box.hidden)return;
    const route=chosen?.route?JSON.parse(chosen.route):null;
    const cwd=route?.cwd,thread=chosen?.thread;
    let command='';
    if(thread && /^[\da-f-]{36}$/i.test(thread)){
      if(chosen.agent==='bridge'){if(cwd)command='claude-workspace connect '+shellQuote(cwd)+' -- --resume '+thread;}
      else command=(cwd?'cd -- '+shellQuote(cwd)+' && ':'')+({codex:'codex resume ',claude:'claude --resume ',agy:'agy --conversation '}[chosen.agent])+thread;
    }
    if(live && chosen?.agent==='bridge' && /^\$\d+:@\d+\.%\d+$/.test(terminalTarget || '')){
      const attach='tmux attach-session -t '+shellQuote(terminalTarget);
      command='ssh -F "$HOME/.config/claude-workspace-bridge/agent/ssh_config" -t claude-vps '+shellQuote(attach);
    }
    if(live && !terminalTarget)command='';
    el('copy-resume').textContent=live && terminalTarget?'复制原终端连接命令':'复制恢复命令';
    el('ssh-terminal').hidden=!sshUrl;if(sshUrl)el('ssh-terminal').href=sshUrl;
    el('resume-command').textContent=command;el('copy-resume').disabled=!command;
    status(live?'会话正在运行，将问题粘贴到原终端即可。':chosen?.agent==='bridge' && activeWorkspace!==true?
      (cwd?'网页可继续讨论。主机上运行这条命令会把 Bridge 的项目工具切到原目录。':'网页可继续讨论。要在终端启用项目工具，请在主机上指定原工作目录。'):'可在主机终端恢复会话，或把选句粘到已经打开的终端。');
  }
  async function copy(text){if(!text)throw new Error('请先写下问题或选取原文。');await navigator.clipboard.writeText(text);status('已复制。');}
  function suggest(text){question.value=text;persist();question.focus();}
  el('ask-explain').onclick=()=>suggest('这句话是什么意思？请结合我们之前的讨论解释一下。');
  el('ask-origin').onclick=()=>suggest('这句话的出处是什么？请给出能核对的文献或原文。如果现有材料不足，请说明。');
  question.oninput=persist;
  el('pick-discussion').onclick=action(pick);el('picker-close').onclick=()=>picker.close();
  el('chat-close').onclick=el('pick-more').onclick=()=>dialog.close();
  dialog.addEventListener('close',()=>{epoch++;posting=false;running=null;persist();});
  el('bind-host').onclick=action(()=>create(true),pickerStatus);el('create-discussion').onclick=action(()=>create(false),pickerStatus);
  el('rename-discussion').onclick=action(()=>settings({title:el('discussion-name').value}),pickerStatus);
  el('pin-discussion').onclick=action(()=>settings({pinned:!chosen.pinned}),pickerStatus);
  el('add-neighbors').onclick=action(()=>add(neighbors()));el('add-evidence').onclick=action(()=>{const c=current();if(!c.evidence)throw new Error('这段没有可附带的引用材料。');add([{label:'引用材料',file:c.file,line:c.entry.line,text:c.evidence}]);});
  el('ask-send').onclick=action(send);el('ask-stop').onclick=action(()=>running && api(base()+'/turns/'+running+'/stop',{}));
  el('chat-refresh').onclick=action(()=>chosen && history(++epoch));
  el('terminal-handoff').onclick=handoff;el('copy-resume').onclick=action(()=>copy(el('resume-command').textContent));
  el('copy-question').onclick=action(()=>copy([question.value.trim(),...materials.map(m=>m.file+' L'+m.line+'\n'+m.text)].filter(Boolean).join('\n\n')));
  return {open,addSelection(){add([selectedItem()]);notice('已加入本次对话的摘录。');},loadProject,
    reset(){if(picker.open)picker.close();if(dialog.open)dialog.close();persist();epoch++;projectId='';chosen=null;materials=[];renderMaterials();}};
}
