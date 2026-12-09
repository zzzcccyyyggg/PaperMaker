import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const permissions = {deny:['read_file(*)','write_file(*)','command(*)','read_url(*)','execute_url(*)','mcp(*)']};
const missing = '在本机 AGY 的工作区索引中找不到这条对话。';

function workspace(uris) {
  let folders;
  try { folders = JSON.parse(uris); } catch { return null; }
  if (!Array.isArray(folders)) return null;
  for (const uri of folders) {
    if (typeof uri !== 'string' || !uri.startsWith('file://')) continue;
    try { return path.resolve(fileURLToPath(uri)); } catch { /* Skip non-local URIs. */ }
  }
  return null;
}

function message(line) {
  let row;
  try { row = JSON.parse(line); } catch { return null; }
  if (row?.status !== 'DONE' || typeof row.content !== 'string' || !row.content.trim()) return null;
  if (row.source === 'MODEL' && row.type === 'PLANNER_RESPONSE') return {role:'assistant',text:row.content};
  if (row.source !== 'USER_EXPLICIT' || row.type !== 'USER_INPUT') return null;
  const user = /^\s*<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>(?:\s*<ADDITIONAL_METADATA>[\s\S]*|\s*)$/.exec(row.content);
  return {role:'user',text:(user ? user[1] : row.content).trim()};
}

function cliError(detail) {
  if (/authenticat|sign.in|log.in|unauthori[sz]ed|\b401\b/i.test(detail)) return 'AGY 登录已失效，请在主机运行 agy 登录后重试。';
  if (/quota|capacity|resource.exhausted|rate.limit|\b429\b/i.test(detail)) return 'AGY 当前模型额度或容量暂时不足，请稍后重试，或在主机切换 AGY 模型。';
  if (/already (?:open|active|running)|in use|locked by/i.test(detail)) return '这条 AGY 对话正在主机终端使用。';
  if (/connect|unavailable|deadline|timeout|network|dial tcp|\b50[234]\b/i.test(detail)) return 'AGY 暂时无法连接模型服务，请稍后重试。';
  return '本机 AGY 未完成这次回答，请在主机查看其登录和模型状态。';
}

export class Agy {
  constructor({bin, dataDir} = {}) {
    const local = path.join(os.homedir(),'.local/bin/agy');
    this.bin = bin || process.env.PAPER_MOBILE_AGY_BIN || (existsSync(local) ? local : 'agy');
    this.dataDir = dataDir || path.join(os.homedir(),'.gemini/antigravity-cli');
  }

  // The CLI's summary index is independent of the open conversation's writer lock.
  rows({cwd, thread} = {}) {
    const file = path.join(this.dataDir,'conversation_summaries.db');
    if (!existsSync(file)) return [];
    const db = new DatabaseSync(file,{readOnly:true});
    try {
      db.function('paper_cwd',{deterministic:true},workspace);
      const title = cwd ? ",substr(coalesce(nullif(title,''),nullif(preview,''),'AGY 对话'),1,100) AS label" : '';
      const filter = thread ? ' WHERE conversation_id=? COLLATE NOCASE' : cwd ? ' WHERE paper_cwd(workspace_uris)=?' : '';
      const query = db.prepare('SELECT conversation_id,paper_cwd(workspace_uris) AS cwd,last_modified_time'+title+' FROM conversation_summaries'+filter);
      return query.all(...(thread || cwd ? [thread || cwd] : [])).flatMap(row => {
        if (!row.cwd || !uuid.test(row.conversation_id)) return [];
        return [{id:row.conversation_id,cwd:row.cwd,updated:Date.parse(row.last_modified_time) || 0,
          ...(cwd ? {title:row.label} : {})}];
      });
    } catch {
      throw new Error('暂时无法读取 AGY 的本机会话索引。');
    } finally { db.close(); }
  }

  workspaces(paperDir) {
    const groups = new Map();
    for (const {cwd,updated} of this.rows()) {
      const folder = groups.get(cwd) || {route:{cwd},current:cwd===paperDir,count:0,updated:0};
      folder.count++;
      folder.updated = Math.max(folder.updated,updated);
      groups.set(cwd,folder);
    }
    return [...groups.values()].sort((a,b)=>Number(b.current)-Number(a.current) || b.updated-a.updated || a.route.cwd.localeCompare(b.route.cwd));
  }

  page(cwd, cursor) {
    let rows = this.rows({cwd});
    rows.sort((a,b)=>b.updated-a.updated || b.id.localeCompare(a.id));
    if (cursor) {
      const [stamp,id,...extra] = cursor.split(':');
      if (!/^\d{1,16}$/.test(stamp) || !uuid.test(id) || extra.length) throw new Error('无效的 AGY 会话分页位置。');
      const time = Number(stamp);
      rows = rows.filter(r=>r.updated<time || (r.updated===time && r.id.localeCompare(id)<0));
    }
    const size = cursor === undefined ? 60 : 20;
    const sessions = rows.slice(0,size).map(({id,title,updated})=>({id,title,updated}));
    const last = sessions.at(-1);
    return {sessions,nextCursor:rows.length>size ? last.updated+':'+last.id : null};
  }

  locate(thread) {
    if (!uuid.test(thread)) throw new Error('无效的 AGY 会话 ID。');
    const row = this.rows({thread})[0];
    if (!row) throw new Error(missing);
    return row.cwd;
  }

  async isOpen(thread) {
    if (!uuid.test(thread)) throw new Error('无效的 AGY 会话 ID。');
    let output;
    try {
      ({stdout:output} = await exec(this.bin,['conversations','list','--limit','0','--sort','age'],{timeout:12000,maxBuffer:16*1024*1024,env:{...process.env,NO_COLOR:'1'}}));
    } catch { throw new Error('无法确认 AGY 会话是否由原终端占用，请刷新后再试。'); }
    for (const line of output.split('\n')) {
      const m = /^\s*([a-f\d-]{36})\s+\S+\s+(?:[a-z]+\s+)?\d{4}-\d\d-\d\d\s+\d\d:\d\d\s+(active|idle)\b/i.exec(line);
      if (m && m[1].toLowerCase()===thread.toLowerCase()) return m[2].toLowerCase()==='active';
    }
    throw new Error('AGY 尚未报告这条会话的占用状态，请刷新后再试。');
  }

  async history(thread, limit = 32) {
    if (!uuid.test(thread)) throw new Error('无效的 AGY 会话 ID。');
    const cap = Math.min(257, Math.max(1, Number(limit) || 32));
    const root = await fs.realpath(this.dataDir);
    const folder = path.join(root,'brain',thread.toLowerCase(),'.system_generated','logs');
    for (const name of ['transcript_full.jsonl','transcript.jsonl']) {
      const file = path.join(folder,name);
      if (await fs.realpath(file).catch(()=>null)!==file) continue;
      const handle = await fs.open(file,'r');
      try {
        // Scan backwards so a long-lived terminal only costs the most recent turns.
        let end = (await handle.stat()).size, carry = Buffer.alloc(0), skip = false;
        const messages = [];
        while (end>0 && messages.length<cap) {
          const start = Math.max(0,end-128*1024), block = Buffer.alloc(end-start);
          const {bytesRead} = await handle.read(block,0,block.length,start);
          const data = Buffer.concat([block.subarray(0,bytesRead),carry]);
          let right = data.length;
          while (right>0 && messages.length<cap) {
            const nl = data.lastIndexOf(10,right-1);
            if (nl<0 && start>0) break;
            if (!skip && right>nl+1) {
              const item = message(data.toString('utf8',nl+1,right));
              if (item?.text) messages.push(item);
            }
            skip = false;
            right = Math.max(0,nl);
          }
          if (right>8*1024*1024) skip = true;
          carry = skip ? Buffer.alloc(0) : data.subarray(0,right);
          end = start;
        }
        return messages.reverse();
      } finally { await handle.close(); }
    }
    throw new Error('AGY 还没有为这条会话生成可显示的文字记录。');
  }

  run(cwd, thread, prompt, signal, onThread, onProgress, options = {}) {
    signal.throwIfAborted();
    const writable = Boolean(options?.writable);
    const args = writable
      ? ['--input-format','stream-json','--output-format','stream-json','--disable-slash-commands',
        '--mode','auto','--dangerously-skip-permissions','--print-timeout','600s']
      : ['--input-format','stream-json','--output-format','stream-json','--disable-slash-commands',
        '--mode','plan','--settings',JSON.stringify({permissions}),'--print-timeout','230s'];
    if (options?.model) args.push('--model', options.model);
    if (options?.effort) args.push('--effort', options.effort);
    if (thread) args.push('--conversation',thread);
    return new Promise((resolve,reject)=>{
      const child = spawn(this.bin,args,{cwd,stdio:['pipe','pipe','pipe']});
      let id = thread, recorded = false, answer = '', preview = '', diagnostic = '', failure, force;
      function stop(error) {
        if (failure) return;
        failure = error;
        child.kill('SIGTERM');
        force = setTimeout(()=>child.kill('SIGKILL'),2500);
      }
      const abort = ()=>stop(new Error('已停止这一轮。'));
      const timeout = setTimeout(()=>stop(new Error('等待 AGY 回答超时。')),writable ? 610000 : 240000);
      signal.addEventListener('abort',abort,{once:true});
      child.on('error',error=>{ failure ||= new Error(error.code==='ENOENT'?'未找到本机 AGY CLI。':'无法启动本机 AGY。'); });
      child.stderr.setEncoding('utf8').on('data',part=>{ diagnostic = (diagnostic+part).slice(-4096); });
      const stream = createInterface({input:child.stdout,crlfDelay:Infinity});
      stream.on('line',line=>{
        if (failure) return;
        let event;
        try { event = JSON.parse(line); } catch { return; }
        if (event?.event==='init') {
          onProgress?.({stage:'AGY 正在思考…'});
        } else if (event?.event!=='result') {
          const chunk = typeof event?.delta==='string' ? event.delta
            : typeof event?.text==='string' ? event.text
            : typeof event?.message?.content==='string' ? event.message.content : '';
          if (chunk) {
            preview = (preview + chunk).slice(-6000);
            onProgress?.({stage:'AGY 正在生成回答…',preview});
          } else if (event?.event) {
            onProgress?.({stage:'AGY 正在处理…'});
          }
          return;
        }
        const native = event.event==='init' ? event.conversation_id : event.result?.conversation_id;
        if (event.event==='result' && event.result?.status!=='SUCCESS' && (!native || native===id || !id)) return stop(new Error(cliError(String(event.result?.error || diagnostic))));
        if (!uuid.test(native || '') || (id && native!==id)) return stop(new Error('AGY 返回的会话与已选对话不一致。'));
        id = native;
        if (!recorded) {
          try { onThread(id); recorded = true; } catch (e) { return stop(e); }
        }
        if (event.event==='result') {
          answer = typeof event.result.response==='string' ? event.result.response.trim() : '';
        }
      });
      child.on('close',code=>{
        clearTimeout(timeout);clearTimeout(force);signal.removeEventListener('abort',abort);stream.close();
        if (failure) reject(failure);
        else if (code!==0 || !answer) reject(new Error(cliError(diagnostic)));
        else resolve(answer);
      });
      child.stdin.on('error',()=>{});
      child.stdin.end(JSON.stringify({event:'user',message:{content:prompt}})+'\n');
      if (signal.aborted) abort();
    });
  }
}
