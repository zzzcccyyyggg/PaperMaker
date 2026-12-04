const el=id=>document.getElementById(id);
const keys={interrupt:'\x03',escape:'\x1b',tab:'\t',left:'\x1b[D',up:'\x1b[A',down:'\x1b[B',right:'\x1b[C',enter:'\r'};

export function applyCtrlModifier(value) {
  if (typeof value !== 'string' || !value.length) return value;
  const ch = value[0];
  if (ch >= 'a' && ch <= 'z') return String.fromCharCode(ch.charCodeAt(0) - 96) + value.slice(1);
  if (ch >= 'A' && ch <= 'Z') return String.fromCharCode(ch.charCodeAt(0) - 64) + value.slice(1);
  const specials = { '@': '\x00', '[': '\x1b', '\\': '\x1c', ']': '\x1d', '^': '\x1e', '_': '\x1f', '?': '\x7f', ' ': '\x00' };
  if (Object.hasOwn(specials, ch)) return specials[ch] + value.slice(1);
  return value;
}

export function terminalPanel({api,project,onReturn,report}){
  const dialog=el('terminal-dialog'),screen=el('terminal-screen'),menu=el('terminal-repo'),status=el('terminal-status'),end=el('terminal-end');
  const ctrlBtn=dialog.querySelector('[data-mod="ctrl"]');
  let term,fit,active,opening=0,modules,resizeTimer,ctrlArmed=false;
  let readGeneration=0;
  function setCtrl(on){ctrlArmed=Boolean(on);if(ctrlBtn)ctrlBtn.setAttribute('aria-pressed',String(ctrlArmed));}
  function sessionKey(id,repo){return 'paper-mobile:terminal:'+id+':'+(repo||'paper');}
  function disconnect(){++opening;++readGeneration;active=null;clearTimeout(resizeTimer);setCtrl(false);}
  function showError(e){status.textContent=e.message || '终端连接中断。';}
  function resize(){
    if(!dialog.open || !term)return;
    fit.fit();
    const s=active;if(!s || s.exited)return;
    clearTimeout(resizeTimer);resizeTimer=setTimeout(()=>api(s.url+'/resize',{cols:term.cols,rows:term.rows}).catch(showError),120);
  }
  function send(value){
    const s=active;if(!s || s.exited || !value)return;
    // Keep keystrokes ordered. A repeated sequence is acknowledged without replay.
    for(let i=0;i<value.length;i+=2048){
      const text=value.slice(i,i+2048);
      s.queue=s.queue.then(async()=>{
        if(s.failed)return;
        const payload={sequence:s.sequence,text};
        let ack;
        try{ack=await api(s.url+'/input',payload);}
        catch(err){if(!(err instanceof TypeError))throw err;ack=await api(s.url+'/input',payload);}
        s.sequence=ack.sequence;
      }).catch(err=>{s.failed=true;if(active===s){showError(err);end.textContent='结束会话';}});
    }
  }
  async function read(s){
    const version=++readGeneration;let after=0,failures=0;
    while(active===s && dialog.open && version===readGeneration){
      try{
        const result=await api(s.url+'/read',{after});
        if(active!==s || version!==readGeneration)return;
        if(result.reset)term.reset();
        if(result.text)await new Promise(resolve=>term.write(result.text,resolve));
        after=result.after;failures=0;
        if(result.exited){s.exited=true;status.textContent='会话已结束';end.textContent='新建会话';return;}
        status.textContent='已连接';
      }catch(err){
        if(active!==s || version!==readGeneration)return;
        if(err.status===410){sessionStorage.removeItem(s.storage);s.exited=true;end.textContent='新建会话';showError(err);return;}
        status.textContent='正在重新连接…';
        await new Promise(resolve=>setTimeout(resolve,Math.min(8000,750*++failures)));
      }
    }
  }
  async function attach(){
    disconnect();const n=opening,p=project(),repo=menu.value || null;
    if(!modules)modules=Promise.all([import('/mobile/vendor/terminal/xterm.mjs'),import('/mobile/vendor/terminal/addon-fit.mjs')]);
    const [{Terminal},{FitAddon}]=await modules;
    if(n!==opening || !dialog.open)return;
    if(!term){
      term=new Terminal({fontFamily:'ui-monospace, monospace',fontSize:14,cursorBlink:true,scrollback:750,allowProposedApi:false,
        theme:{background:'#141c19',foreground:'#e3eae5',cursor:'#a4d5b3'},linkHandler:{activate(){}}});
      fit=new FitAddon();term.loadAddon(fit);term.open(screen);
      term.onData(data=>{
        if(ctrlArmed){setCtrl(false);send(applyCtrlModifier(data));}
        else send(data);
      });
      new ResizeObserver(resize).observe(screen);
    }
    term.reset();term.clear();fit.fit();status.textContent='连接中…';end.disabled=true;
    const storage=sessionKey(p.id,repo),id=sessionStorage.getItem(storage) || crypto.randomUUID();
    sessionStorage.setItem(storage,id);
    const base='/api/mobile/projects/'+encodeURIComponent(p.id)+'/terminal';
    const result=await api(base+'/open',{session:id,repo,cols:term.cols,rows:term.rows});
    if(n!==opening || !dialog.open)return;
    const s={url:base+'/'+id,storage,path:result.path,sequence:result.sequence,queue:Promise.resolve(),exited:result.exited};
    active=s;el('terminal-path').textContent=result.path;status.textContent='已连接';end.disabled=false;
    end.textContent='结束会话';resize();void read(s);
  }
  async function open(repo){
    const p=project();if(!p)throw new Error('请先打开论文。');
    if(!dialog.open)dialog.showModal();
    disconnect();const n=opening;
    status.textContent='正在读取工作区…';el('terminal-path').textContent='';end.disabled=true;
    try{
      const shelf=await api('/api/mobile/projects/'+encodeURIComponent(p.id)+'/research');
      if(n!==opening || !dialog.open)return;
      const repos=shelf.items.filter(i=>i.kind==='repo' && i.path);
      menu.replaceChildren(new Option('论文 · '+p.name,''),...repos.map(r=>new Option('代码 · '+r.name,r.id)));
      const remembered=sessionStorage.getItem('paper-mobile:last-terminal:'+p.id);
      const chosen=repo ?? remembered ?? repos[0]?.id ?? '';
      menu.value=Array.from(menu.options).some(o=>o.value===chosen)?chosen:'';
      await attach();
    }catch(e){showError(e);}
  }
  menu.onchange=()=>{sessionStorage.setItem('paper-mobile:last-terminal:'+project().id,menu.value);void attach().catch(showError);};
  el('terminal-hide').onclick=()=>dialog.close();
  dialog.addEventListener('cancel',event=>{if(screen.contains(document.activeElement))event.preventDefault();});
  dialog.addEventListener('close',()=>{
    const changed=active?.path, selected=project();disconnect();
    if(changed && selected && (changed===selected.path || selected.path.startsWith(changed+'/')))void onReturn().catch(report);
  });
  for(const b of dialog.querySelectorAll('[data-key]')){
    b.onpointerdown=e=>e.preventDefault();b.onclick=()=>{setCtrl(false);send(keys[b.dataset.key]);term?.focus();};
  }
  if(ctrlBtn){
    ctrlBtn.onpointerdown=e=>e.preventDefault();
    ctrlBtn.onclick=()=>{setCtrl(!ctrlArmed);term?.focus();};
  }
  const pasteBtn=el('terminal-paste');
  if(pasteBtn){
    pasteBtn.onpointerdown=e=>e.preventDefault();
    pasteBtn.onclick=async()=>{
      try{
        const text=await navigator.clipboard.readText();
        if(!text){status.textContent='剪贴板为空。';return;}
        setCtrl(false);send(text);term?.focus();status.textContent='已粘贴。';
      }catch{status.textContent='浏览器未授权读取剪贴板，可在终端内长按粘贴。';}
    };
  }
  end.onclick=async()=>{
    const s=active;if(!s)return;
    try{
      if(s.exited){sessionStorage.removeItem(s.storage);await attach();return;}
      end.disabled=true;await s.queue;await api(s.url+'/close',{});sessionStorage.removeItem(s.storage);
      disconnect();status.textContent='会话已结束';end.textContent='新建会话';active={...s,exited:true};end.disabled=false;
    }catch(err){end.disabled=false;showError(err);}
  };
  el('terminal-open').onclick=()=>open().catch(report);
  return {open,reset(){disconnect();if(dialog.open)dialog.close();}};
}
