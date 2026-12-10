import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFile } from 'papilot/src/server/manuscript-source.ts';
import { Assistants, makePrompt } from './assistants.mjs';
import { sessionProject } from './projects.mjs';
import { bridgeRequest, bridgeRoute } from './bridge.mjs';

import { bad, discussions, contextItems, validId } from './discussions.mjs';
import { captureTmuxPane, detectLiveTmuxBusy, findLiveTmuxPane, interruptTmuxPane, runLiveTmuxCommand, runLiveTmuxTurn } from './tmux-live.mjs';
import { formatAttachmentsForPrompt, validateTurnAttachments } from './uploads.mjs';
const defaultTmuxLive = { findLiveTmuxPane, runLiveTmuxTurn, captureTmuxPane, runLiveTmuxCommand, detectLiveTmuxBusy, interruptTmuxPane };
const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fields = 'id,project,agent,thread,prompt,file,status,answer,error,created,updated';

export function registerReading(app, store, data, agents = new Assistants(), bridge = {route:bridgeRoute,request:bridgeRequest}, tmuxLive = defaultTmuxLive) {
  const db = new DatabaseSync(path.join(data, 'reading.sqlite'));
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS turns (id TEXT PRIMARY KEY, project TEXT, agent TEXT, thread TEXT, prompt TEXT, file TEXT, status TEXT, answer TEXT, error TEXT, created INTEGER, updated INTEGER, fingerprint TEXT); CREATE INDEX IF NOT EXISTS thread_history ON turns(project,agent,thread,created)");
  db.prepare("UPDATE turns SET status='failed',error='服务已重启。可以在原会话中继续。' WHERE status='running'").run();
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS one_native_turn ON turns(agent,thread) WHERE thread IS NOT NULL AND status='running'");
  const columns=new Set(db.prepare('PRAGMA table_info(turns)').all().map(c=>c.name));
  if(!columns.has('source_revision'))db.exec('ALTER TABLE turns ADD COLUMN source_revision TEXT');
  if(!columns.has('source_start'))db.exec('ALTER TABLE turns ADD COLUMN source_start INTEGER');
  db.exec('CREATE INDEX IF NOT EXISTS paragraph_revisions ON turns(project,file,source_revision,source_start,created DESC) WHERE source_revision IS NOT NULL');
  const active = new Map();
  const progressMap = new Map();
  const liveProgress = id => {
    const p = progressMap.get(id);
    return p ? { startedAt: p.startedAt, elapsedMs: Math.max(0, Date.now() - p.startedAt), stage: p.stage, preview: p.preview } : null;
  };
  const get = id => db.prepare('SELECT ' + fields + ' FROM turns WHERE id=?').get(id);
  const localThreads = (project, agent) => db.prepare('SELECT thread AS id,MAX(updated) AS updated FROM turns WHERE project=? AND agent=? AND thread IS NOT NULL GROUP BY thread ORDER BY updated DESC LIMIT 60').all(project, agent);
  const projectRoute = { config: { resource: { project: 'id' } } };
  const prefix = '/api/mobile/projects/:id';
  const shelf=discussions(db,app,store,data,agents,projectRoute,prefix,bridge,liveProgress,tmuxLive);
  function provider(name) {
    if (!['codex', 'claude', 'agy'].includes(name)) throw bad('请选择 Codex、Claude Code 或 AGY。');
    return name;
  }

  app.get(prefix + '/sessions', projectRoute, async req => {
    const project = store.project(req.params.id), agent = provider(req.query.agent);
    const known = localThreads(project.id, agent);
    let external = [], warning = '';
    try { external = await agents.list(await sessionProject(project,data), agent); } catch (error) { warning = error.message; }
    const latest=db.prepare("SELECT error FROM turns WHERE agent=? AND status IN ('done','failed') ORDER BY updated DESC LIMIT 1").get(agent);
    if (/401|invalid token/i.test(latest?.error || '')) warning='该助手上次调用返回 401，请检查服务器上的登录或模型网关配置。';
    const items = new Map(external.map(s => [s.id, s]));
    for (const s of known) {
      const turn = db.prepare('SELECT prompt FROM turns WHERE project=? AND agent=? AND thread=? ORDER BY created LIMIT 1').get(project.id, agent, s.id);
      const entry = items.get(s.id);
      if (!entry || entry.title.startsWith('你是论文')) items.set(s.id, { ...s, title: turn.prompt.slice(0, 70) });
    }
    return { sessions: [...items.values()].sort((a, b) => b.updated - a.updated), warning };
  });

  app.get(prefix + '/history', projectRoute, async req => {
    const project = store.project(req.params.id), agent = provider(req.query.agent), thread = String(req.query.thread || '');
    try { return { messages: await agents.history(await sessionProject(project,data), agent, thread) }; }
    catch (error) {
      const local = db.prepare('SELECT prompt,answer FROM turns WHERE project=? AND agent=? AND thread=? ORDER BY created').all(project.id, agent, thread);
      if (!local.length) throw error;
      return { messages: local.flatMap(j => [{ role: 'user', text: j.prompt }, ...(j.answer ? [{ role: 'assistant', text: j.answer }] : [])]) };
    }
  });

  app.get(prefix + '/turns/:turn', projectRoute, req => {
    const job = get(req.params.turn);
    if (!job || job.project !== req.params.id) throw bad('未找到这次问答。', 404);
    const p = job.status === 'running' ? liveProgress(job.id) || { startedAt: job.created, elapsedMs: Math.max(0, Date.now() - job.created), stage: '正在等待回答…', preview: '' } : null;
    return p ? { ...job, progress: p } : job;
  });

  const latestRevision=db.prepare('SELECT '+fields+' FROM turns WHERE project=? AND file=? AND source_revision=? AND source_start=? ORDER BY created DESC,rowid DESC LIMIT 1');
  app.get(prefix+'/agy-revision',projectRoute,req=>{
    const p=store.project(req.params.id),{file,revision,start}=req.query;
    if(typeof file!=='string' || typeof revision!=='string' || !/^\d+$/.test(start))throw bad('请指定论文段落。');
    return {proposal:latestRevision.get(p.id,file,revision,Number(start)) || null};
  });

  app.post(prefix + '/turns/:turn/stop', projectRoute, req => {
    const job = get(req.params.turn);
    if (!job || job.project !== req.params.id) throw bad('未找到这次问答。', 404);
    active.get(job.id)?.abort();
    return { ok: true };
  });

  app.post(prefix + '/discussions/:discussion/reconnect', projectRoute, async req => {
    const project = store.project(req.params.id);
    const discussion = shelf.record(project.id, req.params.discussion);
    const agent = discussion.agent, nativeThread = discussion.thread;
    const existing = db.prepare("SELECT id,project,discussion FROM turns WHERE status='running' AND ((project=? AND discussion=?) OR (agent=? AND thread=?))").get(project.id, discussion.id, agent, nativeThread);
    if (existing) {
      if (existing.project === project.id && existing.discussion === discussion.id) {
        const row = get(existing.id);
        return { ...row, progress: liveProgress(existing.id) || { startedAt: row.created, elapsedMs: Math.max(0, Date.now() - row.created), stage: '正在等待终端回复…', preview: '' }, reattached: true };
      }
      throw bad('原会话已在另一条对话中跟踪。', 409);
    }
    if (!nativeThread || agent === 'bridge' || !tmuxLive?.findLiveTmuxPane || !tmuxLive?.runLiveTmuxTurn) {
      throw bad('当前对话未联动运行中的 tmux 终端，无法重新连接跟踪。', 409);
    }
    const liveTmuxPane = await tmuxLive.findLiveTmuxPane({ agent, thread: nativeThread }).catch(() => null);
    if (!liveTmuxPane) {
      throw bad('未找到该对话正在运行的 tmux 终端，请先确认后台终端仍在运行。', 409);
    }
    const route = discussion.route ? await shelf.storedRoute(project, discussion).catch(() => null) : null;
    const talkRoot = route?.cwd ? { ...project, path: route.cwd } : await sessionProject(project, data);
    const now = Date.now();
    const latest = db.prepare('SELECT id,prompt,status,answer,error,created FROM turns WHERE project=? AND discussion=? ORDER BY created DESC,rowid DESC LIMIT 1').get(project.id, discussion.id);
    let turnId, expectedPrompt = '';
    if (latest && latest.status !== 'done' && latest.status !== 'running' && !latest.answer) {
      turnId = latest.id;
      expectedPrompt = String(latest.prompt || '').trim();
      db.prepare("UPDATE turns SET status='running',error=NULL,updated=? WHERE id=?").run(now, turnId);
    } else {
      turnId = randomUUID();
      const sig = fingerprint(['reconnect', project.id, discussion.id, now, turnId]);
      db.prepare("INSERT INTO turns(id,project,agent,thread,discussion,materials,attachments,prompt,file,status,created,updated,fingerprint) VALUES(?,?,?,?,?,NULL,NULL,'','__watch__','running',?,?,?)")
        .run(turnId, project.id, agent, nativeThread, discussion.id, now, now, sig);
    }
    db.prepare('UPDATE discussions SET updated=? WHERE id=?').run(now, discussion.id);
    const controller = new AbortController();
    active.set(turnId, controller);
    const state = { startedAt: now, stage: `已重新连接终端（${liveTmuxPane.target}），继续跟踪…`, preview: '' };
    progressMap.set(turnId, state);
    const onProgress = update => {
      if (!update) return;
      if (typeof update.stage === 'string' && update.stage) state.stage = update.stage;
      if (typeof update.preview === 'string') state.preview = update.preview;
    };
    const answerRequest = tmuxLive.runLiveTmuxTurn({
      agent,
      thread: nativeThread,
      host: talkRoot,
      agents,
      pane: liveTmuxPane,
      prompt: '',
      materials: null,
      attachmentsBlock: '',
      resumeOnly: true,
      expectedPrompt,
      signal: controller.signal,
      onProgress,
    });
    void answerRequest.then(answer => {
      db.prepare("UPDATE turns SET status='done',answer=?,error=NULL,updated=? WHERE id=?").run(answer, Date.now(), turnId);
    }, error => {
      db.prepare('UPDATE turns SET status=?,error=?,updated=? WHERE id=?').run(
        controller.signal.aborted ? 'stopped' : 'failed',
        controller.signal.aborted ? '已停止这一轮。' : String(error?.message || error).slice(0, 1600),
        Date.now(),
        turnId,
      );
    }).finally(() => { active.delete(turnId); progressMap.delete(turnId); });
    return { ...get(turnId), progress: liveProgress(turnId), reattached: true };
  });

  app.post(prefix + '/turns', projectRoute, async req => {
    const project = store.project(req.params.id), b = req.body || {};
    const explicit=b.discussion!==undefined;
    let discussion=explicit?shelf.record(project.id,b.discussion):null;
    const agent=discussion?.agent || provider(b.agent), thread=discussion?.thread || (explicit?null:b.thread) || null;
    if (!validId(b.id)) throw bad('无效的请求编号。');
    const attachments=explicit?await validateTurnAttachments(b.attachments,data,project.id):[];
    const rawPrompt=typeof b.prompt==='string'?b.prompt.trim():'';
    const promptText=rawPrompt || (explicit && attachments.length?'请查看我上传的文件。':'');
    if (!promptText || (typeof b.prompt==='string' && b.prompt.length > 8000)) throw bad('请输入最多 8,000 字的问题。');
    if (thread && !validId(thread)) throw bad('无效的会话编号。');
    if (b.evidence !== undefined && (typeof b.evidence !== 'string' || b.evidence.length > 12000)) throw bad('引用材料过长。');
    const materials=explicit?contextItems(b.materials):null;
    const writable=Boolean(explicit && b.writable===true);
    const model=discussion?.model || null;
    const effort=discussion?.effort || null;
    const revision=!explicit && agent==='agy' && b.purpose==='revision';
    const signature = fingerprint(explicit?[project.id,discussion.id,promptText,materials,...(attachments.length?[attachments.map(a=>a.path)]:[]),...(writable?['writable']:[]),...(model?['model:'+model]:[]),...(effort?['effort:'+effort]:[])]:[project.id, agent, thread, b.file, b.revision, b.start, b.end, promptText, b.evidence,...(revision?['revision']:[])]);
    function existing() {
      const prev = db.prepare('SELECT fingerprint FROM turns WHERE id=?').get(b.id);
      if (prev && prev.fingerprint !== signature) throw bad('这个请求编号已经使用。', 409);
      return prev ? get(b.id) : null;
    }
    const prev = existing();
    if (prev) return prev;
    const route=discussion && (discussion.route || agent==='bridge')?await shelf.storedRoute(project,discussion):null;
    const [source,talkRoot]=await Promise.all([explicit?null:readFile(project.path,b.file),route?{...project,path:route.cwd}:sessionProject(project,data)]);
    if(!explicit){
      if (b.revision !== source.revision) throw bad('原文已更新。请刷新该段后重试。', 409);
      if (![b.start,b.end].every(Number.isInteger) || b.start < 0 || b.end <= b.start || b.end > source.text.length || b.end-b.start > 32000) throw bad('请选择一段正文。');
    }
    const liveTmuxPane=explicit && thread && agent!=='bridge' && tmuxLive?.findLiveTmuxPane
      ? await tmuxLive.findLiveTmuxPane({agent,thread}).catch(()=>null) : null;
    if(agent==='bridge'){
      const checked=await bridge.request(route,'check',{thread});
      if(checked.live)throw bad('原会话正由主机终端使用，可复制问题和摘录到原终端。',409);
      if(writable && checked.current===false)throw bad('当前主机 Bridge 工作区已切到别的目录，无法在「可改文件」模式下操作文件。请先切回原目录，或切回「只读讨论」。',409);
    }
    if(!liveTmuxPane && agent==='agy' && thread && await agents.agy.isOpen(thread))throw bad('AGY 原会话正由普通终端占用。把它放到 tmux 或 WorkDeck 里运行，或在原终端退出后点「刷新记录」即可直接发送。',409);
    if(!liveTmuxPane && agent==='claude' && thread && agents.localClaudeOpen && await agents.localClaudeOpen(talkRoot,thread))throw bad('Claude Code 原会话正由普通终端占用。把它放到 tmux 或 WorkDeck 里运行，或在原终端退出后点「刷新记录」即可直接发送。',409);
    const concurrent=existing();if(concurrent)return concurrent;
    if(revision && latestRevision.get(project.id,b.file,b.revision,b.start)?.status==='running')throw bad('这一段已有 AGY 改稿正在生成。',409);
    if(!discussion)discussion=shelf.ensure(project.id,agent,thread,promptText.slice(0,80),undefined,Date.now(),agent==='agy'?{cwd:talkRoot.path}:null);
    else discussion=shelf.record(project.id,discussion.id);
    const nativeThread=discussion.thread;
    if(db.prepare("SELECT id FROM turns WHERE status='running' AND ((project=? AND discussion=?) OR (agent=? AND thread=?))").get(project.id,discussion.id,agent,nativeThread))throw bad('这个对话还有一个问题正在回答。',409);
    const now=Date.now();
    db.prepare("INSERT INTO turns(id,project,agent,thread,discussion,materials,attachments,prompt,file,status,created,updated,fingerprint,source_revision,source_start) VALUES(?,?,?,?,?,?,?,?,?,'running',?,?,?,?,?)")
      .run(b.id,project.id,agent,nativeThread,discussion.id,explicit?JSON.stringify(materials):null,attachments.length?JSON.stringify(attachments):null,promptText,explicit?(materials[0]?.file || attachments[0]?.name || ''):b.file,now,now,signature,revision?b.revision:null,revision?b.start:null);
    db.prepare('UPDATE discussions SET updated=? WHERE id=?').run(now,discussion.id);
    const controller = new AbortController();
    active.set(b.id, controller);
    const state = { startedAt: now, stage: liveTmuxPane ? `已发送到终端（${liveTmuxPane.target}）…` : agent === 'bridge' ? (writable ? '控制端正在处理（可改文件）…' : '控制端正在思考…') : writable ? '正在处理（允许工具/改文件）…' : '正在思考…', preview: '' };
    progressMap.set(b.id, state);
    const onProgress = update => {
      if (!update) return;
      if (typeof update.stage === 'string' && update.stage) state.stage = update.stage;
      if (typeof update.preview === 'string') state.preview = update.preview;
    };
    const attachmentsBlock=attachments.length
      ? await formatAttachmentsForPrompt(attachments,{inlineText:!liveTmuxPane && (!writable || agent==='bridge')})
      : '';
    const job=explicit?{agent,thread:nativeThread,prompt:promptText,materials,attachmentsBlock,writable,model,effort}:
      {...b,agent,thread:nativeThread,prompt:promptText,original:source.text.slice(b.start,b.end)};
    const recordThread=id=>{
      db.exec('BEGIN IMMEDIATE');
      try{
        db.prepare('UPDATE discussions SET thread=?,updated=? WHERE id=?').run(id,Date.now(),discussion.id);
        db.prepare('UPDATE turns SET thread=?,updated=? WHERE id=?').run(id,Date.now(),b.id);
        db.exec('COMMIT');
      }catch(e){db.exec('ROLLBACK');throw e;}
    };
    const prompt=makePrompt(job,source?.text);
    const answerRequest=liveTmuxPane
      ? tmuxLive.runLiveTmuxTurn({agent,thread:nativeThread,host:talkRoot,agents,pane:liveTmuxPane,prompt:promptText,materials,attachmentsBlock,signal:controller.signal,onProgress})
      : agent==='bridge'?bridge.request(route,'run',{thread:nativeThread,prompt,signal:controller.signal,writable,model,effort}).then(r=>r.answer):
        agents.run(talkRoot,job,prompt,controller.signal,recordThread,onProgress);
    void answerRequest.then(answer => {
      db.prepare("UPDATE turns SET status='done',answer=?,updated=? WHERE id=?").run(answer, Date.now(), b.id);
    }, error => {
      db.prepare('UPDATE turns SET status=?,error=?,updated=? WHERE id=?').run(controller.signal.aborted ? 'stopped' : 'failed',
        controller.signal.aborted ? '已停止这一轮。' : String(error.message).slice(0, 1600), Date.now(), b.id);
    }).finally(() => { active.delete(b.id); progressMap.delete(b.id); });
    return { ...get(b.id), progress: liveProgress(b.id) };
  });

  return async () => {
    for (const controller of active.values()) controller.abort();
    agents.close();
    while (active.size) await new Promise(resolve => setTimeout(resolve, 20));
    db.close();
  };
}
