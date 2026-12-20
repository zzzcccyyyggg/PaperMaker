import { hostPicker, workspaceLocation } from './host-picker.mjs';
import { isPreviewableMediaPath, renderMarkdown, shortenFilePath } from './chat-markdown.mjs?v=4';

const el = id => document.getElementById(id);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const names={codex:'Codex',claude:'Claude Code',bridge:'Claude Workspace · Bridge',agy:'Antigravity CLI'};
const shortNames={codex:'Codex',claude:'Claude',bridge:'Bridge',agy:'AGY'};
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
export function chatPanel({api,upload,current,neighbors,locateFile,openFile,onLayoutChange,onFilesChanged,report,notice}){
  const dialog=el('discussion-dialog'), dialogHome=dialog.parentNode, dock=el('chat-dock'), resizer=el('chat-resizer'), splitBtn=el('split-chat-toggle'), navChatBtn=el('open-discussion');
  const picker=el('discussion-picker'), slashMenu=el('chat-slash-menu'), previewDialog=el('file-preview-dialog'), mediaDialog=el('media-preview-dialog'), question=el('question'), compose=el('discussion-compose'), chatScroll=el('chat-scroll');
  const desktopQuery=window.matchMedia('(min-width: 66rem)');
  let sshUrl=null,terminalTarget=null,activeWorkspace=null,activeFileRef=null,previewState=null,previewEpoch=0,previewDirReturn=null,mediaState=null,mediaEpoch=0,mediaVersion=0,autoScrollUntil=0,docked=false;
  let projectId='',chosen=null,choices=[],materials=[],attachments=[],epoch=0,running=null,live=false,liveTmux=null,liveModel=null,tmuxBusy=null,posting=false,uploading=false;
  let composeCollapsed=false,userToggledCompose=false,historyLimit=32,pendingStartedAt=0,pendingTimer=null,lastPendingPreview='';
  let writableMode=localStorage.getItem('paper-mobile:chat-writable')==='1';
  let liveSyncTimer=null, bgStatusTimer=null, tmuxPeekTimer=null, tmuxPeekOpen=false, lastHistoryKey='', lastTurnWasMutating=false;
  const backgroundRunning=new Set(), unreadTabs=new Set(), modelCatalogMap=new Map();
  let slashItems=[], slashIndex=0, modelLoading=false;
  const isOpen=()=>docked || dialog.open;
  const isBlockedLive=()=>Boolean(live && !liveTmux);
  const base=(id=projectId)=>'/api/mobile/projects/'+encodeURIComponent(id);
  const chosenCwd=()=>{try{return chosen?.route?JSON.parse(chosen.route).cwd || '':'';}catch{return '';}};
  function stopLiveSync(){clearInterval(liveSyncTimer);liveSyncTimer=null;}
  function stopBgStatusSync(){clearInterval(bgStatusTimer);bgStatusTimer=null;}
  function scheduleBgStatusSync(){
    stopBgStatusSync();
    if(!isOpen() || !projectId || !backgroundRunning.size)return;
    const snapProject=projectId;
    bgStatusTimer=setInterval(()=>{
      if(projectId!==snapProject || !isOpen() || !backgroundRunning.size || document.visibilityState==='hidden')return;
      void api(base(snapProject)+'/discussions').then(r=>{
        if(projectId!==snapProject || !isOpen())return;
        choices=r.discussions;
        let changed=false;
        for(const d of choices){
          if(d.running && d.id!==chosen?.id){
            if(!backgroundRunning.has(d.id)){backgroundRunning.add(d.id);changed=true;}
          }else if(!d.running && backgroundRunning.has(d.id)){
            backgroundRunning.delete(d.id);
            if(d.id!==chosen?.id)unreadTabs.add(d.id);
            changed=true;
          }
        }
        for(const id of [...backgroundRunning]){
          if(!choices.some(d=>d.id===id)){backgroundRunning.delete(id);changed=true;}
        }
        if(changed){renderTabs();onFilesChanged?.();}
        if(!backgroundRunning.size)stopBgStatusSync();
      }).catch(()=>{});
    },2500);
  }
  function historySignature(r){
    const last=r.messages?.at(-1);
    return JSON.stringify([r.live,r.liveTmux?.target||null,r.running||null,Boolean(r.tmuxBusy?.busy),r.tmuxBusy?.stage||'',r.messages?.length||0,last?.role||'',last?.text?.length||0,last?.text?.slice(-80)||'',Boolean(last?.canReconnect)]);
  }
  function stopTmuxPeek(hideBox=true){
    clearInterval(tmuxPeekTimer);tmuxPeekTimer=null;
    if(hideBox){
      tmuxPeekOpen=false;
      const box=el('chat-tmux-peek');if(box)box.hidden=true;
      const badge=el('chat-tmux-badge');if(badge)badge.setAttribute('aria-pressed','false');
    }
  }
  async function refreshTmuxPeek(forceBottom=false){
    if(!chosen || !liveTmux)return;
    const pre=el('chat-tmux-peek-pre'), title=el('chat-tmux-peek-title');
    if(!pre)return;
    const nearBottom=forceBottom || (pre.scrollHeight-pre.scrollTop-pre.clientHeight<40);
    const snapId=chosen.id, snapEpoch=epoch;
    const res=await api(url(chosen)+'/tmux-screen');
    if(snapEpoch!==epoch || chosen?.id!==snapId)return;
    if(!res.alive){
      if(title)title.textContent='终端已断开';
      pre.textContent='未检测到运行中的 tmux 终端。';
      return;
    }
    if(title)title.textContent='终端实时画面 · '+res.target+(res.busy?' · 运行中':'');
    pre.textContent=res.screen || '（终端画面为空）';
    if(nearBottom)pre.scrollTop=pre.scrollHeight;
  }
  async function openTmuxPeek(){
    if(!chosen || !liveTmux)return;
    const box=el('chat-tmux-peek'), badge=el('chat-tmux-badge'), pre=el('chat-tmux-peek-pre');
    if(!box)return;
    tmuxPeekOpen=true;
    box.hidden=false;
    if(badge)badge.setAttribute('aria-pressed','true');
    if(pre && !pre.textContent)pre.textContent='正在读取后台终端画面…';
    controls();
    await refreshTmuxPeek(true).catch(e=>{if(pre)pre.textContent='读取失败：'+(e.message || e);});
    clearInterval(tmuxPeekTimer);
    const snapId=chosen.id, snapEpoch=epoch;
    tmuxPeekTimer=setInterval(()=>{
      if(!tmuxPeekOpen || snapEpoch!==epoch || chosen?.id!==snapId || !isOpen() || document.visibilityState==='hidden')return;
      void refreshTmuxPeek(false).catch(()=>{});
    },2500);
  }
  function toggleTmuxPeek(){
    if(tmuxPeekOpen)stopTmuxPeek(true);
    else void openTmuxPeek();
  }
  async function reconnectTmux(){
    if(posting || uploading || running || !chosen || !liveTmux)return;
    const n=epoch, d=chosen;
    stopLiveSync();
    posting=true;controls();status('正在重新连接终端（'+liveTmux.target+'）…');
    try{
      const turn=await api(url(d)+'/reconnect',{});
      if(n!==epoch || chosen?.id!==d.id)return;
      running=turn.id;tmuxBusy=null;lastTurnWasMutating=true;
      const entry=choices.find(c=>c.id===d.id);if(entry)entry.running=true;
      controls();
      updatePending(turn.progress || {startedAt:turn.created || Date.now(),stage:'已重新连接终端（'+liveTmux.target+'），继续等待回复…',preview:''});
      chatScroll.scrollTop=chatScroll.scrollHeight;updateBottomButton();
      status('已重新连接终端（'+liveTmux.target+'），回复完成后会自动同步回这里。');
      void watch(d.id,turn.id,n).catch(e=>{if(n===epoch)status(e.message);});
    }finally{if(n===epoch){posting=false;controls();}}
  }
  function scheduleLiveSync(){
    stopLiveSync();
    if(!isOpen() || !chosen || !liveTmux || running || posting)return;
    const snapEpoch=epoch, snapId=chosen.id;
    liveSyncTimer=setInterval(()=>{
      if(snapEpoch!==epoch || chosen?.id!==snapId || !isOpen() || running || posting || document.visibilityState==='hidden')return;
      void api(url(chosen)+'/messages?limit='+historyLimit).then(r=>{
        if(snapEpoch!==epoch || chosen?.id!==snapId || running || posting)return;
        const sig=historySignature(r);
        if(sig===lastHistoryKey)return;
        mediaVersion++;
        applyHistoryResponse(r,snapEpoch,true,'preserve');
        onFilesChanged?.();
      }).catch(()=>{});
    },4000);
  }
  function syncDockUI(){
    el('chat-close').textContent=docked?'收起对话':'返回阅读';
    if(splitBtn)splitBtn.setAttribute('aria-pressed',String(docked));
    if(navChatBtn)navChatBtn.setAttribute('aria-pressed',String(docked));
  }
  function onPanelClosed(){
    epoch++;posting=false;running=null;liveTmux=null;tmuxBusy=null;stopLiveSync();stopBgStatusSync();stopTmuxPeek(true);clearPendingCard();hideFileRef();persist();
  }
  function mountDocked(){
    if(docked)return;
    if(dialog.open)dialog.close();
    dock.append(dialog);
    dock.hidden=false;resizer.hidden=false;
    docked=true;
    document.body.classList.add('chat-docked');
    syncDockUI();
    onLayoutChange?.();
  }
  function unmountDocked(teardown=true){
    if(!docked)return;
    docked=false;
    document.body.classList.remove('chat-docked');
    dock.hidden=true;resizer.hidden=true;
    dialogHome.append(dialog);
    syncDockUI();
    if(teardown)onPanelClosed();
    onLayoutChange?.();
  }
  function closePanel(remember=true){
    if(docked){
      if(remember)localStorage.setItem('paper-mobile:desktop-chat','0');
      unmountDocked(true);
    }else if(dialog.open){
      dialog.close();
    }
  }
  // Restore saved desktop chat dock width & wire draggable resizer
  const maxDockWidth=()=>{
    const outlineW=document.body.classList.contains('outline-collapsed')?0:(document.querySelector('.outline-panel')?.getBoundingClientRect().width || 0);
    return Math.max(360,Math.round(window.innerWidth-outlineW-220));
  };
  const applyDockWidth=px=>{
    const clamped=Math.max(300,Math.min(maxDockWidth(),Math.round(px)));
    document.documentElement.style.setProperty('--chat-dock-width',clamped+'px');
    return clamped;
  };
  const savedDockWidth=Number(localStorage.getItem('paper-mobile:chat-width'));
  if(Number.isFinite(savedDockWidth) && savedDockWidth>=300){
    applyDockWidth(savedDockWidth);
  }
  window.addEventListener('resize',()=>{
    const cur=Number(localStorage.getItem('paper-mobile:chat-width'));
    if(docked && Number.isFinite(cur) && cur>=300)applyDockWidth(cur);
  });
  if(resizer){
    let dragging=false;
    resizer.addEventListener('pointerdown',e=>{
      if(!docked)return;
      dragging=true;
      resizer.setPointerCapture(e.pointerId);
      resizer.classList.add('is-dragging');
      document.body.classList.add('is-resizing-chat');
    });
    resizer.addEventListener('pointermove',e=>{
      if(!dragging)return;
      applyDockWidth(window.innerWidth-e.clientX);
    });
    const finishDrag=e=>{
      if(!dragging)return;
      dragging=false;
      resizer.classList.remove('is-dragging');
      document.body.classList.remove('is-resizing-chat');
      const w=applyDockWidth(window.innerWidth-e.clientX);
      localStorage.setItem('paper-mobile:chat-width',String(w));
      onLayoutChange?.();
    };
    resizer.addEventListener('pointerup',finishDrag);
    resizer.addEventListener('pointercancel',finishDrag);
    resizer.addEventListener('dblclick',()=>{
      document.documentElement.style.removeProperty('--chat-dock-width');
      localStorage.removeItem('paper-mobile:chat-width');
      onLayoutChange?.();
    });
  }
  const formatElapsed=ms=>{
    const sec=Math.max(0,Math.floor(ms/1000));
    const m=Math.floor(sec/60), s=sec%60;
    return String(m).padStart(2,'0')+':'+String(s).padStart(2,'0');
  };
  function stopPendingTimer(){clearInterval(pendingTimer);pendingTimer=null;pendingStartedAt=0;lastPendingPreview='';}
  function clearPendingCard(){stopPendingTimer();el('pending-turn')?.remove();}
  function updatePending(progress){
    if(!running){clearPendingCard();return;}
    const started=progress?.startedAt || pendingStartedAt || Date.now();
    if(!pendingStartedAt)pendingStartedAt=started;
    let card=el('pending-turn');
    if(!card){
      card=document.createElement('section');card.id='pending-turn';card.dataset.role='assistant';card.className='pending-turn';
      const head=document.createElement('div');head.className='msg-head';
      const left=document.createElement('span');left.className='msg-role pending-label';
      const dot=document.createElement('span');dot.className='pending-dot';dot.setAttribute('aria-hidden','true');
      const name=document.createElement('span');name.textContent=names[chosen?.agent] || '助手';
      const stage=document.createElement('span');stage.id='pending-stage';stage.className='pending-stage';
      left.append(dot,name,stage);
      const timer=document.createElement('span');timer.id='pending-timer';timer.className='pending-timer';
      head.append(left,timer);
      const body=document.createElement('div');body.id='pending-preview';body.className='md-body';body.dir='auto';
      card.append(head,body);
      el('messages').append(card);
      if(isNearBottom())chatScroll.scrollTop=chatScroll.scrollHeight;
    }
    const stageEl=el('pending-stage'), timerEl=el('pending-timer'), bodyEl=el('pending-preview');
    if(stageEl)stageEl.textContent=' · '+(progress?.stage || '正在思考…');
    if(timerEl)timerEl.textContent=formatElapsed(Date.now()-pendingStartedAt);
    const nextPreview=progress?.preview || '';
    if(bodyEl && nextPreview!==lastPendingPreview){
      const stick=isNearBottom();
      lastPendingPreview=nextPreview;
      bodyEl.replaceChildren();
      if(nextPreview)renderMarkdown(bodyEl,nextPreview,{workspaceCwd:chosenCwd(),onFileClick:showFileRef,onCopy:copyFeedback});
      if(stick)chatScroll.scrollTop=chatScroll.scrollHeight;
    }
    if(!pendingTimer){
      pendingTimer=setInterval(()=>{
        const t=el('pending-timer');
        if(!running || !isOpen() || !t){stopPendingTimer();return;}
        t.textContent=formatElapsed(Date.now()-pendingStartedAt);
      },1000);
    }
  }
  function setComposeCollapsed(collapsed,manual=false){
    composeCollapsed=collapsed;
    if(manual)userToggledCompose=true;
    compose.classList.toggle('is-collapsed',collapsed);
    const btn=el('compose-toggle');
    btn.textContent=collapsed?(isBlockedLive()?'草拟/摘录':'展开输入'):'收起输入';
    btn.setAttribute('aria-expanded',String(!collapsed));
    el('ask-send').hidden=collapsed && isBlockedLive();
    updateBottomButton();
  }
  function isNearBottom(){return chatScroll.scrollHeight-chatScroll.scrollTop-chatScroll.clientHeight<96;}
  function updateBottomButton(){
    const show=!isNearBottom() && chatScroll.scrollHeight>chatScroll.clientHeight+140;
    el('chat-bottom').hidden=!show;
  }
  async function copyFeedback(text,btn){
    if(!text)return;
    try{
      await navigator.clipboard.writeText(text);
      if(btn){
        const prior=btn.textContent;
        btn.textContent='已复制';
        clearTimeout(btn._copyTimer);
        btn._copyTimer=setTimeout(()=>{if(btn.isConnected)btn.textContent=prior;},1400);
      }else status('已复制。');
    }catch(e){status(e.message || '复制失败。');}
  }
  function hideFileRef(){
    activeFileRef=null;
    el('file-ref-bar').hidden=true;
    el('file-ref-open').hidden=true;
    el('file-ref-media').hidden=true;
    el('file-ref-preview').hidden=true;
    el('file-ref-pdf').hidden=true;
    el('file-ref-pdf').removeAttribute('href');
    el('file-ref-path').textContent='';
  }
  function mediaImageUrl(filePath,{page=1,scale=1200}={}){
    const qs=new URLSearchParams({path:filePath});
    if(/\.pdf$/i.test(filePath || '')){qs.set('page',String(page));qs.set('scale',String(scale));}
    if(mediaVersion)qs.set('v',String(mediaVersion));
    return url()+'/file-image?'+qs;
  }
  function mediaPdfUrl(filePath){
    return url()+'/file-pdf?'+new URLSearchParams({path:filePath});
  }
  function mediaBadge(filePath){
    const m=/\.([a-z0-9]+)$/i.exec(filePath || '');
    return (m?m[1]:'IMG').toUpperCase();
  }
  function formatBytes(n){
    if(typeof n!=='number' || n<0)return '';
    if(n<1024)return n+' B';
    if(n<1024*1024)return (n/1024).toFixed(n<10*1024?1:0)+' KB';
    return (n/(1024*1024)).toFixed(1)+' MB';
  }
  function fileExtBadge(name,kind){
    if(kind==='directory')return 'DIR';
    const m=/\.([a-z0-9]{1,5})$/i.exec(name || '');
    return m?m[1].toUpperCase():'FILE';
  }
  function isMarkdownFile(filePath){
    return /\.(?:md|markdown)$/i.test(filePath || '');
  }
  function showFileRef(info){
    const isDir=/\/$/.test(info.path || '');
    const paperFile=isDir?null:(locateFile?.(info.path) || null);
    const isPdf=!isDir && /\.pdf$/i.test(info.path || '');
    const isSvg=!isDir && /\.svg$/i.test(info.path || '');
    const isMedia=!isDir && isPreviewableMediaPath(info.path);
    activeFileRef={...info,paperFile,isPdf,isMedia,isDir};
    const suffix=info.line?':'+info.line+(info.endLine?'–'+info.endLine:''):'';
    el('file-ref-path').textContent=shortenFilePath(info.path,chosenCwd())+(isDir?'/':'')+suffix;
    el('file-ref-open').hidden=!paperFile;
    el('file-ref-media').hidden=!chosen || !isMedia;
    const previewBtn=el('file-ref-preview');
    previewBtn.hidden=!chosen || (isMedia && !isSvg);
    previewBtn.textContent=isDir?'浏览目录':isMarkdownFile(info.path)?'预览文档':'查看代码';
    const pdfLink=el('file-ref-pdf');
    pdfLink.hidden=!chosen || !isPdf;
    if(chosen && isPdf)pdfLink.href=mediaPdfUrl(info.path);
    el('file-ref-bar').hidden=false;
  }
  const ZOOM_STEPS=[75,100,125,150,200,250,300];
  function applyMediaZoom(){
    const stage=el('media-preview-stage'), img=el('media-preview-img'), fitBtn=el('media-zoom-fit');
    if(!mediaState || !stage || !img)return;
    const z=mediaState.zoom;
    if(z==='fit'){
      stage.classList.add('is-fit');
      img.style.width='';
      fitBtn.textContent='适应';
    }else{
      stage.classList.remove('is-fit');
      const base=Math.max(stage.clientWidth-24,320);
      img.style.width=Math.round(base*(z/100))+'px';
      fitBtn.textContent=z+'%';
    }
  }
  function syncMediaPageControls(){
    const box=el('media-page-controls');
    if(!mediaState || mediaState.pages<=1){box.hidden=true;return;}
    box.hidden=false;
    el('media-page-label').textContent=mediaState.page+' / '+mediaState.pages;
    el('media-page-prev').disabled=mediaState.page<=1;
    el('media-page-next').disabled=mediaState.page>=mediaState.pages;
  }
  function loadMediaLightboxImage(){
    if(!chosen || !mediaState)return;
    const seq=mediaState.seq, img=el('media-preview-img');
    el('media-preview-status').textContent=mediaState.isPdf?'正在渲染高清页…':'正在加载图片…';
    img.classList.add('is-loading');
    img.onload=()=>{
      if(!mediaState || mediaState.seq!==seq)return;
      img.classList.remove('is-loading');
      el('media-preview-status').textContent='';
      applyMediaZoom();
    };
    img.onerror=()=>{
      if(!mediaState || mediaState.seq!==seq)return;
      img.classList.remove('is-loading');
      el('media-preview-status').textContent=mediaState.isPdf?'无法渲染该 PDF 页面，可点击右上角「打开原 PDF」。':'无法加载该图片文件。';
    };
    img.alt=mediaState.basename || '图片预览';
    img.src=mediaImageUrl(mediaState.path,{page:mediaState.page,scale:2000});
  }
  async function openMediaLightbox(info){
    if(!chosen || !info?.path)return;
    const seq=++mediaEpoch;
    const isPdf=/\.pdf$/i.test(info.path);
    mediaState={seq,path:info.path,basename:info.basename || info.path.split('/').pop() || '图片预览',isPdf,page:1,pages:1,zoom:'fit'};
    el('media-preview-title').textContent=mediaState.basename;
    el('media-preview-meta').textContent=shortenFilePath(info.path,chosenCwd());
    const pdfLink=el('media-preview-pdf');
    pdfLink.hidden=!isPdf;
    if(isPdf)pdfLink.href=mediaPdfUrl(info.path);
    else pdfLink.removeAttribute('href');
    syncMediaPageControls();
    if(!mediaDialog.open)mediaDialog.showModal();
    applyMediaZoom();
    loadMediaLightboxImage();
    try{
      const meta=await api(url()+'/file-media-info?'+new URLSearchParams({path:info.path}));
      if(!mediaState || mediaState.seq!==seq || !mediaDialog.open)return;
      mediaState.pages=meta.pages || 1;
      if(meta.relativePath)el('media-preview-meta').textContent=meta.relativePath+(mediaState.pages>1?' · 共 '+mediaState.pages+' 页':'');
      syncMediaPageControls();
    }catch{ /* image load handler already reports failure if unreachable */ }
  }
  function appendMediaCards(wrap,items,{eager=false}={}){
    if(!chosen || !items.length)return;
    const list=document.createElement('div');
    list.className='chat-media-list';
    for(const item of items.slice(0,6)){
      const isPdf=/\.pdf$/i.test(item.path);
      const card=document.createElement('figure');
      card.className='chat-media-card';
      const head=document.createElement('figcaption');
      head.className='chat-media-head';
      const titleWrap=document.createElement('span');
      titleWrap.className='chat-media-title';
      const badge=document.createElement('span');
      badge.className='chat-media-badge';
      badge.textContent=mediaBadge(item.path);
      const name=document.createElement('span');
      name.className='chat-media-name';
      name.textContent=item.basename;
      name.title=shortenFilePath(item.path,chosenCwd());
      titleWrap.append(badge,name);
      const actions=document.createElement('span');
      actions.className='chat-media-actions';
      const zoomBtn=document.createElement('button');
      zoomBtn.type='button';zoomBtn.className='chat-media-btn';zoomBtn.textContent='放大';
      zoomBtn.onclick=()=>void openMediaLightbox(item);
      actions.append(zoomBtn);
      if(isPdf){
        const rawLink=document.createElement('a');
        rawLink.className='chat-media-btn';rawLink.textContent='原 PDF';
        rawLink.href=mediaPdfUrl(item.path);rawLink.target='_blank';rawLink.rel='noopener noreferrer';
        actions.append(rawLink);
      }
      const toggleBtn=document.createElement('button');
      toggleBtn.type='button';toggleBtn.className='chat-media-btn';toggleBtn.textContent='收起';
      toggleBtn.onclick=()=>{
        const collapsed=card.classList.toggle('is-collapsed');
        toggleBtn.textContent=collapsed?'展开':'收起';
        updateBottomButton();
      };
      actions.append(toggleBtn);
      head.append(titleWrap,actions);

      const stage=document.createElement('button');
      stage.type='button';stage.className='chat-media-stage';
      stage.setAttribute('aria-label','放大查看 '+item.basename);
      stage.onclick=()=>void openMediaLightbox(item);
      const hint=document.createElement('span');
      hint.className='chat-media-loading';
      hint.textContent=isPdf?'正在渲染 PDF 预览…':'正在加载图片…';
      const img=document.createElement('img');
      img.className='chat-media-img';
      img.loading=eager?'eager':'lazy';
      img.decoding='async';
      img.alt=item.label || item.basename;
      img.onload=()=>{
        const stick=isNearBottom() || Date.now()<autoScrollUntil;
        card.classList.add('is-loaded');
        hint.remove();
        if(stick)chatScroll.scrollTop=chatScroll.scrollHeight;
        updateBottomButton();
      };
      img.onerror=()=>{
        card.remove();
        if(!list.childElementCount)list.remove();
        updateBottomButton();
      };
      img.src=mediaImageUrl(item.path,{page:1,scale:1200});
      stage.append(hint,img);
      card.append(head,stage);
      list.append(card);
    }
    if(list.childElementCount)wrap.append(list);
  }
  let previewMdRendered=localStorage.getItem('paper-mobile:preview-md')!=='0';
  function openPreviewTarget(info,{fromDir=null}={}){
    if(!info?.path)return;
    const isDir=/\/$/.test(info.path);
    if(!isDir && isPreviewableMediaPath(info.path)){void openMediaLightbox(info);return;}
    previewDirReturn=fromDir;
    activeFileRef={...info,paperFile:isDir?null:(locateFile?.(info.path) || null),isPdf:false,isMedia:false,isDir};
    void loadFilePreview();
  }
  function onPreviewLinkClick(info){
    openPreviewTarget(info,{fromDir:previewDirReturn});
  }
  function renderDirectoryView(data){
    const dirEl=el('file-preview-dir'), mdEl=el('file-preview-md'), codeEl=el('file-preview-code');
    el('file-preview-back').hidden=true;
    el('file-preview-md-toggle').hidden=true;
    el('file-preview-wrap').hidden=true;
    el('file-preview-copy').hidden=true;
    el('file-preview-prev').hidden=true;
    el('file-preview-next').hidden=true;
    mdEl.hidden=true;codeEl.hidden=true;dirEl.hidden=false;
    el('file-preview-title').textContent=(data.basename || '目录')+'/';
    const relLabel=data.relativePath==='.'?(data.basename || ''):data.relativePath;
    el('file-preview-meta').textContent=relLabel+'/ · 共 '+data.entries.length+' 项'+(data.truncated?'（已显示前 400 项）':'');
    dirEl.replaceChildren();

    const list=document.createElement('div');
    list.className='preview-dir-list';
    const paintRows=(query='')=>{
      list.replaceChildren();
      const q=query.trim().toLowerCase();
      if(data.parentPath && !q){
        const up=document.createElement('button');
        up.type='button';up.className='preview-dir-row is-dir';
        const b=document.createElement('span');b.className='preview-dir-badge';b.textContent='↑';
        const n=document.createElement('span');n.className='preview-dir-name';n.textContent='返回上一级';
        up.append(b,n);
        up.onclick=()=>openPreviewTarget({path:data.parentPath+'/',basename:data.parentPath.split('/').pop() || '目录'});
        list.append(up);
      }
      const filtered=q?data.entries.filter(e=>e.name.toLowerCase().includes(q)):data.entries;
      if(!filtered.length){
        const empty=document.createElement('p');
        empty.className='preview-dir-empty';
        empty.textContent=q?'没有匹配的文件或目录。':'空目录';
        list.append(empty);
        return;
      }
      for(const item of filtered){
        const row=document.createElement('button');
        row.type='button';
        row.className=item.kind==='directory'?'preview-dir-row is-dir':'preview-dir-row';
        const badge=document.createElement('span');
        badge.className='preview-dir-badge';
        badge.textContent=fileExtBadge(item.name,item.kind);
        const name=document.createElement('span');
        name.className='preview-dir-name';
        name.textContent=item.kind==='directory'?item.name+'/':item.name;
        const meta=document.createElement('span');
        meta.className='preview-dir-meta';
        meta.textContent=item.kind==='directory'?'›':formatBytes(item.size);
        row.append(badge,name,meta);
        row.onclick=()=>{
          if(item.kind==='directory'){
            openPreviewTarget({path:item.path+'/',basename:item.name});
          }else{
            openPreviewTarget({path:item.path,basename:item.name},{fromDir:{path:data.path+'/',basename:data.basename}});
          }
        };
        list.append(row);
      }
    };

    if(data.entries.length>10){
      const filter=document.createElement('input');
      filter.type='search';filter.className='preview-dir-filter';
      filter.placeholder='筛选当前目录…';filter.setAttribute('aria-label','筛选当前目录');
      filter.oninput=()=>paintRows(filter.value);
      dirEl.append(filter);
    }
    paintRows();
    dirEl.append(list);
    dirEl.scrollTop=0;
  }
  function renderPreviewView(data,opts={}){
    if(data.kind==='directory'){renderDirectoryView(data);return;}
    const isMd=isMarkdownFile(data.basename || data.relativePath);
    const showMd=isMd && previewMdRendered;
    const mdBtn=el('file-preview-md-toggle'), wrapBtn=el('file-preview-wrap');
    const dirEl=el('file-preview-dir'), mdEl=el('file-preview-md'), codeEl=el('file-preview-code');
    dirEl.hidden=true;
    el('file-preview-back').hidden=!previewDirReturn;
    el('file-preview-copy').hidden=false;
    if(mdBtn){mdBtn.hidden=!isMd;mdBtn.textContent=showMd?'源码':'Markdown';}
    if(wrapBtn)wrapBtn.hidden=showMd;
    mdEl.hidden=!showMd;
    codeEl.hidden=showMd;
    if(showMd){
      mdEl.replaceChildren();
      renderMarkdown(mdEl,data.lines.map(r=>r.text).join('\n'),{workspaceCwd:chosenCwd(),onFileClick:onPreviewLinkClick,onCopy:copyFeedback});
      mdEl.scrollTop=0;
      return;
    }
    const frag=document.createDocumentFragment();
    let firstHl=null;
    for(const row of data.lines){
      const div=document.createElement('div');
      const highlighted=data.highlightStart && row.number>=data.highlightStart && row.number<=(data.highlightEnd || data.highlightStart);
      div.className=highlighted?'preview-line is-hl':'preview-line';
      const ln=document.createElement('span');ln.className='preview-ln';ln.textContent=String(row.number);
      const txt=document.createElement('span');txt.className='preview-txt';txt.textContent=row.text;
      div.append(ln,txt);frag.append(div);
      if(highlighted && !firstHl)firstHl=div;
    }
    codeEl.replaceChildren(frag);
    if(firstHl && opts.start===undefined)firstHl.scrollIntoView({block:'center'});
    else codeEl.scrollTop=0;
  }
  async function loadFilePreview(opts={}){
    if(!chosen || !activeFileRef)return;
    const seq=++previewEpoch, ref=activeFileRef, isMd=isMarkdownFile(ref.path || ref.basename);
    const step=isMd?800:120;
    if(!previewDialog.open)previewDialog.showModal();
    el('file-preview-title').textContent=(ref.basename || '文件预览')+(ref.isDir?'/':'');
    el('file-preview-meta').textContent=shortenFilePath(ref.path,chosenCwd())+(ref.isDir?'/':'');
    el('file-preview-status').textContent=ref.isDir?'正在读取目录…':'正在读取文件…';
    el('file-preview-prev').hidden=el('file-preview-next').hidden=true;
    el('file-preview-dir').replaceChildren();
    el('file-preview-md').replaceChildren();
    el('file-preview-code').replaceChildren();
    try{
      const qs=new URLSearchParams({path:ref.path,maxLines:String(step)});
      if(opts.start!==undefined)qs.set('start',String(opts.start));
      else if(ref.line){qs.set('line',String(ref.line));if(ref.endLine)qs.set('endLine',String(ref.endLine));}
      const data=await api(url()+'/file-preview?'+qs);
      if(seq!==previewEpoch || !previewDialog.open)return;
      previewState={...data,step};
      el('file-preview-status').textContent='';
      if(data.kind==='directory'){
        previewDirReturn=null;
        renderPreviewView(data,opts);
        return;
      }
      const whole=!data.hasBefore && !data.hasAfter;
      const range=!data.lines.length?'空文件':(whole?'共 '+data.endLine+' 行':'L'+data.startLine+'–'+data.endLine);
      const hl=data.highlightStart?' · 高亮 L'+data.highlightStart+(data.highlightEnd && data.highlightEnd!==data.highlightStart?'–'+data.highlightEnd:''):'';
      el('file-preview-meta').textContent=data.relativePath+' · '+range+hl;
      const prevBtn=el('file-preview-prev'), nextBtn=el('file-preview-next');
      prevBtn.textContent='↑ 加载上 '+step+' 行';nextBtn.textContent='↓ 加载下 '+step+' 行';
      prevBtn.hidden=!data.hasBefore;nextBtn.hidden=!data.hasAfter;
      renderPreviewView(data,opts);
    }catch(e){
      if(seq===previewEpoch)el('file-preview-status').textContent=e.message;
    }
  }
  const host=hostPicker(body=>api(base()+'/discussions/discover',body));
  const url=(d=chosen)=>base()+'/discussions/'+encodeURIComponent(d.id);
  const status=t=>{el('chat-status').textContent=t || '';};
  const pickerStatus=t=>{el('picker-status').textContent=t || '';};
  const action=(fn,onError=status)=>(...args)=>{void Promise.resolve().then(()=>fn(...args)).catch(e=>onError(e.message));};
  const draftKey=(discId=chosen?.id)=>discId?('paper-mobile:composer:'+projectId+':'+discId):('paper-mobile:composer:'+projectId);
  function hasSavedDraft(discId){
    if(!projectId || !discId || discId===chosen?.id)return false;
    try{
      const d=JSON.parse(localStorage.getItem(draftKey(discId)) || '{}');
      return Boolean((d.question && d.question.trim()) || d.materials?.length || d.attachments?.length);
    }catch{return false;}
  }
  function loadComposerDraft(discId){
    if(!projectId)return;
    let d=null;
    if(discId){
      try{const raw=localStorage.getItem(draftKey(discId));if(raw)d=JSON.parse(raw);}catch{d=null;}
    }
    if(!d){
      try{
        const legacy=localStorage.getItem('paper-mobile:composer:'+projectId);
        if(legacy && !discId)d=JSON.parse(legacy);
      }catch{d=null;}
    }
    if(!d)d={};
    question.value=d.question ?? (!discId?(localStorage.getItem('paper-mobile:question:'+projectId) ?? ''):'');
    materials=Array.isArray(d.materials)?d.materials:[];
    attachments=Array.isArray(d.attachments)?d.attachments:[];
    renderMaterials();renderAttachments();
  }
  function shortcuts(){el('question-shortcuts').hidden=!materials.length || Boolean(question.value.trim());}
  function persist(){shortcuts();if(projectId)localStorage.setItem(draftKey(),JSON.stringify({question:question.value,materials,attachments}));}
  function renderTabs(){
    const host=el('chat-tabs');
    if(!host)return;
    host.replaceChildren();
    if(!choices.length){host.hidden=true;return;}
    host.hidden=false;
    let activeBtn=null;
    for(const d of choices){
      const isSelected=d.id===chosen?.id;
      const isRunning=isSelected?Boolean(running):Boolean(d.running || backgroundRunning.has(d.id));
      const isUnread=!isSelected && unreadTabs.has(d.id);
      const hasDraft=!isSelected && hasSavedDraft(d.id);
      const btn=document.createElement('button');
      btn.type='button';btn.className='chat-tab';btn.setAttribute('role','tab');
      btn.setAttribute('aria-selected',String(isSelected));
      btn.title=(d.pinned?'★ ':'')+d.title+' ('+(names[d.agent]||d.agent)+')'+(isRunning?' · 正在生成回答':isUnread?' · 有新回复':'');
      if(isRunning){
        const dot=document.createElement('span');dot.className='chat-tab-dot is-running';dot.setAttribute('aria-hidden','true');btn.append(dot);
      }else if(isUnread){
        const dot=document.createElement('span');dot.className='chat-tab-dot is-unread';dot.setAttribute('aria-hidden','true');btn.append(dot);
      }
      const tag=document.createElement('span');tag.className='chat-tab-agent';tag.textContent=shortNames[d.agent] || d.agent;
      const title=document.createElement('span');title.className='chat-tab-title';title.textContent=(d.pinned?'★ ':'')+d.title;
      btn.append(tag,title);
      if(hasDraft){
        const mark=document.createElement('span');mark.className='chat-tab-draft';mark.textContent='✎';mark.setAttribute('aria-label','有草稿');btn.append(mark);
      }
      btn.onclick=()=>{if(!isSelected)void action(()=>use(d))();};
      host.append(btn);
      if(isSelected)activeBtn=btn;
    }
    const addBtn=document.createElement('button');
    addBtn.type='button';addBtn.className='chat-tab chat-tab-add';addBtn.textContent='＋';
    addBtn.title='连接或新建更多对话';addBtn.setAttribute('aria-label','连接或新建更多对话');
    addBtn.onclick=action(pick);
    host.append(addBtn);
    if(activeBtn)activeBtn.scrollIntoView({inline:'nearest',block:'nearest'});
  }
  function loadProject(){
    const id=current().projectId;
    if(projectId===id)return;
    projectId=id;chosen=null;choices=[];activeWorkspace=null;liveModel=null;tmuxBusy=null;backgroundRunning.clear();unreadTabs.clear();stopBgStatusSync();stopTmuxPeek(true);hideSlashMenu();host.reset();
    loadComposerDraft(null);
    renderTabs();
  }
  function openAttachmentPreview(att){
    if(!att?.path || !chosen)return;
    if(att.kind==='image' || att.kind==='pdf' || isPreviewableMediaPath(att.path)){
      void openMediaLightbox({path:att.path,basename:att.name || att.path.split('/').pop()});
      return;
    }
    openPreviewTarget({path:att.path,basename:att.name || att.path.split('/').pop()});
  }
  function renderAttachments(){
    const host=el('chat-attachments');
    if(!host)return;
    host.replaceChildren();
    host.hidden=!attachments.length;
    for(const [i,att] of attachments.entries()){
      const chip=document.createElement('div');
      chip.className='chat-att-chip';
      const openBtn=document.createElement('button');
      openBtn.type='button';openBtn.className='chat-att-open';
      openBtn.title='预览 '+att.name;
      openBtn.onclick=()=>openAttachmentPreview(att);
      if(chosen && (att.kind==='image' || att.kind==='pdf')){
        const thumb=document.createElement('img');
        thumb.className='chat-att-thumb';
        thumb.alt=att.name;
        thumb.src=mediaImageUrl(att.path,{page:1,scale:400});
        thumb.onerror=()=>thumb.remove();
        openBtn.append(thumb);
      }else{
        const badge=document.createElement('span');
        badge.className='chat-att-badge';
        badge.textContent=fileExtBadge(att.name,'file');
        openBtn.append(badge);
      }
      const info=document.createElement('span');
      info.className='chat-att-info';
      const name=document.createElement('span');
      name.className='chat-att-name';name.textContent=att.name;
      const size=document.createElement('span');
      size.className='chat-att-size';size.textContent=typeof att.size==='number'?formatBytes(att.size):(att.sizeLabel || '');
      info.append(name,size);
      openBtn.append(info);
      const rm=document.createElement('button');
      rm.type='button';rm.className='chat-att-rm';rm.setAttribute('aria-label','移除 '+att.name);rm.textContent='×';
      rm.onclick=()=>{attachments.splice(i,1);persist();renderAttachments();};
      chip.append(openBtn,rm);
      host.append(chip);
    }
  }
  async function uploadFiles(fileList){
    const files=Array.from(fileList || []).filter(Boolean);
    if(!files.length)return;
    if(!upload)throw new Error('当前环境不支持上传文件。');
    if(!chosen){await pick();status('请先选择或新建一条对话，再上传文件。');return;}
    if(attachments.length+files.length>8)throw new Error('一次最多附带 8 个文件，请先移除部分附件。');
    for(const f of files){
      if(!f.size)throw new Error('不能上传空文件：'+(f.name || '未命名'));
      if(f.size>25*1024*1024)throw new Error('文件过大（超过 25 MB）：'+f.name);
    }
    const n=epoch, disc=chosen;
    uploading=true;controls();
    if(composeCollapsed)setComposeCollapsed(false,true);
    const added=[];
    try{
      for(const f of files){
        status('正在上传 '+(f.name || '文件')+'…');
        const saved=await upload(url(disc)+'/uploads',f);
        if(n!==epoch)return;
        attachments.push(saved);
        added.push(saved);
        persist();renderAttachments();
      }
      const namesList=added.map(a=>a.name).join('、');
      const hasImg=added.some(a=>a.kind==='image');
      if(hasImg && !liveTmux && (!writableMode || bridgeInactive())){
        status('已上传 '+namesList+'。提示：切到「可改文件」或联动 tmux 后 AI 才能直接查看图片内容。');
      }else{
        status('已上传 '+namesList+'，可直接发送。');
      }
      question.focus();
    }finally{
      if(n===epoch){uploading=false;controls();}
    }
  }
  function updateMaterialSummary(){
    el('materials-summary').textContent='本次摘录（'+materials.length+'）'+(materials.length?' · '+materials[0].text.replace(/\s+/g,' ').slice(0,35):'');
  }
  function renderMaterials(){
    shortcuts();
    const countText=materials.length?' · '+materials.length:'';
    el('context-count').textContent=countText;
    const navBadge=el('nav-toggle-badge');
    if(navBadge)navBadge.textContent=countText;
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
  const bridgeInactive=()=>chosen?.agent==='bridge' && activeWorkspace===false;
  const canWritable=()=>Boolean(chosen && !live && !bridgeInactive());
  function currentModelLabel(){
    if(!chosen)return '默认';
    const baseModel=chosen.model || liveModel?.label || '默认';
    const eff=chosen.effort || (!chosen.model && liveModel?.effort) || null;
    const hasEff=eff && baseModel.toLowerCase().includes(eff.toLowerCase());
    return eff && !hasEff?baseModel+' · '+eff:baseModel;
  }
  function hideSlashMenu(){
    slashItems=[];slashIndex=0;
    if(slashMenu){slashMenu.hidden=true;slashMenu.replaceChildren();}
  }
  function controls(){
    const blocked=isBlockedLive();
    el('ask-send').disabled=posting || uploading || !!running || blocked;
    const upBtn=el('chat-upload-btn');
    if(upBtn){
      upBtn.disabled=posting || uploading || !!running || !chosen;
      upBtn.textContent=uploading?'上传中…':'＋文件';
    }
    el('ask-stop').hidden=!running;el('pick-discussion').disabled=posting || uploading;
    el('discussion-title').textContent=chosen?.title || '选择讨论对象';
    el('pick-discussion').textContent=chosen?'切换对话':'连接主机对话';
    el('ask-send').textContent=!chosen?'选择对话':liveTmux?'发到终端':'发送';
    el('discussion-origin').textContent=chosen?(chosen.pinned?'已固定 · ':'')+names[chosen.agent]+(chosen.thread?' · '+chosen.thread.slice(0,8):''):'接回主机会话，或新建对话';
    const mBtn=el('chat-model'), wBtn=el('chat-writable'), tBadge=el('chat-tmux-badge');
    if(mBtn){
      mBtn.hidden=!chosen;
      mBtn.disabled=posting || uploading || !!running;
      if(chosen){
        const label=currentModelLabel();
        mBtn.textContent='模型 · '+label;
        mBtn.classList.toggle('is-custom',Boolean(chosen.model || chosen.effort));
        mBtn.title='当前模型：'+label+'（点此在对话中展开 /model，也可直接输入 /model、/usage 等 CLI 命令）';
      }
    }
    if(wBtn){
      wBtn.hidden=!chosen || live;
      const inactiveBridge=bridgeInactive();
      wBtn.disabled=inactiveBridge;
      wBtn.setAttribute('aria-pressed',String(!inactiveBridge && writableMode));
      wBtn.textContent=!inactiveBridge && writableMode?'可改文件':'只读讨论';
      wBtn.title=inactiveBridge?'当前主机 Bridge 工作区已切到其他目录，历史工作区仅支持只读讨论。':chosen?.agent==='bridge'?'切换 Claude Bridge 模式：只读讨论 / 可改文件（启用主机 mcp__bridge__* 文件与命令工具）':'切换网页续聊模式：只读讨论 / 可改文件（允许执行工具和修改文件）';
    }
    if(tBadge){
      tBadge.hidden=!liveTmux;
      if(liveTmux){
        tBadge.textContent='● tmux · '+liveTmux.session;
        tBadge.setAttribute('aria-pressed',String(tmuxPeekOpen));
        tBadge.title='已联动运行中的终端 '+liveTmux.target+'（'+liveTmux.socketName+'），点击查看或收起终端实时画面';
      }else if(tmuxPeekOpen){
        stopTmuxPeek(true);
      }
    }
    const busyBar=el('chat-tmux-busy'), busyText=el('chat-tmux-busy-text');
    if(busyBar){
      const showBusy=Boolean(liveTmux && !running && tmuxBusy?.busy);
      busyBar.hidden=!showBusy;
      if(showBusy && busyText)busyText.textContent=tmuxBusy.stage || '后台终端正在处理中…';
    }
    const peekReconnect=el('chat-tmux-peek-reconnect');
    if(peekReconnect){
      peekReconnect.hidden=!liveTmux || Boolean(running);
      peekReconnect.disabled=posting || uploading;
    }
    el('handoff-panel').hidden=true;
    hideFileRef();
    renderAttachments();
    renderTabs();
    if(!userToggledCompose)setComposeCollapsed(Boolean(blocked && !question.value.trim() && !materials.length && !attachments.length));
    else setComposeCollapsed(composeCollapsed);
  }
  function message(m,opts={}){
    const wrap=document.createElement('section'),head=document.createElement('div'),label=document.createElement('span');
    wrap.dataset.role=m.role;head.className='msg-head';label.className='msg-role';
    label.textContent=m.role==='user'?'你':m.role==='status'?'状态':names[chosen?.agent] || '助手';
    head.append(label);
    if(m.role==='assistant' && m.text){
      const copyBtn=document.createElement('button');
      copyBtn.type='button';copyBtn.className='msg-action-btn';copyBtn.textContent='复制';
      copyBtn.onclick=()=>void copyFeedback(m.text,copyBtn);
      head.append(copyBtn);
    }
    wrap.append(head);
    if(m.role==='assistant'){
      const body=document.createElement('div');body.className='md-body';body.dir='auto';
      const seenMedia=new Set(), mediaItems=[];
      renderMarkdown(body,m.text,{workspaceCwd:chosenCwd(),onFileClick:showFileRef,onCopy:copyFeedback,onMediaRef:(info,label)=>{
        const key=info.path.trim();
        if(!key || seenMedia.has(key))return;
        seenMedia.add(key);
        mediaItems.push({...info,label:label || info.basename});
      }});
      wrap.append(body);
      if(mediaItems.length)appendMediaCards(wrap,mediaItems,{eager:Boolean(opts.eagerMedia)});
    }else{
      const body=document.createElement('div');body.className=m.role==='user'?'msg-user':'msg-status';body.dir='auto';
      body.textContent=m.text;
      wrap.append(body);
      if(m.role==='status' && m.canReconnect && liveTmux && !running){
        const actions=document.createElement('div');actions.className='msg-status-actions';
        const recon=document.createElement('button');
        recon.type='button';recon.className='button button-primary chat-mini-btn';recon.textContent='重新连接跟踪';
        recon.onclick=action(reconnectTmux);
        const peek=document.createElement('button');
        peek.type='button';peek.className='button button-outline chat-mini-btn';peek.textContent='查看终端画面';
        peek.onclick=()=>void openTmuxPeek();
        const ref=document.createElement('button');
        ref.type='button';ref.className='button button-quiet chat-mini-btn';ref.textContent='刷新记录';
        ref.onclick=action(()=>{if(!chosen)return;mediaVersion++;return history(++epoch,true,'preserve');});
        actions.append(recon,peek,ref);
        wrap.append(actions);
      }
      if(m.role==='user' && (m.text.length>420 || m.text.split('\n').length>8)){
        body.classList.add('is-collapsed');
        const toggle=document.createElement('button');
        toggle.type='button';toggle.className='msg-expand-btn';
        const collapsedLabel='展开全文（'+m.text.length+' 字）';
        toggle.textContent=collapsedLabel;
        toggle.onclick=()=>{
          const collapsed=body.classList.toggle('is-collapsed');
          toggle.textContent=collapsed?collapsedLabel:'收起';
          updateBottomButton();
        };
        wrap.append(toggle);
      }
    }
    if(m.truncated){
      const note=document.createElement('p');note.className='msg-truncated';note.textContent='此消息较长，已显示前 20,000 字。';
      wrap.append(note);
    }
    if(m.attachments?.length){
      const box=document.createElement('div');
      box.className='msg-attachments';
      for(const att of m.attachments){
        const isImg=att.kind==='image' || /\.(?:png|jpe?g|gif|webp|svg)$/i.test(att.name || att.path || '');
        const btn=document.createElement('button');
        btn.type='button';
        btn.className=isImg?'msg-att-card is-image':'msg-att-card';
        btn.onclick=()=>openAttachmentPreview(att);
        if(isImg && chosen){
          const img=document.createElement('img');
          img.className='msg-att-preview';
          img.loading=opts.eagerMedia?'eager':'lazy';
          img.decoding='async';
          img.alt=att.name || '图片';
          img.src=mediaImageUrl(att.path,{page:1,scale:800});
          img.onload=()=>{if(isNearBottom() || Date.now()<autoScrollUntil)chatScroll.scrollTop=chatScroll.scrollHeight;updateBottomButton();};
          img.onerror=()=>img.remove();
          btn.append(img);
        }
        const cap=document.createElement('span');
        cap.className='msg-att-caption';
        const badge=document.createElement('span');
        badge.className='chat-att-badge';
        badge.textContent=fileExtBadge(att.name,'file');
        const name=document.createElement('span');
        name.className='chat-att-name';name.textContent=att.name || att.path.split('/').pop();
        const sizeText=typeof att.size==='number'?formatBytes(att.size):(att.sizeLabel || '');
        cap.append(badge,name);
        if(sizeText){const sz=document.createElement('span');sz.className='chat-att-size';sz.textContent=sizeText;cap.append(sz);}
        btn.append(cap);
        box.append(btn);
      }
      wrap.append(box);
    }
    if(m.materials?.length){
      const det=document.createElement('details'),summary=document.createElement('summary');summary.textContent='当时附带的 '+m.materials.length+' 条摘录';det.append(summary);
      for(const item of m.materials){const block=document.createElement('blockquote');block.textContent=item.file+' L'+item.line+'\n'+item.text;det.append(block);}wrap.append(det);
    }
    el('messages').append(wrap);
  }
  function applyHistoryResponse(r,n,follow,scrollMode){
    const wasAtBottom=isNearBottom(), prevTop=chatScroll.scrollTop, prevHeight=chatScroll.scrollHeight;
    chosen=r.discussion;live=r.live;liveTmux=r.liveTmux || null;liveModel=r.liveModel || null;tmuxBusy=r.tmuxBusy || null;terminalTarget=r.terminal;activeWorkspace=r.activeWorkspace;running=r.running;
    lastHistoryKey=historySignature(r);
    clearPendingCard();controls();el('messages').replaceChildren();
    if(r.hasMore && historyLimit<256){
      const more=document.createElement('button');more.type='button';more.className='history-more';
      more.textContent='加载更早消息（当前最近 '+r.messages.length+' 条）';
      more.onclick=action(async()=>{more.disabled=true;more.textContent='正在读取更早消息…';historyLimit=Math.min(256,historyLimit*2);await history(epoch,true,'prepend');});
      el('messages').append(more);
    }
    r.messages.forEach((m,idx)=>message(m,{eagerMedia:idx>=r.messages.length-3}));
    if(r.running)updatePending(r.progress);
    if(scrollMode==='prepend')chatScroll.scrollTop=Math.max(0,chatScroll.scrollHeight-prevHeight+prevTop);
    else if(scrollMode==='preserve' && !wasAtBottom)chatScroll.scrollTop=Math.min(prevTop,chatScroll.scrollHeight);
    else {autoScrollUntil=Date.now()+2600;chatScroll.scrollTop=chatScroll.scrollHeight;}
    updateBottomButton();
    status(r.running?'正在回答，可返回阅读。':r.warning || (liveTmux?'已联动运行中的终端（tmux: '+liveTmux.target+'），可直接发送并自动同步回复。':live?'原会话正在普通终端运行。把它开在 tmux / WorkDeck 里即可直接同步发送，或退出原终端后点「刷新记录」。':activeWorkspace===false?'已接回历史工作区。这里可用原对话和摘录继续讨论。':''));
    scheduleLiveSync();
    if(r.running && follow)void watch(chosen.id,r.running,n).catch(e=>{if(n===epoch)status(e.message);});
  }
  async function history(n,follow=true,scrollMode='bottom'){
    if(!chosen || n!==epoch)return;
    const d=chosen, r=await api(url(d)+'/messages?limit='+historyLimit);
    if(n!==epoch || chosen?.id!==d.id)return;
    applyHistoryResponse(r,n,follow,scrollMode);
  }
  async function watch(d,id,n){
    stopLiveSync();
    while(n===epoch && chosen?.id===d && isOpen()){
      const j=await api(base()+'/turns/'+encodeURIComponent(id));
      if(n!==epoch)return;
      if(j.status!=='running'){
        const shouldReloadPaper=j.status==='done' && (lastTurnWasMutating || Boolean(liveTmux));
        running=null;lastTurnWasMutating=false;mediaVersion++;
        const entry=choices.find(c=>c.id===d);if(entry)entry.running=false;
        clearPendingCard();
        await history(n,false,'preserve');
        if(shouldReloadPaper)onFilesChanged?.();
        if(j.error)status(j.error);
        return;
      }
      if(j.progress)updatePending(j.progress);
      await wait(950);
    }
  }
  async function menu(n){
    const r=await api(base()+'/discussions');if(n!==epoch)return false;
    sshUrl=r.ssh;choices=r.discussions;
    const agent=localStorage.getItem('paper-mobile:agent:'+projectId),previous=localStorage.getItem('paper-mobile:chat:'+projectId+':'+agent);
    const nextChosen=choices.find(d=>d.id===r.selected) || choices.find(d=>d.pinned) || choices.find(d=>d.agent===agent && d.thread===previous) || null;
    if(nextChosen && nextChosen.id!==chosen?.id){
      chosen=nextChosen;
      loadComposerDraft(chosen.id);
    }else{
      chosen=nextChosen;
    }
    backgroundRunning.clear();
    for(const d of choices){
      if(d.running && d.id!==chosen?.id)backgroundRunning.add(d.id);
    }
    if(chosen)unreadTabs.delete(chosen.id);
    renderTabs();
    scheduleBgStatusSync();
    return true;
  }
  async function open(attach=false,{auto=false,draftText=''}={}){
    loadProject();
    const pendingAttach=attach?selectedItem():null;
    if(desktopQuery.matches){
      const alreadyDocked=docked;
      if(!alreadyDocked){
        mountDocked();
        if(!auto)localStorage.setItem('paper-mobile:desktop-chat','1');
      }
      if(alreadyDocked && (chosen || choices.length)){
        if(pendingAttach){add([pendingAttach]);userToggledCompose=true;setComposeCollapsed(false,true);}
        if(draftText){question.value=draftText;persist();userToggledCompose=true;setComposeCollapsed(false,true);}
        if(!auto)question.focus();
        return;
      }
    }else{
      if(docked)unmountDocked(false);
      if(!dialog.open)dialog.showModal();
    }
    const n=++epoch;el('materials').open=false;
    userToggledCompose=Boolean(attach || draftText);if(userToggledCompose)composeCollapsed=false;
    running=null;live=false;liveTmux=null;liveModel=null;tmuxBusy=null;terminalTarget=null;activeWorkspace=null;stopLiveSync();stopTmuxPeek(true);hideSlashMenu();posting=true;controls();el('messages').replaceChildren();updateBottomButton();status('读取对话…');
    try{
      if(!await menu(n))return;
      if(pendingAttach)add([pendingAttach]);
      if(draftText){question.value=draftText;persist();}
      status('');
      if(chosen)await history(n);
    }catch(e){if(n===epoch)status(e.message);}
    finally{if(n===epoch){posting=false;controls();}}
  }
  async function toggle(){
    if(desktopQuery.matches && docked){closePanel(true);return;}
    await open(false);
  }
  async function autoOpenDesktop(){
    if(!desktopQuery.matches)return;
    if(localStorage.getItem('paper-mobile:desktop-chat')==='0')return;
    await open(false,{auto:true});
  }
  async function use(row){
    if(!isOpen() || (row.project && row.project!==projectId))return;
    if(chosen?.id && chosen.id!==row.id){
      persist();
      if(running){
        backgroundRunning.add(chosen.id);
        const prevEntry=choices.find(c=>c.id===chosen.id);
        if(prevEntry)prevEntry.running=true;
      }
    }
    const n=++epoch;chosen=row;unreadTabs.delete(row.id);backgroundRunning.delete(row.id);
    if(!choices.some(c=>c.id===row.id))choices=[row,...choices];
    loadComposerDraft(row.id);
    historyLimit=32;userToggledCompose=false;running=null;live=false;liveTmux=null;liveModel=null;tmuxBusy=null;terminalTarget=null;activeWorkspace=null;stopLiveSync();stopTmuxPeek(true);hideSlashMenu();clearPendingCard();posting=true;controls();scheduleBgStatusSync();
    if(picker.open)picker.close();el('messages').replaceChildren();updateBottomButton();status('读取原会话…');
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
    el('delete-discussion').textContent='移除对话';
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
  const CLI_SLASH_SET=new Set(['model','effort','usage','cost','context','compact','status','agents','mcp','changelog','doctor','clear','memory','permissions','hooks','plugins','help']);
  function renderCliMessage({command,text,format='pre',actions=[]}){
    const wrap=document.createElement('section');
    wrap.dataset.role='cli';
    const head=document.createElement('div');
    head.className='msg-head';
    const label=document.createElement('span');
    label.className='cli-cmd';
    label.textContent='> '+(command || '');
    head.append(label);
    if(text){
      const copyBtn=document.createElement('button');
      copyBtn.type='button';copyBtn.className='msg-action-btn';copyBtn.textContent='复制';
      copyBtn.onclick=()=>void copyFeedback(text,copyBtn);
      head.append(copyBtn);
    }
    wrap.append(head);
    if(format==='markdown' && text){
      const body=document.createElement('div');body.className='md-body';body.dir='auto';
      renderMarkdown(body,text,{workspaceCwd:chosenCwd(),onFileClick:showFileRef,onCopy:copyFeedback});
      wrap.append(body);
    }else{
      const pre=document.createElement('pre');
      pre.className='cli-output';
      pre.textContent=text || '（无输出）';
      wrap.append(pre);
    }
    if(Array.isArray(actions) && actions.length){
      const bar=document.createElement('div');
      bar.className='cli-actions';
      for(const act of actions){
        const btn=document.createElement('button');
        btn.type='button';
        btn.className='cli-action-chip'+(act.active?' is-active':'');
        btn.textContent=act.label;
        if(act.title)btn.title=act.title;
        btn.onclick=action(()=>runSlashCommand(act.command));
        bar.append(btn);
      }
      wrap.append(bar);
    }
    el('messages').append(wrap);
    autoScrollUntil=Date.now()+1200;
    chatScroll.scrollTop=chatScroll.scrollHeight;
    updateBottomButton();
  }
  async function loadModels(refresh=false){
    if(!chosen)return null;
    const d=chosen;
    if(!refresh && modelCatalogMap.has(d.agent))return modelCatalogMap.get(d.agent);
    modelLoading=true;
    try{
      const data=await api(url(d)+'/models'+(refresh?'?refresh=1':''));
      modelCatalogMap.set(d.agent,data);
      if(chosen?.id===d.id){
        if(data.liveModel!==undefined)liveModel=data.liveModel;
        controls();
      }
      return data;
    }finally{modelLoading=false;}
  }
  function syncDiscussionRow(updated){
    if(!updated?.id)return;
    if(chosen?.id===updated.id)chosen={...chosen,...updated};
    const idx=choices.findIndex(c=>c.id===updated.id);
    if(idx>=0)choices[idx]={...choices[idx],...updated};
  }
  async function runSlashCommand(command){
    if(!chosen){await pick();return null;}
    const clean=String(command || '').trim();
    if(!clean)return null;
    const n=epoch, d=chosen;
    posting=true;controls();status('正在执行 '+clean+'…');
    try{
      const res=await api(url(d)+'/slash',{command:clean});
      if(n!==epoch || chosen?.id!==d.id)return res;
      if(res.discussion)syncDiscussionRow(res.discussion);
      if(res.liveModel)liveModel=res.liveModel;
      controls();
      renderCliMessage({command:res.command || clean,text:res.text,format:res.format,actions:res.actions});
      status('已执行 '+clean);
      return res;
    }finally{
      if(n===epoch){posting=false;controls();}
    }
  }
  function buildSlashSuggestions(raw){
    if(!chosen || !raw.startsWith('/') || raw.includes('\n'))return [];
    const text=raw.slice(1);
    const spaceIdx=text.search(/\s/);
    if(spaceIdx<0){
      const q=text.toLowerCase();
      const baseCmds=[
        {cmd:'/model',desc:'列出或切换当前模型（/model 或 /model <名称>）',fill:'/model',execute:true},
        {cmd:'/usage',desc:'查看账号配额与用量（直接映射 CLI 输出）',fill:'/usage',execute:true},
        {cmd:'/context',desc:'查看当前会话上下文 Token 占用',fill:'/context',execute:true},
        {cmd:'/cost',desc:'查看费用 / 订阅用量',fill:'/cost',execute:true},
        {cmd:'/effort',desc:'查看或切换推理深度（low / medium / high / xhigh / max）',fill:'/effort',execute:true},
        {cmd:'/compact',desc:'压缩当前会话上下文',fill:'/compact',execute:true},
        {cmd:'/mode',desc:'切换「可改文件 / 只读讨论」（/mode write|read）',fill:'/mode '},
        {cmd:'/agents',desc:'查看可用 Agent 列表',fill:'/agents',execute:true},
        {cmd:'/mcp',desc:'查看 MCP 工具配置',fill:'/mcp',execute:true},
        ...(liveTmux?[{cmd:'/status',desc:'查看当前 tmux CLI 状态',fill:'/status',execute:true},{cmd:'/tmux',desc:'向活终端 '+liveTmux.target+' 发送任意原生命令',fill:'/tmux '}]:[]),
        {cmd:'/help',desc:'列出全部支持的 CLI 快捷命令',fill:'/help',execute:true},
      ];
      return baseCmds.filter(c=>c.cmd.slice(1).startsWith(q));
    }
    const head=text.slice(0,spaceIdx).toLowerCase();
    const arg=text.slice(spaceIdx+1).trim().toLowerCase();
    if(head==='model'){
      const catalog=modelCatalogMap.get(chosen.agent);
      if(!catalog && !modelLoading){
        void loadModels(false).then(()=>{if(question.value.startsWith('/model'))updateSlashMenu();}).catch(()=>{});
      }
      const list=[
        {cmd:'/model default',desc:'恢复宿主默认模型'+(catalog?.defaultModel?'（'+catalog.defaultModel+'）':''),fill:'/model default',execute:true},
        ...(catalog?.models || []).map(m=>({
          cmd:'/model '+m.id,
          desc:(m.label && m.label!==m.id?m.label:'')+(chosen.model===m.id?' · 当前':''),
          fill:'/model '+m.id,
          execute:true,
        })),
      ];
      return list.filter(item=>!arg || item.cmd.toLowerCase().includes(arg) || item.desc.toLowerCase().includes(arg)).slice(0,12);
    }
    if(head==='effort'){
      const levels=['default','low','medium','high','xhigh','max',...(chosen.agent==='agy'?['none']:[])];
      return levels.filter(l=>!arg || l.startsWith(arg)).map(l=>({
        cmd:'/effort '+l,
        desc:l==='default'?'恢复默认推理深度':'将推理深度设为 '+l+(chosen.effort===l?' · 当前':''),
        fill:'/effort '+l,
        execute:true,
      }));
    }
    if(head==='mode'){
      const modes=[
        {cmd:'/mode write',desc:'开启「可改文件」（允许读写文件与运行命令）',fill:'/mode write',execute:true},
        {cmd:'/mode read',desc:'切回「只读讨论」（仅问答不改文件）',fill:'/mode read',execute:true},
      ];
      return modes.filter(m=>!arg || m.cmd.includes(arg) || m.desc.includes(arg));
    }
    return [];
  }
  function renderSlashMenu(){
    if(!slashMenu)return;
    slashMenu.replaceChildren();
    if(!slashItems.length){slashMenu.hidden=true;return;}
    slashIndex=Math.max(0,Math.min(slashIndex,slashItems.length-1));
    slashMenu.hidden=false;
    for(const [idx,item] of slashItems.entries()){
      const btn=document.createElement('button');
      btn.type='button';
      btn.className='chat-slash-item'+(idx===slashIndex?' is-active':'');
      btn.setAttribute('role','option');
      btn.setAttribute('aria-selected',String(idx===slashIndex));
      const cmdEl=document.createElement('span');cmdEl.className='chat-slash-cmd';cmdEl.textContent=item.cmd;
      const descEl=document.createElement('span');descEl.className='chat-slash-desc';descEl.textContent=item.desc;
      btn.append(cmdEl,descEl);
      btn.onmousedown=e=>e.preventDefault();
      btn.onclick=()=>applySlashChoice(item,true);
      slashMenu.append(btn);
    }
  }
  function updateSlashMenu(){
    const raw=question.value;
    if(!chosen || !raw.startsWith('/') || raw.includes('\n')){hideSlashMenu();return;}
    slashItems=buildSlashSuggestions(raw);
    slashIndex=0;
    renderSlashMenu();
  }
  function applySlashChoice(item,shouldRun){
    if(!item)return;
    question.value=item.fill;
    persist();
    if(shouldRun && item.execute){
      hideSlashMenu();
      void action(send)();
      return;
    }
    updateSlashMenu();
    question.focus();
  }
  function isKnownCliSlash(raw){
    const m=/^\/([a-z][a-z0-9_-]*)(?:\s+[^\n]*)?$/i.exec(String(raw || '').trim());
    if(!m)return false;
    const cmd=m[1].toLowerCase();
    return cmd==='mode' || cmd==='tmux' || CLI_SLASH_SET.has(cmd);
  }
  async function tryHandleSlashCommand(rawPrompt){
    if(!rawPrompt.startsWith('/') || rawPrompt.includes('\n') || attachments.length)return false;
    const match=/^\/([a-z][a-z0-9_-]*)(?:\s+([\s\S]+))?$/i.exec(rawPrompt);
    if(!match)return false;
    const cmd=match[1].toLowerCase();
    const arg=(match[2] || '').trim();
    const clearInput=()=>{question.value='';persist();hideSlashMenu();};
    if(cmd==='mode'){
      clearInput();
      if(liveTmux){
        renderCliMessage({command:rawPrompt,text:'当前对话已联动运行中的 tmux（'+liveTmux.target+'），终端自身权限直接生效。'});
        return true;
      }
      if(!arg){
        el('chat-writable').click();
        renderCliMessage({command:rawPrompt,text:'⎿  当前模式：'+(writableMode && !bridgeInactive()?'可改文件':'只读讨论')});
        return true;
      }
      const wantWrite=/^(write|rw|edit|on|1|true|可改文件)$/i.test(arg);
      const wantRead=/^(read|ro|readonly|off|0|false|只读|只读讨论)$/i.test(arg);
      if(!wantWrite && !wantRead){
        renderCliMessage({command:rawPrompt,text:'用法：/mode write（可改文件）或 /mode read（只读讨论）'});
        return true;
      }
      if(wantWrite && bridgeInactive()){
        renderCliMessage({command:rawPrompt,text:'历史 Bridge 工作区未激活，仅支持只读讨论。请先在主机执行 claude-workspace switch 切回原目录。'});
        return true;
      }
      writableMode=wantWrite;
      localStorage.setItem('paper-mobile:chat-writable',writableMode?'1':'0');
      controls();
      const text=writableMode?'⎿  已开启「可改文件」模式。':'⎿  已切回「只读讨论」模式。';
      status(text);
      renderCliMessage({command:rawPrompt,text});
      return true;
    }
    if(cmd==='tmux'){
      clearInput();
      if(!arg){
        renderCliMessage({command:rawPrompt,text:'用法：/tmux <任意终端命令>，例如 /tmux /usage 或 /tmux /compact'});
        return true;
      }
      if(!liveTmux){
        renderCliMessage({command:rawPrompt,text:'当前对话未联动运行中的 tmux 终端，无法执行 /tmux 命令。'});
        return true;
      }
      const n=epoch;
      posting=true;controls();status('正在向 tmux（'+liveTmux.target+'）发送 '+arg+'…');
      try{
        const res=await api(url()+'/tmux-command',{command:arg});
        if(n!==epoch)return true;
        if(res.liveModel){liveModel=res.liveModel;controls();}
        status('已在 tmux（'+res.target+'）执行 '+arg);
        renderCliMessage({command:arg,text:res.output || '（已发送到 tmux）'});
        return true;
      }finally{if(n===epoch){posting=false;controls();}}
    }
    if(CLI_SLASH_SET.has(cmd)){
      clearInput();
      await runSlashCommand(rawPrompt);
      return true;
    }
    return false;
  }
  async function send(){
    if(posting || uploading || running)return;
    if(!chosen){await pick();return;}
    const rawPrompt=question.value.trim();
    if(rawPrompt && await tryHandleSlashCommand(rawPrompt))return;
    if(isBlockedLive())return;
    if(!rawPrompt && !attachments.length){question.focus();return;}
    if(materials.some(m=>!m.text.trim()))throw new Error('请移除空摘录。');
    const prompt=rawPrompt || '请查看我上传的文件。';
    const n=epoch,p=projectId,id=crypto.randomUUID(),picked=materials.map(m=>({...m})),pickedAtts=attachments.map(a=>({...a}));
    const useWritable=Boolean(!liveTmux && canWritable() && writableMode);
    lastTurnWasMutating=Boolean(liveTmux || useWritable);
    stopLiveSync();
    posting=true;controls();status(liveTmux?'正在发送到 tmux 终端…':'发送中…');
    try{
      const d=chosen;
      const body={id,discussion:d.id,prompt,materials:picked,attachments:pickedAtts,writable:useWritable};
      let createdTurn;
      try{createdTurn=await api(base(p)+'/turns',body);}catch(e){if(!(e instanceof TypeError))throw e;createdTurn=await api(base(p)+'/turns',body);}
      if(projectId===p){
        if(question.value.trim()===rawPrompt)question.value='';
        materials=materials.filter(m=>!picked.some(x=>m.text===x.text && m.file===x.file && m.line===x.line));
        attachments=attachments.filter(a=>!pickedAtts.some(x=>a.path===x.path));
        persist();renderMaterials();renderAttachments();
      }
      if(n!==epoch)return;
      chosen=d;running=id;
      const activeEntry=choices.find(c=>c.id===d.id);if(activeEntry)activeEntry.running=true;
      renderTabs();
      message({role:'user',text:prompt,materials:picked,attachments:pickedAtts},{eagerMedia:true});updatePending(createdTurn?.progress || {startedAt:Date.now(),stage:liveTmux?'已发送到终端，等待回复…':'正在思考…',preview:''});chatScroll.scrollTop=chatScroll.scrollHeight;updateBottomButton();status(liveTmux?'已发送到终端（'+liveTmux.target+'），回复会自动同步回这里。':'正在回答，可返回阅读。');
      void watch(d.id,id,n).catch(e=>{if(n===epoch)status(e.message);});
    }finally{if(n===epoch){posting=false;controls();}}
  }
  function handoff(){
    const box=el('handoff-panel');box.hidden=!box.hidden;
    if(box.hidden)return;
    const route=chosen?.route?JSON.parse(chosen.route):null;
    const cwd=route?.cwd,thread=chosen?.thread;
    let command='', copyLabel='复制恢复命令';
    if(liveTmux){
      const sock=liveTmux.socketName && liveTmux.socketName!=='default'?'tmux -L '+shellQuote(liveTmux.socketName)+' ':'tmux ';
      command=sock+'attach -t '+shellQuote(liveTmux.session);
      copyLabel='复制 tmux 连接命令';
    }else if(thread && /^[\da-f-]{36}$/i.test(thread)){
      if(chosen.agent==='bridge'){if(cwd)command='claude-workspace connect '+shellQuote(cwd)+' -- --resume '+thread;}
      else if(live){
        const inner={
          agy:'agy --dangerously-skip-permissions --conversation '+thread,
          claude:'claude --dangerously-skip-permissions --resume '+thread,
          codex:'codex --sandbox danger-full-access --ask-for-approval never resume '+thread,
        }[chosen.agent];
        command='tmux new -s paper'+(cwd?' -c '+shellQuote(cwd):'')+' '+shellQuote(inner);
        copyLabel='复制 tmux 启动命令';
      }else{
        command=(cwd?'cd -- '+shellQuote(cwd)+' && ':'')+({codex:'codex resume ',claude:'claude --resume ',agy:'agy --conversation '}[chosen.agent])+thread;
      }
    }
    if(live && chosen?.agent==='bridge' && /^\$\d+:@\d+\.%\d+$/.test(terminalTarget || '')){
      const attach='tmux attach-session -t '+shellQuote(terminalTarget);
      command='ssh -F "$HOME/.config/claude-workspace-bridge/agent/ssh_config" -t claude-vps '+shellQuote(attach);
      copyLabel='复制原终端连接命令';
    }
    if(live && chosen?.agent==='bridge' && !terminalTarget)command='';
    el('copy-resume').textContent=copyLabel;
    el('ssh-terminal').hidden=!sshUrl;if(sshUrl)el('ssh-terminal').href=sshUrl;
    el('resume-command').textContent=command;el('copy-resume').disabled=!command;
    status(liveTmux?'已联动运行中的 tmux（'+liveTmux.target+'），网页和终端双向同步。':live?'先退出普通终端中的原会话，再用下面命令在 tmux 里恢复，即可在网页直接同步发消息。':chosen?.agent==='bridge' && activeWorkspace!==true?
      (cwd?'网页可继续讨论。主机上运行这条命令会把 Bridge 的项目工具切到原目录。':'网页可继续讨论。要在终端启用项目工具，请在主机上指定原工作目录。'):'可在主机终端恢复会话，或把选句粘到已经打开的终端。');
  }
  async function copy(text){if(!text)throw new Error('请先写下问题或选取原文。');await navigator.clipboard.writeText(text);status('已复制。');}
  function suggest(text){question.value=text;persist();question.focus();}
  el('ask-explain').onclick=()=>suggest('这句话是什么意思？请结合我们之前的讨论解释一下。');
  el('ask-origin').onclick=()=>suggest('这句话的出处是什么？请给出能核对的文献或原文。如果现有材料不足，请说明。');
  question.oninput=()=>{persist();updateSlashMenu();};
  question.addEventListener('keydown',e=>{
    if(slashMenu && !slashMenu.hidden && slashItems.length){
      if(e.key==='ArrowDown'){e.preventDefault();slashIndex=(slashIndex+1)%slashItems.length;renderSlashMenu();return;}
      if(e.key==='ArrowUp'){e.preventDefault();slashIndex=(slashIndex-1+slashItems.length)%slashItems.length;renderSlashMenu();return;}
      if(e.key==='Tab'){e.preventDefault();applySlashChoice(slashItems[slashIndex],false);return;}
      if(e.key==='Escape'){e.preventDefault();hideSlashMenu();return;}
      if(e.key==='Enter' && !e.shiftKey && !e.isComposing){
        e.preventDefault();
        applySlashChoice(slashItems[slashIndex],true);
        return;
      }
    }
    if(e.key==='Enter' && !e.shiftKey && !e.isComposing && isKnownCliSlash(question.value)){
      e.preventDefault();hideSlashMenu();action(send)();return;
    }
    if((e.ctrlKey || e.metaKey) && e.key==='Enter'){e.preventDefault();hideSlashMenu();action(send)();}
  });
  el('chat-model').onclick=action(()=>runSlashCommand('/model'));
  el('pick-discussion').onclick=action(pick);el('picker-close').onclick=()=>picker.close();
  el('chat-close').onclick=()=>closePanel(true);
  el('pick-more').onclick=()=>closePanel(false);
  dialog.addEventListener('close',onPanelClosed);
  desktopQuery.addEventListener('change',()=>{
    if(!desktopQuery.matches && docked)unmountDocked(true);
    else if(desktopQuery.matches && !docked && !dialog.open && projectId && localStorage.getItem('paper-mobile:desktop-chat')!=='0')void open(false,{auto:true});
  });
  el('bind-host').onclick=action(()=>create(true),pickerStatus);el('create-discussion').onclick=action(()=>create(false),pickerStatus);
  el('rename-discussion').onclick=action(()=>settings({title:el('discussion-name').value}),pickerStatus);
  el('pin-discussion').onclick=action(()=>settings({pinned:!chosen.pinned}),pickerStatus);
  el('delete-discussion').onclick=action(async()=>{
    if(!chosen)return;
    const btn=el('delete-discussion');
    if(btn.textContent!=='确认移除'){btn.textContent='确认移除';pickerStatus('再点一次「确认移除」，只从工作台移除记录，主机原会话保留。');return;}
    const removed=chosen;
    await api(url(removed)+'/delete',{});
    if(chosen?.id===removed.id){chosen=null;historyLimit=32;clearPendingCard();el('messages').replaceChildren();}
    const n=++epoch;
    if(await menu(n)){renderPicker();controls();pickerStatus('已从工作台移除该对话。');if(chosen)await history(n);}
  },pickerStatus);
  el('add-neighbors').onclick=action(()=>add(neighbors()));el('add-evidence').onclick=action(()=>{const c=current();if(!c.evidence)throw new Error('这段没有可附带的引用材料。');add([{label:'引用材料',file:c.file,line:c.entry.line,text:c.evidence}]);});
  el('ask-send').onclick=action(send);el('ask-stop').onclick=action(()=>running && api(base()+'/turns/'+running+'/stop',{}));
  el('chat-refresh').onclick=action(()=>{if(!chosen)return;mediaVersion++;return history(++epoch,true,'preserve');});
  const bindClick=(id,fn)=>{const node=el(id);if(node)node.onclick=fn;};
  bindClick('chat-tmux-badge',toggleTmuxPeek);
  bindClick('chat-tmux-reconnect',action(reconnectTmux));
  bindClick('chat-tmux-peek-open',()=>void openTmuxPeek());
  bindClick('chat-tmux-peek-reconnect',action(reconnectTmux));
  bindClick('chat-tmux-peek-refresh',action(()=>refreshTmuxPeek(true)));
  bindClick('chat-tmux-peek-esc',action(async()=>{
    if(!chosen || !liveTmux)return;
    await api(url()+'/tmux-interrupt',{});
    status('已向终端（'+liveTmux.target+'）发送 Esc。');
    await wait(350);
    if(tmuxPeekOpen)await refreshTmuxPeek(true);
  }));
  bindClick('chat-tmux-peek-close',()=>stopTmuxPeek(true));
  el('chat-upload-btn').onclick=()=>{if(!chosen){void action(pick)();return;}el('chat-file-input').click();};
  el('chat-file-input').onchange=action(async e=>{
    const files=e.target.files;
    try{await uploadFiles(files);}finally{e.target.value='';}
  });
  question.addEventListener('paste',e=>{
    const files=Array.from(e.clipboardData?.files || []);
    if(!files.length)return;
    e.preventDefault();
    void action(uploadFiles)(files);
  });
  compose.addEventListener('dragover',e=>{
    if(e.dataTransfer?.types?.includes('Files')){e.preventDefault();compose.classList.add('is-dragover');}
  });
  compose.addEventListener('dragleave',e=>{
    if(!compose.contains(e.relatedTarget))compose.classList.remove('is-dragover');
  });
  compose.addEventListener('drop',e=>{
    compose.classList.remove('is-dragover');
    const files=Array.from(e.dataTransfer?.files || []);
    if(!files.length)return;
    e.preventDefault();
    void action(uploadFiles)(files);
  });
  el('chat-writable').onclick=()=>{
    if(bridgeInactive()){
      status('历史 Bridge 工作区未激活，仅支持只读讨论。如需改文件请在主机运行 claude-workspace switch 切回原目录。');
      return;
    }
    writableMode=!writableMode;
    localStorage.setItem('paper-mobile:chat-writable',writableMode?'1':'0');
    controls();
    status(writableMode?(chosen?.agent==='bridge'?'已开启「可改文件」：Claude Bridge 可通过主机工具直接读写文件、画图或运行编译。':'已开启「可改文件」：AI 可直接修改论文、运行画图或编译脚本。'):'已切回「只读讨论」：仅问答，不修改文件。');
  };
  el('compose-toggle').onclick=()=>{const next=!composeCollapsed;setComposeCollapsed(next,true);if(!next)question.focus();};
  chatScroll.addEventListener('scroll',updateBottomButton,{passive:true});
  el('chat-bottom').onclick=()=>{chatScroll.scrollTo({top:chatScroll.scrollHeight,behavior:'smooth'});};
  el('terminal-handoff').onclick=handoff;el('copy-resume').onclick=action(()=>copy(el('resume-command').textContent));
  el('copy-question').onclick=action(()=>copy([question.value.trim(),...materials.map(m=>m.file+' L'+m.line+'\n'+m.text),...attachments.map(a=>a.name+': '+a.path)].filter(Boolean).join('\n\n')));
  el('file-ref-close').onclick=hideFileRef;
  el('file-ref-media').onclick=action(()=>activeFileRef && openMediaLightbox(activeFileRef));
  el('file-ref-preview').onclick=action(()=>{previewDirReturn=null;return loadFilePreview();});
  el('file-preview-back').onclick=()=>{if(previewDirReturn)openPreviewTarget(previewDirReturn);};
  let previewWrap=localStorage.getItem('paper-mobile:preview-wrap')!=='0';
  function syncPreviewWrap(){
    const code=el('file-preview-code'), btn=el('file-preview-wrap');
    if(code)code.classList.toggle('is-wrapped',previewWrap);
    if(btn)btn.setAttribute('aria-pressed',String(previewWrap));
  }
  syncPreviewWrap();
  el('file-preview-md-toggle').onclick=()=>{
    previewMdRendered=!previewMdRendered;
    localStorage.setItem('paper-mobile:preview-md',previewMdRendered?'1':'0');
    if(previewState)renderPreviewView(previewState);
  };
  el('file-preview-wrap').onclick=()=>{
    previewWrap=!previewWrap;
    localStorage.setItem('paper-mobile:preview-wrap',previewWrap?'1':'0');
    syncPreviewWrap();
  };
  el('file-preview-close').onclick=()=>previewDialog.close();
  previewDialog.addEventListener('close',()=>{previewEpoch++;previewState=null;previewDirReturn=null;});
  el('media-preview-close').onclick=()=>mediaDialog.close();
  mediaDialog.addEventListener('close',()=>{mediaEpoch++;mediaState=null;const img=el('media-preview-img');if(img){img.onload=img.onerror=null;img.removeAttribute('src');}});
  el('media-zoom-in').onclick=()=>{
    if(!mediaState)return;
    const cur=mediaState.zoom==='fit'?100:mediaState.zoom;
    mediaState.zoom=ZOOM_STEPS.find(z=>z>cur) || ZOOM_STEPS.at(-1);
    applyMediaZoom();
  };
  el('media-zoom-out').onclick=()=>{
    if(!mediaState)return;
    if(mediaState.zoom==='fit')return;
    const prev=[...ZOOM_STEPS].reverse().find(z=>z<mediaState.zoom);
    mediaState.zoom=prev || 'fit';
    applyMediaZoom();
  };
  el('media-zoom-fit').onclick=()=>{if(!mediaState)return;mediaState.zoom='fit';applyMediaZoom();};
  el('media-preview-img').onclick=()=>{
    if(!mediaState)return;
    mediaState.zoom=mediaState.zoom==='fit'?175:'fit';
    applyMediaZoom();
  };
  el('media-page-prev').onclick=()=>{
    if(!mediaState || mediaState.page<=1)return;
    mediaState.page--;syncMediaPageControls();loadMediaLightboxImage();
  };
  el('media-page-next').onclick=()=>{
    if(!mediaState || mediaState.page>=mediaState.pages)return;
    mediaState.page++;syncMediaPageControls();loadMediaLightboxImage();
  };
  el('file-preview-prev').onclick=action(()=>previewState && loadFilePreview({start:Math.max(1,previewState.startLine-(previewState.step || 120))}));
  el('file-preview-next').onclick=action(()=>previewState && loadFilePreview({start:previewState.endLine+1}));
  el('file-preview-copy').onclick=action(()=>{
    if(!previewState?.lines?.length)throw new Error('没有可复制的内容。');
    const hl=previewState.highlightStart?previewState.lines.filter(l=>l.number>=previewState.highlightStart && l.number<=(previewState.highlightEnd || previewState.highlightStart)):previewState.lines;
    const text=(hl.length?hl:previewState.lines).map(l=>l.text).join('\n');
    return copyFeedback(text,el('file-preview-copy'));
  },e=>{el('file-preview-status').textContent=e.message;});
  el('file-ref-copy').onclick=action(()=>{
    if(!activeFileRef)return;
    const suffix=activeFileRef.line?':'+activeFileRef.line+(activeFileRef.endLine?'-'+activeFileRef.endLine:''):'';
    return copy(activeFileRef.path+suffix);
  });
  el('file-ref-open').onclick=action(async()=>{
    if(!activeFileRef?.paperFile || !openFile)return;
    const {paperFile,line}=activeFileRef;
    hideFileRef();
    if(!docked)closePanel(false);
    await openFile(paperFile,line);
  });
  return {open,toggle,autoOpenDesktop,async openWithDraft(text){loadProject();userToggledCompose=true;composeCollapsed=false;await open(false,{draftText:text});setComposeCollapsed(false,true);question.focus();},addSelection(){add([selectedItem()]);notice('已加入本次对话的摘录。');},loadProject,
    reset(){stopLiveSync();stopBgStatusSync();stopTmuxPeek(true);backgroundRunning.clear();unreadTabs.clear();hideSlashMenu();if(previewDialog.open)previewDialog.close();if(mediaDialog.open)mediaDialog.close();if(picker.open)picker.close();if(docked)unmountDocked(true);else if(dialog.open)dialog.close();clearPendingCard();hideFileRef();persist();epoch++;historyLimit=32;projectId='';chosen=null;choices=[];live=false;liveTmux=null;liveModel=null;tmuxBusy=null;materials=[];attachments=[];renderMaterials();renderAttachments();renderTabs();}};
}
