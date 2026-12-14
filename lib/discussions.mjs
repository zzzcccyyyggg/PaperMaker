import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { localPath, sessionProject } from './projects.mjs';
import fs from 'node:fs/promises';
import { displayPrompt } from './assistants.mjs';
import { bridgeWorkspace } from './bridge.mjs';
import { normalizeRoots, pdfPageCount, readCodePreview, renderPdfPagePng, resolveScopedMedia, resolveScopedPdf } from './file-preview.mjs';
import { extractUploadedAttachmentsFromText, MAX_UPLOAD_BYTES, projectUploadsDir, saveChatUpload } from './uploads.mjs';
import { listAgentModels, normalizeEffort, normalizeModel, parseLiveTmuxModel, stripAnsi } from './models.mjs';
import { executeDiscussionSlash } from './slash.mjs';
import { isReconnectableTmuxError } from './tmux-live.mjs';

export const bad=(message,statusCode=400)=>Object.assign(new Error(message),{statusCode});
export const validId=value=>typeof value==='string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);

export function contextItems(value) {
  if(!Array.isArray(value) || value.length>16)throw bad('一次最多附带 16 条材料。');
  let size=0;
  return value.map(item=>{
    if(!item || typeof item.text!=='string' || !item.text.trim() || item.text.length>32000 ||
      typeof item.file!=='string' || item.file.length>512 || /[\r\n\0]/.test(item.file) ||
      !Number.isSafeInteger(item.line) || item.line<1 ||
      !['选中文字','正文段落','上一段','下一段','引用材料'].includes(item.label))throw bad('摘录无效或过长，请调整材料。');
    size+=item.text.length;
    if(size>48000)throw bad('本轮材料超过 48,000 字，请精简后发送。');
    return {label:item.label,file:item.file,line:item.line,text:item.text};
  });
}

export function discussions(db,app,store,data,agents,options,prefix,bridge,liveProgress,tmuxLive) {
  db.exec(`CREATE TABLE IF NOT EXISTS discussions(
    id TEXT PRIMARY KEY, project TEXT NOT NULL, agent TEXT NOT NULL, thread TEXT, title TEXT NOT NULL,
    pinned INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, updated INTEGER NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS discussion_thread ON discussions(project,agent,thread) WHERE thread IS NOT NULL;
    CREATE TABLE IF NOT EXISTS reading_choice(project TEXT PRIMARY KEY, discussion TEXT NOT NULL);`);
  const dCols=new Set(db.prepare('PRAGMA table_info(discussions)').all().map(c=>c.name));
  if(!dCols.has('route'))db.exec('ALTER TABLE discussions ADD COLUMN route TEXT');
  if(!dCols.has('model'))db.exec('ALTER TABLE discussions ADD COLUMN model TEXT');
  if(!dCols.has('effort'))db.exec('ALTER TABLE discussions ADD COLUMN effort TEXT');
  async function resolveRoute(p,b){
    if(b.agent==='bridge'){
      const active=await bridge.route().catch(()=>{throw bad('这台主机尚未配置 Claude Workspace。');});
      const saved=b.route;
      if(saved && (saved.profile!==active.profile || saved.device!==active.device))throw bad('Bridge 设备已变化，请重新查看会话列表。',409);
      if(!b.cwd && !saved)return active;
      let cwd=saved?.cwd ?? null;
      if(b.cwd){
        if(typeof b.cwd!=='string' || b.cwd.length>4096 || /[\x00-\x1f]/.test(b.cwd))throw bad('请输入原工作目录的绝对路径或 ~/ 路径。');
        const input=localPath(b.cwd);
        try{cwd=await fs.realpath(input);}catch(e){if(e.code!=='ENOENT' && e.code!=='ENOTDIR')throw e;cwd=input;}
      }
      if(cwd!==null && (typeof cwd!=='string' || !cwd.startsWith('/') || cwd.length>4096 || /[\x00-\x1f]/.test(cwd)))throw bad('Bridge 原目录无效。');
      if(saved?.workspace!==undefined && (typeof saved.workspace!=='string' || !/^[0-9a-f]{16}$/.test(saved.workspace)))throw bad('Bridge 工作区标识无效。');
      if(cwd===null && !saved?.workspace)throw bad('请选择原会话或填写工作目录。');
      const workspace=saved?.workspace ?? bridgeWorkspace({cwd});
      if(cwd && workspace!==bridgeWorkspace({cwd}))throw bad('原目录与所选会话不一致，请重新查找。',409);
      return {profile:active.profile,device:active.device,cwd,workspace};
    }
    const input=b.cwd || b.route?.cwd || (b.thread && await agents.locate(b.agent,b.thread));
    if(!input)return {cwd:(await sessionProject(p,data)).path};
    const cwd=await fs.realpath(localPath(input));
    if(!(await fs.stat(cwd)).isDirectory())throw bad('请指定主机会话原先的工作目录。');
    return {cwd};
  }
  const cols=new Set(db.prepare('PRAGMA table_info(turns)').all().map(c=>c.name));
  if(!cols.has('discussion'))db.exec('ALTER TABLE turns ADD COLUMN discussion TEXT');
  if(!cols.has('materials'))db.exec('ALTER TABLE turns ADD COLUMN materials TEXT');
  if(!cols.has('attachments'))db.exec('ALTER TABLE turns ADD COLUMN attachments TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS discussion_history ON turns(project,discussion,created)');
  const record=(project,id)=>{
    const row=db.prepare('SELECT * FROM discussions WHERE project=? AND id=?').get(project,id);
    if(!row)throw bad('找不到这篇论文的对话。',404);
    return row;
  };
  async function storedRoute(project,d){
    if(d.route)return JSON.parse(d.route);
    let route=await resolveRoute(project,{agent:d.agent});
    if(d.agent==='bridge' && d.thread){
      route=(await bridge.request(route,'check',{thread:d.thread,all:true})).route;
      db.prepare('UPDATE discussions SET route=? WHERE id=? AND route IS NULL').run(JSON.stringify(route),d.id);
    }
    d.route=JSON.stringify(route);return route;
  }
  function ensure(project,agent,thread,title,id=randomUUID(),time=Date.now(),route=null){
    if(thread){
      const prior=db.prepare('SELECT * FROM discussions WHERE project=? AND agent=? AND thread=?').get(project,agent,thread);
      if(prior){
        const old=prior.route?JSON.parse(prior.route):null;
        if(route && old){
          const same=agent==='bridge'?old.device===route.device && old.profile===route.profile && bridgeWorkspace(old)===bridgeWorkspace(route):old.cwd===route.cwd;
          if(!same)throw bad('该会话已映射到另一个工作区。',409);
        }
        if(route && (!old || (agent==='bridge' && route.cwd && !old.cwd))){
          db.prepare('UPDATE discussions SET route=? WHERE id=?').run(JSON.stringify(route),prior.id);return record(project,prior.id);
        }
        return prior;
      }
    }
    db.prepare('INSERT INTO discussions(id,project,agent,thread,title,created,updated,route) VALUES(?,?,?,?,?,?,?,?)')
      .run(id,project,agent,thread || null,title,time,time,route?JSON.stringify(route):null);
    return record(project,id);
  }
  db.exec('BEGIN IMMEDIATE');
  try{
    for(const turn of db.prepare('SELECT id,project,agent,thread,prompt,created FROM turns WHERE discussion IS NULL ORDER BY created').all()){
      const d=ensure(turn.project,turn.agent,turn.thread,turn.prompt.slice(0,80)||'论文讨论',undefined,turn.created);
      db.prepare('UPDATE turns SET discussion=? WHERE id=?').run(d.id,turn.id);
    }
    db.exec('COMMIT');
  }catch(err){db.exec('ROLLBACK');throw err;}
  const select=(p,id)=>db.prepare('INSERT INTO reading_choice VALUES(?,?) ON CONFLICT(project) DO UPDATE SET discussion=excluded.discussion').run(p,id);
  const menu=project=>{
    const activeSet=new Set(
      db.prepare("SELECT discussion FROM turns WHERE project=? AND status='running' AND discussion IS NOT NULL").all(project).map(r=>r.discussion)
    );
    return {
      ssh:/^ssh:\/\/[A-Za-z0-9_.-]+@[A-Za-z0-9.:-]+$/.test(process.env.PAPER_MOBILE_SSH_URL || '')?process.env.PAPER_MOBILE_SSH_URL:null,
      discussions:db.prepare('SELECT id,title,agent,thread,pinned,updated,route,model,effort FROM discussions WHERE project=? ORDER BY pinned DESC,updated DESC,id').all(project)
        .map(d=>({...d,running:activeSet.has(d.id)})),
      selected:db.prepare('SELECT discussion FROM reading_choice WHERE project=?').get(project)?.discussion || null,
    };
  };
  app.get(prefix+'/discussions',options,req=>menu(store.project(req.params.id).id));
  app.post(prefix+'/discussions/discover',options,async req=>{
    const p=store.project(req.params.id),b=req.body || {};
    if(!['codex','claude','bridge','agy'].includes(b.agent))throw bad('请选择会话来源。');
    if(b.agent==='bridge' && b.view==='workspaces')return bridge.request(await resolveRoute(p,{agent:'bridge'}),'workspaces');
    if(b.agent==='agy' && b.view==='workspaces')return {workspaces:agents.agy.workspaces((await sessionProject(p,data)).path)};
    const route=await resolveRoute(p,b);
    const allWorkspaces=b.agent==='bridge' && b.allWorkspaces===true && !b.cwd && !b.route;
    if(b.agent==='bridge' || b.agent==='agy'){
      if(b.cursor!==undefined && (typeof b.cursor!=='string' || b.cursor.length>60 || (!b.cwd && !b.route)))throw bad('请选择一个工作区后再翻页。');
      const page=b.agent==='agy'?agents.agy.page(route.cwd,b.cursor):await bridge.request(route,'list',{all:allWorkspaces,cursor:b.cursor});
      return {...page,route,allWorkspaces};
    }
    return {sessions:await agents.list({...p,path:route.cwd},b.agent),route,allWorkspaces};
  });
  app.post(prefix+'/discussions',options,async req=>{
    const p=store.project(req.params.id),b=req.body||{};
    if(!validId(b.id) || !['codex','claude','bridge','agy'].includes(b.agent) || typeof b.title!=='string' || !b.title.trim() || b.title.length>100)throw bad('请填写对话名称并选择助手。');
    if(b.thread!=null && !validId(b.thread))throw bad('无效的服务器会话。');
    if(b.agent==='agy' && b.thread)b.thread=b.thread.toLowerCase();
    const existing=db.prepare('SELECT * FROM discussions WHERE id=?').get(b.id);
    if(existing){
      if(existing.project!==p.id || existing.agent!==b.agent || (b.thread && existing.thread!==b.thread))throw bad('对话编号已被使用。',409);
      return existing;
    }
    if(b.agent==='bridge' && !b.thread)throw bad('请先选定已有的 Bridge 会话。');
    let route=await resolveRoute(p,b);
    if(b.thread){
      if(b.agent==='bridge')route=(await bridge.request(route,'check',{thread:b.thread,all:!b.cwd && !b.route})).route;
      else await agents.check({...p,path:route.cwd},b.agent,b.thread);
    }
    const row=ensure(p.id,b.agent,b.thread,b.title.trim(),b.id,Date.now(),route);
    select(p.id,row.id);return row;
  });
  app.post(prefix+'/discussions/:discussion/settings',options,req=>{
    const p=store.project(req.params.id),row=record(p.id,req.params.discussion),b=req.body || {};
    if(b.title!==undefined && (typeof b.title!=='string' || !b.title.trim() || b.title.length>100))throw bad('对话名称限 1 至 100 字。');
    if(b.pinned!==undefined && typeof b.pinned!=='boolean')throw bad('无效的固定状态。');
    if(b.title!==undefined || b.pinned!==undefined)db.prepare('UPDATE discussions SET title=?,pinned=? WHERE id=?')
      .run(b.title?.trim() ?? row.title,b.pinned===undefined?row.pinned:Number(b.pinned),row.id);
    if(b.select===true)select(p.id,row.id);
    return record(p.id,row.id);
  });
  app.get(prefix+'/discussions/:discussion/models',options,async req=>{
    const p=store.project(req.params.id),d=record(p.id,req.params.discussion);
    let route=null;
    if(d.agent==='bridge'){
      route=await storedRoute(p,d).catch(()=>resolveRoute(p,{agent:'bridge'}));
    }
    const catalog=await listAgentModels({agent:d.agent,route,agents,bridge,refresh:req.query?.refresh==='1'});
    let liveModel=null,liveTmux=false;
    if(d.thread && d.agent!=='bridge' && tmuxLive?.findLiveTmuxPane){
      const pane=await tmuxLive.findLiveTmuxPane({agent:d.agent,thread:d.thread}).catch(()=>null);
      if(pane){
        liveTmux=true;
        if(tmuxLive.captureTmuxPane){
          const tail=await tmuxLive.captureTmuxPane(pane,30).catch(()=>'');
          liveModel=parseLiveTmuxModel(tail,d.agent);
        }
      }
    }
    return {...catalog,currentModel:d.model || null,currentEffort:d.effort || null,liveModel,liveTmux};
  });
  async function applyModelUpdate(p,d,b){
    const hasModel='model' in b, hasEffort='effort' in b;
    if(!hasModel && !hasEffort)throw bad('请指定要切换的模型或推理深度。');
    const nextModel=hasModel?normalizeModel(b.model):(d.model || null);
    const nextEffort=hasEffort?normalizeEffort(b.effort):(d.effort || null);
    if(nextEffort==='none' && (d.agent==='bridge' || d.agent==='claude')){
      throw bad('Claude / Bridge 推理深度仅支持 low / medium / high / xhigh / max。');
    }
    db.prepare('UPDATE discussions SET model=?,effort=? WHERE id=?').run(nextModel,nextEffort,d.id);
    let appliedLive=false,liveModel=null,output='';
    if(d.thread && d.agent!=='bridge' && tmuxLive?.findLiveTmuxPane && tmuxLive?.runLiveTmuxCommand){
      const pane=await tmuxLive.findLiveTmuxPane({agent:d.agent,thread:d.thread}).catch(()=>null);
      if(pane){
        const outputs=[];
        let paneTail='';
        if(hasModel && nextModel){
          const res=await tmuxLive.runLiveTmuxCommand(pane,'/model '+nextModel,1300);
          appliedLive=true;
          if(res.output)outputs.push(res.output);
          paneTail=res.paneTail || '';
        }
        if(hasEffort && nextEffort && d.agent==='claude'){
          const res=await tmuxLive.runLiveTmuxCommand(pane,'/effort '+nextEffort,1100);
          appliedLive=true;
          if(res.output)outputs.push(res.output);
          paneTail=res.paneTail || paneTail;
        }
        output=outputs.join('\n').trim();
        if(paneTail)liveModel=parseLiveTmuxModel(paneTail,d.agent);
      }
    }
    return {discussion:record(p.id,d.id),appliedLive,liveModel,output};
  }
  app.post(prefix+'/discussions/:discussion/model',options,async req=>{
    const p=store.project(req.params.id),d=record(p.id,req.params.discussion);
    return applyModelUpdate(p,d,req.body || {});
  });
  app.post(prefix+'/discussions/:discussion/slash',options,async req=>{
    const p=store.project(req.params.id),d=record(p.id,req.params.discussion),b=req.body || {};
    let route=null;
    if(d.agent==='bridge'){
      route=await storedRoute(p,d).catch(()=>resolveRoute(p,{agent:'bridge'}));
    }else if(d.route){
      try{route=JSON.parse(d.route);}catch{route=null;}
    }
    return executeDiscussionSlash({
      command:b.command,
      discussion:d,
      route,
      agents,
      bridge,
      tmuxLive,
      applyModel:patch=>applyModelUpdate(p,record(p.id,d.id),patch),
    });
  });
  app.get(prefix+'/discussions/:discussion/tmux-screen',options,async req=>{
    const p=store.project(req.params.id),d=record(p.id,req.params.discussion);
    if(!d.thread || d.agent==='bridge' || !tmuxLive?.findLiveTmuxPane || !tmuxLive?.captureTmuxPane){
      return {alive:false,target:'',session:'',socketName:'',screen:'',busy:false,stage:'',capturedAt:Date.now()};
    }
    const pane=await tmuxLive.findLiveTmuxPane({agent:d.agent,thread:d.thread}).catch(()=>null);
    if(!pane){
      return {alive:false,target:'',session:'',socketName:'',screen:'',busy:false,stage:'',capturedAt:Date.now()};
    }
    const raw=await tmuxLive.captureTmuxPane(pane,100).catch(()=>'');
    const screen=stripAnsi(raw).replace(/\r\n/g,'\n').replace(/\r/g,'\n').trimEnd();
    const busyInfo=tmuxLive.detectLiveTmuxBusy
      ? await tmuxLive.detectLiveTmuxBusy({agent:d.agent,thread:d.thread,pane,agyDataDir:agents?.agy?.dataDir,paneTail:raw}).catch(()=>({busy:false,stage:''}))
      : {busy:false,stage:''};
    return {
      alive:true,
      target:pane.target,
      session:pane.session,
      socketName:pane.socketName,
      screen,
      busy:Boolean(busyInfo?.busy),
      stage:busyInfo?.stage || '',
      capturedAt:Date.now(),
    };
  });
  app.post(prefix+'/discussions/:discussion/tmux-interrupt',options,async req=>{
    const p=store.project(req.params.id),d=record(p.id,req.params.discussion);
    if(!d.thread || d.agent==='bridge' || !tmuxLive?.findLiveTmuxPane || !tmuxLive?.interruptTmuxPane){
      throw bad('当前对话未联动运行中的 tmux 终端。',409);
    }
    const pane=await tmuxLive.findLiveTmuxPane({agent:d.agent,thread:d.thread}).catch(()=>null);
    if(!pane)throw bad('未找到该对话正在运行的 tmux 终端。',409);
    await tmuxLive.interruptTmuxPane(pane);
    return {ok:true,target:pane.target};
  });
  app.post(prefix+'/discussions/:discussion/tmux-command',options,async req=>{
    const p=store.project(req.params.id),d=record(p.id,req.params.discussion),b=req.body || {};
    const cmd=typeof b.command==='string'?b.command.trim():'';
    if(!cmd || cmd.length>500 || /[\r\n\0]/.test(cmd))throw bad('请输入单行终端命令（最多 500 字）。');
    if(!d.thread || d.agent==='bridge' || !tmuxLive?.findLiveTmuxPane || !tmuxLive?.runLiveTmuxCommand){
      throw bad('当前对话未联动运行中的 tmux 终端。',409);
    }
    const pane=await tmuxLive.findLiveTmuxPane({agent:d.agent,thread:d.thread}).catch(()=>null);
    if(!pane)throw bad('未找到该对话正在运行的 tmux 终端。',409);
    const res=await tmuxLive.runLiveTmuxCommand(pane,cmd,1400);
    return {ok:true,target:pane.target,output:res.output,liveModel:parseLiveTmuxModel(res.paneTail,d.agent)};
  });
  app.post(prefix+'/discussions/:discussion/delete',options,req=>{
    const p=store.project(req.params.id),row=record(p.id,req.params.discussion);
    if(db.prepare("SELECT id FROM turns WHERE project=? AND discussion=? AND status='running'").get(p.id,row.id)){
      throw bad('这条对话正在等待回答，请先停止再移除。',409);
    }
    db.exec('BEGIN IMMEDIATE');
    try{
      db.prepare('DELETE FROM turns WHERE project=? AND discussion=?').run(p.id,row.id);
      db.prepare('DELETE FROM discussions WHERE project=? AND id=?').run(p.id,row.id);
      db.prepare('DELETE FROM reading_choice WHERE project=? AND discussion=?').run(p.id,row.id);
      db.exec('COMMIT');
    }catch(e){db.exec('ROLLBACK');throw e;}
    return {ok:true};
  });
  async function previewRoots(p,d){
    const origin=await sessionProject(p,data).catch(()=>p);
    let route=null;
    try{route=d.route?JSON.parse(d.route):null;}catch{route=null;}
    const agyBase=agents?.agy?.dataDir || path.join(os.homedir(),'.gemini','antigravity-cli');
    const brainRoot=path.join(agyBase,'brain');
    const threadBrain=d.thread && validId(d.thread)?path.join(brainRoot,d.thread.toLowerCase()):null;
    return normalizeRoots([route?.cwd,p.path,origin?.path,projectUploadsDir(data,p.id),threadBrain,brainRoot]);
  }
  if(!app.hasContentTypeParser('application/octet-stream')){
    app.addContentTypeParser('application/octet-stream',{parseAs:'buffer'},(_req,body,done)=>done(null,body));
  }
  app.post(prefix+'/discussions/:discussion/uploads',{...options,bodyLimit:MAX_UPLOAD_BYTES+1024*1024},async req=>{
    const p=store.project(req.params.id);
    record(p.id,req.params.discussion);
    return saveChatUpload(data,p.id,req.body,req.headers['x-file-name'],req.headers['x-file-type']);
  });
  app.get(prefix+'/discussions/:discussion/file-preview',options,async req=>{
    const p=store.project(req.params.id),d=record(p.id,req.params.discussion);
    const roots=await previewRoots(p,d);
    const q=req.query || {};
    const num=v=>typeof v==='string' && /^\d+$/.test(v)?Number(v):undefined;
    return readCodePreview(q.path,roots,{line:num(q.line),endLine:num(q.endLine),startLine:num(q.start),maxLines:num(q.maxLines)});
  });
  app.get(prefix+'/discussions/:discussion/file-pdf',options,async (req,reply)=>{
    const p=store.project(req.params.id),d=record(p.id,req.params.discussion);
    const roots=await previewRoots(p,d);
    const info=await resolveScopedPdf(req.query?.path,roots);
    const safeName=encodeURIComponent(info.basename).replace(/'/g,'%27');
    return reply.type('application/pdf')
      .header('Content-Disposition',`inline; filename="preview.pdf"; filename*=UTF-8''${safeName}`)
      .header('Cache-Control','private, no-store')
      .header('Content-Security-Policy',"default-src 'none'; sandbox")
      .send(createReadStream(info.realPath));
  });
  app.get(prefix+'/discussions/:discussion/file-media-info',options,async req=>{
    const p=store.project(req.params.id),d=record(p.id,req.params.discussion);
    const roots=await previewRoots(p,d);
    const info=await resolveScopedMedia(req.query?.path,roots);
    const pages=info.kind==='pdf'?await pdfPageCount(info.realPath,info.size,info.mtimeMs):1;
    return {kind:info.kind,mime:info.mime,basename:info.basename,relativePath:info.relativePath,size:info.size,pages};
  });
  app.get(prefix+'/discussions/:discussion/file-image',options,async (req,reply)=>{
    const p=store.project(req.params.id),d=record(p.id,req.params.discussion);
    const roots=await previewRoots(p,d);
    const info=await resolveScopedMedia(req.query?.path,roots);
    const q=req.query || {};
    const num=v=>typeof v==='string' && /^\d+$/.test(v)?Number(v):undefined;
    const page=info.kind==='pdf'?Math.max(1,Math.min(200,num(q.page) || 1)):1;
    const scale=info.kind==='pdf'?Math.max(400,Math.min(2400,num(q.scale) || 1200)):0;
    const tag=`"${info.size}-${Math.trunc(info.mtimeMs)}-${info.kind==='pdf'?`${page}-${scale}`:'raw'}"`;
    reply.header('ETag',tag)
      .header('Cache-Control','private, no-cache')
      .header('X-Content-Type-Options','nosniff')
      .header('Content-Security-Policy',"default-src 'none'; sandbox");
    if(req.headers['if-none-match']===tag)return reply.code(304).send();
    if(info.kind!=='pdf')return reply.type(info.mime).send(createReadStream(info.realPath));
    const png=await renderPdfPagePng(info.realPath,info.size,info.mtimeMs,{page,scale});
    return reply.type('image/png').send(png);
  });
  app.get(prefix+'/discussions/:discussion/messages',options,async req=>{
    const p=store.project(req.params.id),d=record(p.id,req.params.discussion);
    const limit=Math.min(256,Math.max(16,Number(req.query?.limit) || 32));
    let native=[],warning='',live=false,liveTmux=null,liveModel=null,terminal=null,activeWorkspace=null,nativeHasMore=false;
    let tmuxPane=null,paneTail='';
    if(d.thread){
      try{
        const route=await storedRoute(p,d);
        if(d.agent==='bridge'){
          const result=await bridge.request(route,'history',{thread:d.thread,limit:limit+1});live=result.live;terminal=result.terminal;activeWorkspace=result.current;
          native=result.messages.map(m=>({...m,text:m.role==='user'?displayPrompt(m.text):m.text}));
        }else{
          const host={...p,path:route.cwd};
          tmuxPane=tmuxLive?.findLiveTmuxPane?await tmuxLive.findLiveTmuxPane({agent:d.agent,thread:d.thread}).catch(()=>null):null;
          if(tmuxPane){
            live=true;
            liveTmux={target:tmuxPane.target,session:tmuxPane.session,socketName:tmuxPane.socketName,paneId:tmuxPane.paneId};
            if(tmuxLive.captureTmuxPane){
              paneTail=await tmuxLive.captureTmuxPane(tmuxPane,40).catch(()=>'');
              liveModel=parseLiveTmuxModel(paneTail,d.agent);
            }
          }else if(d.agent==='agy'){
            try{live=await agents.agy.isOpen(d.thread);}catch(error){live=true;warning=error.message;}
          }
          native=await agents.history(host,d.agent,d.thread,limit+1);
          if(!live && d.agent==='claude' && agents.localClaudeOpen)live=await agents.localClaudeOpen(host,d.thread);
        }
        if(native.length>limit){nativeHasMore=true;native=native.slice(-limit);}
      }
      catch(e){warning=e.message;}
    }
    const localLimit=Math.max(60,limit);
    const fetched=db.prepare('SELECT id,prompt,materials,attachments,status,answer,error,created FROM turns WHERE project=? AND discussion=? ORDER BY created DESC,rowid DESC LIMIT ?').all(p.id,d.id,localLimit+1);
    const localHasMore=fetched.length>localLimit;
    const rows=(localHasMore?fetched.slice(0,localLimit):fetched).reverse();
    const runningRow=rows.find(j=>j.status==='running') || null;
    const latestRowId=rows.at(-1)?.id || null;
    const local=[];
    const localUserIdxByTurn=new Map();
    for(const j of rows){
      const isWatchOnly=!String(j.prompt || '').trim();
      if(!isWatchOnly){
        localUserIdxByTurn.set(j.id,local.length);
        local.push({
          role:'user',
          text:j.prompt,
          materials:j.materials===null?null:JSON.parse(j.materials),
          attachments:j.attachments?JSON.parse(j.attachments):null,
          turn:j.id,
        });
      }
      if(j.answer){
        if(!isWatchOnly)local.push({role:'assistant',text:j.answer,turn:j.id});
      }else if(j.status==='failed' || j.status==='stopped'){
        const recoverable=isReconnectableTmuxError(j.error);
        local.push({
          role:'status',
          text:j.error || '问答已停止。',
          turn:j.id,
          recoverable,
        });
      }
    }
    // Normalize native user messages that contain an uploaded-files footer so they render cleanly.
    const parsedNative=native.map(m=>{
      if(m.role!=='user' || !m.text)return m;
      const parsed=extractUploadedAttachmentsFromText(m.text);
      if(!parsed.attachments.length)return m;
      return {...m,text:parsed.text,attachments:parsed.attachments};
    });
    // Match backwards so repeated questions attach to the right quotations.
    const matchedNativeByLocal=new Map();
    let cursor=local.length-1,last=-1;
    for(let i=parsedNative.length-1;i>=0;i--){
      const m=parsedNative[i];let j=cursor;
      while(j>=0 && (local[j].role!==m.role || local[j].text!==m.text))j--;
      if(j<0)continue;
      const keepAttachments=m.attachments?.length && !local[j].attachments?.length?m.attachments:local[j].attachments;
      Object.assign(m,local[j],keepAttachments?{attachments:keepAttachments}:{});
      matchedNativeByLocal.set(j,i);
      last=Math.max(last,j);cursor=j-1;
    }
    const unrecorded=new Set(rows.filter(r=>r.status!=='done').map(r=>r.id));
    const rawTail=last>=0?local.slice(last+1):local.filter(m=>unrecorded.has(m.turn) || m.role==='status');
    const cleanStatus=list=>list.filter(m=>{
      if(m.role!=='status')return true;
      if(runningRow && m.recoverable)return false;
      const uIdx=localUserIdxByTurn.get(m.turn);
      if(uIdx===undefined){
        if(m.turn!==latestRowId)return false;
      }else if(matchedNativeByLocal.has(uIdx)){
        const ni=matchedNativeByLocal.get(uIdx);
        if(parsedNative.slice(ni+1).some(x=>x.role==='assistant'))return false;
      }
      return true;
    }).map(m=>m.role==='status'?{
      role:'status',
      text:m.text,
      turn:m.turn,
      canReconnect:Boolean(liveTmux && !runningRow && m.recoverable),
    }:m);
    const messages=parsedNative.length?[...parsedNative,...cleanStatus(rawTail)]:cleanStatus(local);
    const progress=runningRow?liveProgress?.(runningRow.id) || {startedAt:runningRow.created,elapsedMs:Math.max(0,Date.now()-runningRow.created),stage:'正在等待回答…',preview:''}:null;
    let tmuxBusy=null;
    if(tmuxPane && !runningRow && tmuxLive?.detectLiveTmuxBusy){
      const detected=await tmuxLive.detectLiveTmuxBusy({
        agent:d.agent,
        thread:d.thread,
        pane:tmuxPane,
        agyDataDir:agents?.agy?.dataDir,
        paneTail,
        lastNativeRole:parsedNative.at(-1)?.role || '',
      }).catch(()=>null);
      if(detected?.busy)tmuxBusy={busy:true,stage:detected.stage || '终端正在处理中…',preview:detected.preview || ''};
    }
    return {discussion:d,messages,live,liveTmux,liveModel,tmuxBusy,terminal,activeWorkspace,running:runningRow?.id || null,progress,hasMore:nativeHasMore || localHasMore,limit,warning:warning && !local.length?warning:''};
  });
  return {record,ensure,storedRoute};
}
