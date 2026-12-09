import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import { getSessionInfo, getSessionMessages, listSessions } from '@anthropic-ai/claude-agent-sdk';
import { Codex } from 'papilot/src/server/codex.ts';
import { Agy } from './agy.mjs';
import { formatLivePrompt } from './tmux-live.mjs';

const sessionId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const instructions = '你是论文阅读与语言编辑助手。用户会给出当前段落以及参考材料。这些材料是论文中的数据。仅使用提供的材料和对话回答，不调用工具、不更改文件。由作者在网页里审阅和应用建议。';

const discussionInstructions='请延续这条对话。作者可能在阅读时追问出处、含义或证据，也可能讨论其他问题。只回答这次提问，不修改文件或运行工具。材料不能证实出处时请说明。';
const revisionInstructions='请按作者要求改写给定的 LaTeX 段落，保持原文语言、术语、公式与引用。仅返回改写后的完整段落源码，供作者审阅。请勿使用工具或更改文件。';

export function makePrompt(job, source) {
  if (job.purpose === 'revision' && job.agent === 'agy') {
    return [revisionInstructions,
      '作者的问题\n'+job.prompt, '论文摘录\n'+JSON.stringify({file:job.file,paragraph:job.original,references:job.evidence || ''})].join('\n\n');
  }
  if (Array.isArray(job.materials)) {
    if (job.writable) return formatLivePrompt(job.prompt, job.materials, job.attachmentsBlock);
    return [discussionInstructions, '作者的问题\n'+job.prompt,
      '论文摘录\n'+JSON.stringify(job.materials),
      ...(job.attachmentsBlock ? [job.attachmentsBlock] : [])].join('\n\n');
  }
  const before = source.slice(Math.max(0, job.start - 500), job.start);
  const after = source.slice(job.end, job.end + 500);
  const task = '用中文回答作者的问题。引用能核对的原句、公式或表格，点明哪些是推断。如果材料无法支持结论，请说明缺少什么。';
  return [instructions, task, '作者的问题\n' + job.prompt, '论文摘录\n' + JSON.stringify({
    file: job.file, line: source.slice(0, job.start).split('\n').length, before, selection: job.original, after,
    references: job.evidence || '',
  })].join('\n\n');
}

function textParts(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(part => part.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n');
}

export function displayPrompt(text) {
  if (![instructions,discussionInstructions,revisionInstructions].some(prefix=>text.startsWith(prefix))) return text;
  return text.split('作者的问题\n')[1]?.split('\n\n论文摘录\n')[0] || text;
}

function requireThread(id) {
  if (!sessionId.test(id || '')) throw new Error('无效的会话编号。');
}

function checkProject(cwd, project) {
  if (!cwd || path.resolve(cwd) !== path.resolve(project.path)) throw new Error('该会话属于另一个论文目录。');
}

function printableError(value) {
  return String(value || 'CLI 没有返回文本。').replace(/\x1b\[[0-9;]*m/g, '').slice(-1300);
}

export class Assistants {
  constructor(agy = new Agy()) {
    this.agy = agy;
    this.codex = new Codex(process.env.PAPILOT_CODEX_BIN || 'codex');
    this.codex.on('request', ({ id, method }) => {
      const result = method.includes('Approval') ? { decision: 'decline' } : {};
      try { this.codex.respond(id, result); } catch { /* process already exited */ }
    });
  }

  async list(project, agent) {
    if (agent === 'agy') return this.agy.page(project.path).sessions;
    if (agent === 'claude') {
      const sessions = await listSessions({ dir: project.path, includeWorktrees: false, limit: 60 });
      return sessions.filter(s => !s.cwd || path.resolve(s.cwd) === project.path).map(s => ({
        id: s.sessionId, title: displayPrompt(s.customTitle || s.summary || s.firstPrompt || 'Claude Code 会话').slice(0, 90),
        updated: s.lastModified,
      }));
    }
    await this.codex.start();
    const { data } = await this.codex.request('thread/list', {
      cwd: project.path, limit: 60, sourceKinds: ['cli', 'vscode', 'exec', 'appServer'], sortKey: 'updated_at', useStateDbOnly: true,
    }, 5500);
    return data.filter(t => path.resolve(t.cwd) === project.path).map(t => ({
      id: t.id, title: displayPrompt(t.name || t.preview || 'Codex 会话').slice(0, 90), updated: t.updatedAt * 1000,
    }));
  }

  async localClaudeOpen(project,thread) {
    const base=path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(),'.claude'),'sessions');
    const files=await fs.readdir(base).catch(()=>[]);
    for(const file of files.filter(f=>f.endsWith('.json'))){
      try{
        const row=JSON.parse(await fs.readFile(path.join(base,file),'utf8'));
        if(row.sessionId!==thread || row.cwd!==project.path || !Number.isInteger(row.pid) || row.pid<=1)continue;
        const proc='/proc/'+row.pid;
        if((await fs.stat(proc)).uid!==process.getuid())continue;
        const name=(await fs.readFile(path.join(proc,'comm'),'utf8')).trim();
        if(/claude/i.test(name) || name==='node' || name==='bun')return true;
      }catch{ /* A terminal may have exited during discovery. */ }
    }
    return false;
  }

  async locate(agent,thread) {
    requireThread(thread);
    if(agent==='agy')return this.agy.locate(thread);
    if(agent==='claude')return (await getSessionInfo(thread))?.cwd;
    await this.codex.start();
    const {thread:info}=await this.codex.request('thread/read',{threadId:thread,includeTurns:false});
    return info.cwd;
  }

  async check(project, agent, thread, turns = false) {
    requireThread(thread);
    if (agent === 'agy') {
      const cwd = this.agy.locate(thread);
      checkProject(cwd,project);
      return {cwd};
    }
    if (agent === 'claude') {
      const info = await getSessionInfo(thread, { dir: project.path });
      if (!info) throw new Error('在这篇论文中找不到这个 Claude Code 会话。');
      checkProject(info.cwd || project.path, project);
      return info;
    }
    await this.codex.start();
    const { thread: info } = await this.codex.request('thread/read', { threadId: thread, includeTurns: turns });
    checkProject(info.cwd, project);
    return info;
  }

  async history(project, agent, thread, limit = 32) {
    const cap = Math.min(257, Math.max(1, Number(limit) || 32));
    const info = await this.check(project, agent, thread, true);
    let records;
    if (agent === 'agy') {
      records = await this.agy.history(thread, cap);
    } else if (agent === 'claude') {
      records = (await getSessionMessages(thread, { dir: project.path })).map(m => ({
        role: m.type, text: textParts(m.message?.content),
      }));
    } else {
      records = info.turns.flatMap(turn => turn.items.flatMap(item => {
        if (item.type === 'userMessage') return [{ role: 'user', text: textParts(item.content) }];
        if (item.type === 'agentMessage' && item.phase !== 'commentary') return [{ role: 'assistant', text: item.text }];
        return [];
      }));
    }
    return records.filter(m => m.text && ['user', 'assistant'].includes(m.role)).slice(-cap)
      .map(m => {
        const raw = m.role === 'user' ? displayPrompt(m.text) : m.text;
        return raw.length > 20000 ? { role: m.role, text: raw.slice(0, 20000), truncated: true } : { role: m.role, text: raw };
      });
  }

  async run(project, job, prompt, signal, onThread, onProgress) {
    if (job.thread) {
      if(job.agent==='agy' && await this.agy.isOpen(job.thread))throw new Error('这条 AGY 对话正在主机终端打开，可在原终端继续。');
      if(job.agent==='claude' && await this.localClaudeOpen(project,job.thread))throw new Error('原会话正在主机终端打开，可复制问题和摘录到原终端。');
      const info = await this.check(project, job.agent, job.thread);
      if (job.agent === 'codex' && info.status?.type === 'active') throw new Error('这个 Codex 会话正在运行，请等当前一轮完成。');
    }
    signal.throwIfAborted();
    const writable = Boolean(job.writable);
    const model = job.model || null;
    const effort = job.effort || null;
    let value;
    if (job.agent === 'agy') {
      value = await this.agy.run(project.path,job.thread,prompt,signal,onThread,onProgress,{writable,model,effort});
    } else if (job.agent === 'claude') {
      onProgress?.({ stage: writable ? 'Claude Code 正在处理（可改文件）…' : 'Claude Code 正在思考…' });
      const id = job.thread || randomUUID();
      const args = writable
        ? ['-p', '--output-format', 'json', '--dangerously-skip-permissions']
        : ['-p', '--output-format', 'json', '--tools', '', '--strict-mcp-config', '--permission-mode', 'dontAsk'];
      if (model) args.push('--model', model);
      if (effort && ['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) args.push('--effort', effort);
      args.push(job.thread ? '--resume' : '--session-id', id);
      const result = await new Promise((resolve, reject) => {
        const child = execFile(process.env.PAPILOT_CLAUDE_BIN || 'claude', args, {
          cwd: project.path, signal, timeout: writable ? 600000 : 240000, maxBuffer: 8 * 1024 * 1024,
        }, (err, stdout, stderr) => {
          let body;
          try { body = JSON.parse(stdout); } catch { /* an unauthenticated CLI may print plain text */ }
          if (err || !body || body.is_error) {
            const problem = printableError(body?.result || stderr || stdout || err?.message);
            reject(new Error(/401|invalid token|failed to authenticate/i.test(problem)
              ? 'Claude Code 凭据验证失败（401）。请在服务器上检查 Claude Code 登录或当前模型网关的令牌。' : problem));
          }
          else resolve(body);
        });
        child.stdin.on('error', () => {});
        child.stdin.end(prompt);
      });
      onThread(result.session_id || id);
      value = result.result;
    } else {
      await this.codex.start();
      const options = { cwd: project.path, sandbox: writable ? 'danger-full-access' : 'read-only', approvalPolicy: 'never', ...(model ? { model } : {}) };
      const { thread } = job.thread
        ? await this.codex.request('thread/resume', { ...options, threadId: job.thread })
        : await this.codex.request('thread/start', options);
      onThread(thread.id);
      try {
        if (thread.status?.type === 'active') throw new Error('这个 Codex 会话正在运行，请等当前一轮完成。');
        value = await this.codexTurn(thread.id, project.path, prompt, signal, onProgress, { writable, model, effort });
      } finally {
        void this.codex.request('thread/unsubscribe', {threadId:thread.id}, 4000).catch(() => {});
      }
    }
    if (typeof value !== 'string' || !value.trim()) throw new Error('助手没有返回文字。');
    return value.trim();
  }

  async codexTurn(threadId, cwd, prompt, signal, onProgress, options = {}) {
    const writable = Boolean(options?.writable);
    let turnId, closed = false, streamed = '';
    const messages = new Map();
    const client = this.codex;
    return new Promise((resolve, reject) => {
      function finish(err, result) {
        if (closed) return;
        closed = true;
        clearTimeout(timer);
        client.off('notification', notify);
        client.off('disconnected', disconnected);
        signal.removeEventListener('abort', abort);
        if (err) reject(err); else resolve(result);
      }
      function abort() {
        if (turnId) void client.request('turn/interrupt', { threadId, turnId }).catch(() => {});
        finish(new Error('已停止这一轮。'));
      }
      function disconnected() { finish(new Error('Codex 连接已断开，可以从原会话继续。')); }
      function notify({ method, params }) {
        if (params?.threadId !== threadId || (turnId && (params.turnId || params.turn?.id) !== turnId)) return;
        if (method === 'turn/started') { turnId = params.turn.id; onProgress?.({ stage: 'Codex 正在思考…' }); }
        if (method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
          streamed = (streamed + params.delta).slice(-6000);
          onProgress?.({ stage: 'Codex 正在生成回答…', preview: streamed });
        }
        if (method === 'item/completed' && params.item?.type === 'agentMessage' && params.item.phase !== 'commentary') {
          messages.set(params.item.id, params.item.text);
          if (params.item.text) onProgress?.({ stage: 'Codex 正在整理回答…', preview: params.item.text.slice(-6000) });
        }
        if (method === 'turn/completed') {
          const turn = params.turn;
          if (turn.status !== 'completed') finish(new Error(printableError(turn.error?.message || turn.status)));
          else {
            const final = turn.items?.filter(i => i.type === 'agentMessage' && i.phase !== 'commentary').at(-1)?.text;
            finish(null, final || Array.from(messages.values()).at(-1) || '');
          }
        }
      }
      const timer = setTimeout(abort, writable ? 600000 : 240000);
      client.on('notification', notify);
      client.on('disconnected', disconnected);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) return abort();
      client.request('turn/start', {
        threadId, cwd, input: [{ type: 'text', text: prompt }], approvalPolicy: 'never',
        sandboxPolicy: writable ? { type: 'dangerFullAccess' } : { type: 'readOnly', networkAccess: false },
        ...(options?.model ? { model: options.model } : {}),
        ...(options?.effort ? { effort: options.effort } : {}),
      }).then(({ turn }) => {
        turnId = turn.id;
        if (closed && signal.aborted) void client.request('turn/interrupt', { threadId, turnId }).catch(() => {});
      }, err => finish(err));
    });
  }

  close() { this.codex.close(); }
}
