import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const uuidRe = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

export function formatLivePrompt(prompt, materials, attachmentsBlock = '') {
  const parts = [];
  const clean = String(prompt || '').trim();
  if (clean) parts.push(clean);
  if (Array.isArray(materials) && materials.length) {
    const blocks = materials.map((m, i) => {
      const header = `${i + 1}. [${m.label || '摘录'}] ${m.file} L${m.line}`;
      const body = String(m.text || '').trim().split('\n').map(line => '> ' + line).join('\n');
      return header + '\n' + body;
    });
    parts.push(['[附带论文摘录]', ...blocks].join('\n'));
  }
  if (attachmentsBlock && String(attachmentsBlock).trim()) {
    parts.push(String(attachmentsBlock).trim());
  }
  return parts.join('\n\n');
}

export function buildDescendantMap(psOutput) {
  const children = new Map();
  const commByPid = new Map();
  for (const line of String(psOutput || '').split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]), ppid = Number(m[2]), comm = m[3];
    commByPid.set(pid, comm);
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid).push(pid);
  }
  return { children, commByPid };
}

export function collectDescendants(rootPid, childrenMap) {
  const result = [];
  const stack = [rootPid];
  const seen = new Set();
  while (stack.length) {
    const pid = stack.pop();
    if (seen.has(pid)) continue;
    seen.add(pid);
    result.push(pid);
    const kids = childrenMap.get(pid);
    if (kids) for (const k of kids) stack.push(k);
  }
  return result;
}

async function listTmuxSockets() {
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (uid === null) return [];
  const dir = path.join(process.env.TMUX_TMPDIR || '/tmp', 'tmux-' + uid);
  let names;
  try { names = await fs.readdir(dir); } catch { return []; }
  const sockets = [];
  for (const name of names) {
    const full = path.join(dir, name);
    const st = await fs.stat(full).catch(() => null);
    if (st?.isSocket()) sockets.push({ name, path: full });
  }
  // Prefer default tmux socket first, then workdeck, then others.
  sockets.sort((a, b) => {
    const rank = s => s.name === 'default' ? 0 : s.name === 'workdeck' ? 1 : 2;
    return rank(a) - rank(b) || a.name.localeCompare(b.name);
  });
  return sockets;
}

async function listAllTmuxPanes() {
  const sockets = await listTmuxSockets();
  const panes = [];
  const fmt = '#{session_name}\t#{window_index}\t#{pane_index}\t#{pane_id}\t#{pane_pid}\t#{pane_current_command}\t#{pane_current_path}';
  for (const sock of sockets) {
    try {
      const { stdout } = await exec('tmux', ['-S', sock.path, 'list-panes', '-a', '-F', fmt], { timeout: 3000 });
      for (const line of stdout.split('\n')) {
        if (!line.trim()) continue;
        const [session, win, idx, paneId, pidStr, cmd, cwd] = line.split('\t');
        const panePid = Number(pidStr);
        if (!paneId || !Number.isInteger(panePid) || panePid <= 1) continue;
        panes.push({
          socketName: sock.name,
          socketPath: sock.path,
          session,
          windowIndex: win,
          paneIndex: idx,
          paneId,
          panePid,
          cmd: cmd || '',
          cwd: cwd || '',
          target: `${session}:${win}.${idx}`,
        });
      }
    } catch { /* socket may have no active server */ }
  }
  return panes;
}

async function readCmdline(pid) {
  try {
    const raw = await fs.readFile(`/proc/${pid}/cmdline`);
    return raw.toString('utf8').replace(/\0+/g, ' ').trim();
  } catch { return ''; }
}

async function procMatchesThread(pid, threadLower) {
  const cmdline = await readCmdline(pid);
  if (cmdline.toLowerCase().includes(threadLower)) return true;
  let fds;
  try { fds = await fs.readdir(`/proc/${pid}/fd`); } catch { return false; }
  for (const fd of fds) {
    const target = await fs.readlink(`/proc/${pid}/fd/${fd}`).catch(() => '');
    if (target && target.toLowerCase().includes(threadLower)) return true;
  }
  return false;
}

async function findClaudeSessionPid(thread) {
  const base = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'sessions');
  const files = await fs.readdir(base).catch(() => []);
  const want = thread.toLowerCase();
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    try {
      const row = JSON.parse(await fs.readFile(path.join(base, file), 'utf8'));
      if (String(row?.sessionId || '').toLowerCase() === want && Number.isInteger(row.pid) && row.pid > 1) {
        return row.pid;
      }
    } catch { /* ignore stale session file */ }
  }
  return null;
}

export async function findLiveTmuxPane({ agent, thread }) {
  if (!thread || !uuidRe.test(thread) || !['agy', 'claude', 'codex'].includes(agent)) return null;
  const panes = await listAllTmuxPanes();
  if (!panes.length) return null;
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const psArgs = uid !== null ? ['-u', String(uid), '-o', 'pid=,ppid=,comm='] : ['-eo', 'pid=,ppid=,comm='];
  let psOut = '';
  try { ({ stdout: psOut } = await exec('ps', psArgs, { timeout: 3000, maxBuffer: 4 * 1024 * 1024 })); } catch { return null; }
  const { children, commByPid } = buildDescendantMap(psOut);
  const threadLower = thread.toLowerCase();
  const claudePid = agent === 'claude' ? await findClaudeSessionPid(thread) : null;

  for (const pane of panes) {
    const desc = collectDescendants(pane.panePid, children);
    if (agent === 'claude' && claudePid && desc.includes(claudePid)) {
      return { ...pane, agentPid: claudePid };
    }
    for (const pid of desc) {
      const comm = (commByPid.get(pid) || '').toLowerCase();
      if (agent === 'agy' && !comm.includes('agy')) continue;
      if (agent === 'claude' && !comm.includes('claude') && comm !== 'node' && comm !== 'bun') continue;
      if (agent === 'codex' && !comm.includes('codex') && comm !== 'node') continue;
      if (await procMatchesThread(pid, threadLower)) {
        return { ...pane, agentPid: pid };
      }
    }
  }
  return null;
}

function runTmuxStdin(socketPath, args, input) {
  return new Promise((resolve, reject) => {
    const child = spawn('tmux', ['-S', socketPath, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => {
      if (code === 0) resolve();
      else reject(new Error((stderr || 'tmux 命令执行失败').trim()));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input, 'utf8');
  });
}

export async function sendToTmuxPane(pane, text) {
  if (!pane?.socketPath || !pane?.paneId) throw new Error('未找到可用的 tmux 终端窗口。');
  const bufName = 'pm_' + process.pid + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
  // Exit copy-mode if the pane was scrolled up earlier.
  await exec('tmux', ['-S', pane.socketPath, 'send-keys', '-t', pane.paneId, '-X', 'cancel'], { timeout: 2000 }).catch(() => {});
  await runTmuxStdin(pane.socketPath, ['load-buffer', '-b', bufName, '-'], String(text));
  await exec('tmux', ['-S', pane.socketPath, 'paste-buffer', '-d', '-p', '-b', bufName, '-t', pane.paneId], { timeout: 4000 });
  await wait(160);
  await exec('tmux', ['-S', pane.socketPath, 'send-keys', '-t', pane.paneId, 'Enter'], { timeout: 4000 });
}

export async function interruptTmuxPane(pane) {
  if (!pane?.socketPath || !pane?.paneId) return;
  await exec('tmux', ['-S', pane.socketPath, 'send-keys', '-t', pane.paneId, 'Escape'], { timeout: 3000 }).catch(() => {});
}

export async function captureTmuxPane(pane, lines = 40) {
  if (!pane?.socketPath || !pane?.paneId) return '';
  const start = -Math.max(10, Math.min(200, Number(lines) || 40));
  try {
    const { stdout } = await exec('tmux', ['-S', pane.socketPath, 'capture-pane', '-t', pane.paneId, '-p', '-S', String(start)], { timeout: 3000, maxBuffer: 512 * 1024 });
    return stdout || '';
  } catch {
    return '';
  }
}

export async function runLiveTmuxCommand(pane, command, waitMs = 1300) {
  const clean = String(command || '').trim();
  if (!clean) throw new Error('请输入要发送到终端的命令。');
  if (/[\r\n\0]/.test(clean) || clean.length > 500) throw new Error('终端快捷命令仅支持单行且不超过 500 字。');
  const before = await captureTmuxPane(pane, 45);
  await sendToTmuxPane(pane, clean);
  await wait(waitMs);
  const after = await captureTmuxPane(pane, 45);
  const overlayRe = /esc\s+(?:Close|to dismiss|to cancel)|↑\/↓\s+(?:Navigate|Scroll)/i;
  if (overlayRe.test(after) && !overlayRe.test(before)) {
    await interruptTmuxPane(pane);
    await wait(120);
  }
  const cleanLines = txt => txt.split('\n').map(l => l.trimEnd());
  const beforeSet = new Set(cleanLines(before).map(l => l.trim()).filter(Boolean));
  const afterNonEmpty = cleanLines(after).filter(l => l.trim());
  const isChrome = line => {
    const t = line.trim();
    if (!t || /^[─━═]{8,}$/.test(t) || t === '>' || t.startsWith('? for shortcuts')) return true;
    if (/^↑\/↓\s+(?:Navigate|Scroll)/.test(t) || /^esc to (?:cancel|dismiss)$/i.test(t)) return true;
    return false;
  };
  const added = afterNonEmpty.filter(l => !beforeSet.has(l.trim()) && !isChrome(l)).slice(-24);
  const fallback = afterNonEmpty.filter(l => !isChrome(l)).slice(-12);
  return {
    output: (added.length ? added : fallback).join('\n').trim(),
    paneTail: after,
  };
}

export async function agyTranscriptPath(dataDir, thread) {
  const root = await fs.realpath(dataDir).catch(() => dataDir);
  const folder = path.join(root, 'brain', thread.toLowerCase(), '.system_generated', 'logs');
  for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
    const file = path.join(folder, name);
    const st = await fs.stat(file).catch(() => null);
    if (st?.isFile()) return { file, size: st.size };
  }
  return { file: path.join(folder, 'transcript_full.jsonl'), size: 0 };
}

export function parseAgyTranscriptDelta(chunk) {
  const events = [];
  for (const line of String(chunk || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let row;
    try { row = JSON.parse(trimmed); } catch { continue; }
    events.push(row);
  }
  return events;
}

export async function readAppendedUtf8(file, fromOffset) {
  const st = await fs.stat(file).catch(() => null);
  if (!st || st.size <= fromOffset) return { text: '', nextOffset: fromOffset };
  const handle = await fs.open(file, 'r');
  try {
    const len = st.size - fromOffset;
    const buf = Buffer.alloc(len);
    const { bytesRead } = await handle.read(buf, 0, len, fromOffset);
    const slice = buf.subarray(0, bytesRead);
    const lastNl = slice.lastIndexOf(10);
    if (lastNl < 0) return { text: '', nextOffset: fromOffset };
    return {
      text: slice.subarray(0, lastNl + 1).toString('utf8'),
      nextOffset: fromOffset + lastNl + 1,
    };
  } finally {
    await handle.close();
  }
}

export async function runLiveTmuxTurn({ agent, thread, host, agents, pane, prompt, materials, attachmentsBlock, signal, onProgress, agyDataDir }) {
  signal.throwIfAborted();
  const payload = formatLivePrompt(prompt, materials, attachmentsBlock);
  const timeoutMs = 15 * 60 * 1000;
  const deadline = Date.now() + timeoutMs;

  if (agent === 'agy') {
    const baseDir = agyDataDir || agents?.agy?.dataDir || path.join(os.homedir(), '.gemini/antigravity-cli');
    const baseline = await agyTranscriptPath(baseDir, thread);
    let offset = baseline.size;
    let file = baseline.file;
    onProgress?.({ stage: `已发送到终端（${pane.target}），等待响应…`, preview: '' });
    await sendToTmuxPane(pane, payload);

    let seenUser = false;
    let lastPreview = '';
    while (Date.now() < deadline) {
      if (signal.aborted) {
        await interruptTmuxPane(pane);
        throw new Error('已停止这一轮。');
      }
      await wait(950);
      if (signal.aborted) {
        await interruptTmuxPane(pane);
        throw new Error('已停止这一轮。');
      }
      if (offset === 0) {
        const current = await agyTranscriptPath(baseDir, thread);
        if (current.file !== file) file = current.file;
      }
      const { text, nextOffset } = await readAppendedUtf8(file, offset);
      if (nextOffset === offset) continue;
      offset = nextOffset;
      const events = parseAgyTranscriptDelta(text);
      for (const row of events) {
        if (row.source === 'USER_EXPLICIT' && row.type === 'USER_INPUT') {
          seenUser = true;
          onProgress?.({ stage: `终端（${pane.target}）正在思考…`, preview: lastPreview });
          continue;
        }
        if (row.source === 'MODEL' && row.type === 'PLANNER_RESPONSE') {
          const tools = Array.isArray(row.tool_calls) ? row.tool_calls.map(t => t?.name || (typeof t === 'string' ? t : '')).filter(Boolean) : [];
          const content = typeof row.content === 'string' ? row.content.trim() : '';
          if (tools.length > 0) {
            if (content) lastPreview = content.slice(-6000);
            onProgress?.({ stage: `终端正在执行：${tools.slice(0, 3).join('、')}…`, preview: lastPreview });
            continue;
          }
          if (row.status === 'DONE' && content && seenUser) {
            return content;
          }
          if (content) {
            lastPreview = content.slice(-6000);
            onProgress?.({ stage: `终端（${pane.target}）正在回复…`, preview: lastPreview });
          }
        }
      }
    }
    throw new Error('等待终端会话回复超时（15 分钟），可在原终端继续查看。');
  }

  // Claude Code / Codex live tmux turn: watch native session history after injection.
  const before = await agents.history(host, agent, thread, 64).catch(() => []);
  const beforeCount = before.length;
  const beforeLast = before.at(-1)?.text || '';
  onProgress?.({ stage: `已发送到终端（${pane.target}），等待响应…`, preview: '' });
  await sendToTmuxPane(pane, payload);

  let candidate = '', stableSince = 0;
  while (Date.now() < deadline) {
    if (signal.aborted) {
      await interruptTmuxPane(pane);
      throw new Error('已停止这一轮。');
    }
    await wait(1400);
    if (signal.aborted) {
      await interruptTmuxPane(pane);
      throw new Error('已停止这一轮。');
    }
    const nowMsgs = await agents.history(host, agent, thread, 64).catch(() => null);
    if (!nowMsgs || nowMsgs.length <= beforeCount) continue;
    const added = nowMsgs.slice(beforeCount);
    const hasUser = added.some(m => m.role === 'user');
    const lastAssistant = [...added].reverse().find(m => m.role === 'assistant');
    if (hasUser && !lastAssistant) {
      onProgress?.({ stage: `终端（${pane.target}）正在处理…`, preview: '' });
      continue;
    }
    if (lastAssistant && (lastAssistant.text !== beforeLast || hasUser)) {
      if (lastAssistant.text !== candidate) {
        candidate = lastAssistant.text;
        stableSince = Date.now();
        onProgress?.({ stage: `终端（${pane.target}）正在生成回复…`, preview: candidate.slice(-6000) });
      } else if (Date.now() - stableSince >= 2800) {
        return candidate;
      }
    }
  }
  throw new Error('等待终端会话回复超时（15 分钟），可在原终端继续查看。');
}
