import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { listAgentModels, normalizeEffort, normalizeModel, parseLiveTmuxModel, stripAnsi } from './models.mjs';

const exec = promisify(execFile);

export const CLI_SLASH_COMMANDS = new Set([
  'model', 'effort', 'usage', 'cost', 'context', 'compact',
  'status', 'agents', 'mcp', 'changelog', 'doctor', 'clear',
  'memory', 'permissions', 'hooks', 'plugins', 'help',
]);

export function cleanCliText(raw) {
  const text = stripAnsi(raw)
    .split('\n')
    .map(line => line.split('\r').at(-1).trimEnd())
    .filter(line => !/^\s*(?:Fetching usage|Fetching available models)\.\.\.\s*$/i.test(line))
    .join('\n')
    .trim();
  const rows = text.split('\n').map(line => line.split('\t'));
  if (!rows.some(r => r.length > 1)) return text;
  const widths = [];
  for (const r of rows) {
    if (r.length <= 1) continue;
    for (let i = 0; i < r.length - 1; i++) widths[i] = Math.max(widths[i] || 0, r[i].length);
  }
  return rows.map(r => (r.length <= 1 ? r[0] : r.map((c, i) => (i < r.length - 1 ? c.padEnd(widths[i] + 2) : c)).join('').trimEnd())).join('\n');
}

async function runAgySubcommand(agents, subArgs, timeout = 15000) {
  const bin = agents?.agy?.bin || path.join(os.homedir(), '.local/bin/agy');
  try {
    const { stdout, stderr } = await exec(bin, subArgs, {
      timeout,
      maxBuffer: 2 * 1024 * 1024,
      env: { ...process.env, NO_COLOR: '1' },
    });
    return cleanCliText(stdout || stderr || '');
  } catch (err) {
    const detail = cleanCliText((err?.stdout || '') + '\n' + (err?.stderr || '') || err?.message || '');
    throw new Error(detail || `执行 agy ${subArgs.join(' ')} 失败。`);
  }
}

async function runLocalClaudeSlash({ thread, cwd, command, model, effort }) {
  const bin = process.env.PAPILOT_CLAUDE_BIN || 'claude';
  const args = ['-p', command, '--output-format', 'json', '--tools', '', '--strict-mcp-config', '--permission-mode', 'dontAsk'];
  if (model) args.push('--model', model);
  if (effort && ['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) args.push('--effort', effort);
  if (thread) args.push('--resume', thread);
  else args.push('--no-session-persistence');
  const { stdout, stderr } = await exec(bin, args, {
    cwd: cwd || process.cwd(),
    timeout: 90000,
    maxBuffer: 4 * 1024 * 1024,
    env: { ...process.env, NO_COLOR: '1' },
  });
  let parsed;
  try { parsed = JSON.parse(stdout); } catch { return cleanCliText(stdout || stderr || ''); }
  if (parsed?.is_error) throw new Error(String(parsed.result || 'Claude 命令执行失败。').slice(0, 300));
  return typeof parsed?.result === 'string' ? parsed.result.trim() : '';
}

function formatModelListText({ agent, catalog, currentModel, currentEffort, liveModel, liveTmux, cliHeader }) {
  const lines = [];
  if (cliHeader) {
    lines.push(cliHeader.trim());
    lines.push('');
  } else {
    const active = currentModel || (liveModel ? [liveModel.label, liveModel.effort].filter(Boolean).join(' · ') : null) || catalog.defaultModel || '默认';
    lines.push(`当前模型：${active}${currentEffort ? `（effort: ${currentEffort}）` : ''}${liveTmux ? ` · tmux: ${liveTmux.target}` : ''}`);
  }
  const models = catalog.models || [];
  if (models.length) {
    lines.push('可用模型（直接点击下方选项，或输入 /model <id> 切换；/model default 恢复默认）：');
    const maxIdLen = Math.min(34, Math.max(12, ...models.map(m => m.id.length)));
    for (const m of models) {
      const isActive = Boolean(currentModel && currentModel === m.id) ||
        (!currentModel && liveModel?.label && m.label && m.label.toLowerCase().includes(liveModel.label.toLowerCase()) &&
          (!liveModel.effort || m.id.toLowerCase().endsWith('-' + liveModel.effort.toLowerCase())));
      const mark = isActive ? '●' : ' ';
      const pad = ' '.repeat(Math.max(2, maxIdLen - m.id.length + 2));
      const label = m.label && m.label !== m.id ? pad + m.label : '';
      lines.push(`${mark} ${m.id}${label}`);
    }
  } else {
    lines.push(`当前未获取到预设列表，可直接输入 /model <模型ID>（agent: ${agent}）。`);
  }
  return lines.join('\n');
}

export async function executeDiscussionSlash({ command, discussion, route, agents, bridge, tmuxLive, applyModel }) {
  const clean = String(command || '').trim();
  if (!clean.startsWith('/') || /[\r\n\0]/.test(clean) || clean.length > 400) {
    throw Object.assign(new Error('请输入单行斜杠命令（以 / 开头）。'), { statusCode: 400 });
  }
  const match = /^\/([a-z][a-z0-9_-]*)(?:\s+([\s\S]+))?$/i.exec(clean);
  if (!match) throw Object.assign(new Error('无法识别的斜杠命令。'), { statusCode: 400 });
  const cmd = match[1].toLowerCase();
  const arg = (match[2] || '').trim();

  let pane = null;
  let liveModel = null;
  if (discussion.thread && discussion.agent !== 'bridge' && tmuxLive?.findLiveTmuxPane) {
    pane = await tmuxLive.findLiveTmuxPane({ agent: discussion.agent, thread: discussion.thread }).catch(() => null);
    if (pane && tmuxLive.captureTmuxPane) {
      const tail = await tmuxLive.captureTmuxPane(pane, 30).catch(() => '');
      liveModel = parseLiveTmuxModel(tail, discussion.agent);
    }
  }

  if (cmd === 'model') {
    if (!arg) {
      const catalog = await listAgentModels({ agent: discussion.agent, route, agents, bridge });
      let cliHeader = '';
      if (discussion.agent === 'bridge' && discussion.thread) {
        cliHeader = await bridge.request(route, 'slash', {
          thread: discussion.thread, prompt: '/model', model: discussion.model || null, effort: discussion.effort || null,
        }).then(r => r?.output || '').catch(() => '');
      } else if (discussion.agent === 'claude' && !pane) {
        cliHeader = await runLocalClaudeSlash({
          thread: discussion.thread, cwd: route?.cwd, command: '/model', model: discussion.model || null, effort: discussion.effort || null,
        }).catch(() => '');
      }
      const text = formatModelListText({
        agent: discussion.agent,
        catalog,
        currentModel: discussion.model || null,
        currentEffort: discussion.effort || null,
        liveModel,
        liveTmux: pane,
        cliHeader,
      });
      const actions = [
        { label: '默认' + (catalog.defaultModel ? ` (${catalog.defaultModel})` : ''), command: '/model default', active: !discussion.model },
        ...(catalog.models || []).map(m => ({
          label: m.id,
          title: m.label || m.id,
          command: '/model ' + m.id,
          active: discussion.model === m.id,
        })),
      ];
      return { command: clean, format: 'pre', text, actions, discussion, liveModel };
    }
    const target = /^(default|reset|默认)$/i.test(arg) ? null : normalizeModel(arg);
    const updated = await applyModel({ model: target });
    const text = updated.output
      ? updated.output
      : updated.discussion.model
        ? `⎿  已切换模型为 ${updated.discussion.model}${updated.appliedLive ? '（已同步到 tmux 终端）' : '（后续对话生效）'}`
        : '⎿  已恢复默认模型';
    return { command: clean, format: 'pre', text, discussion: updated.discussion, liveModel: updated.liveModel || liveModel };
  }

  if (cmd === 'effort') {
    const levels = discussion.agent === 'agy' ? ['none', 'low', 'medium', 'high', 'xhigh', 'max'] : ['low', 'medium', 'high', 'xhigh', 'max'];
    if (!arg) {
      const cur = discussion.effort || liveModel?.effort || '默认';
      return {
        command: clean,
        format: 'pre',
        text: `当前推理深度（effort）：${cur}\n点击下方选项或输入 /effort <${levels.join('|')}|default> 切换：`,
        actions: [
          { label: 'default', command: '/effort default', active: !discussion.effort },
          ...levels.map(l => ({ label: l, command: '/effort ' + l, active: discussion.effort === l })),
        ],
        discussion,
        liveModel,
      };
    }
    const target = /^(default|reset|默认)$/i.test(arg) ? null : normalizeEffort(arg);
    const updated = await applyModel({ effort: target });
    const text = updated.output
      ? updated.output
      : updated.discussion.effort
        ? `⎿  推理深度已设为 ${updated.discussion.effort}${updated.appliedLive ? '（已同步到 tmux 终端）' : ''}`
        : '⎿  推理深度已恢复默认';
    return { command: clean, format: 'pre', text, discussion: updated.discussion, liveModel: updated.liveModel || liveModel };
  }

  if (cmd === 'help') {
    const lines = [
      '可用斜杠命令（直接像在 CLI 中一样输入即可）：',
      '  /model [模型名|default]          查看可用模型列表，或直接切换当前模型',
      '  /effort [low|medium|high|xhigh|max|default]  查看或切换推理深度',
      '  /usage                           查看账号配额与用量',
      '  /context                         查看当前会话上下文 Token 占用',
      '  /cost                            查看费用 / 订阅用量',
      '  /compact                         压缩当前会话上下文',
      '  /mode [write|read]               切换「可改文件 / 只读讨论」',
      ...(pane ? [`  /agents /mcp /status /tmux ...   直接向运行中的 tmux（${pane.target}）发送原生命令并回显`] : ['  /agents /mcp /changelog          查看 CLI 工具与状态']),
    ];
    return { command: clean, format: 'pre', text: lines.join('\n'), discussion, liveModel };
  }

  if (cmd === 'usage' || cmd === 'cost') {
    if (discussion.agent === 'agy') {
      const text = await runAgySubcommand(agents, ['usage'], 18000);
      return { command: clean, format: 'pre', text: text || '（未返回配额信息）', discussion, liveModel };
    }
    if (discussion.agent === 'bridge') {
      const res = await bridge.request(route, 'slash', {
        thread: discussion.thread, prompt: '/' + cmd, model: discussion.model || null, effort: discussion.effort || null,
      });
      return { command: clean, format: 'pre', text: res?.output || '（未返回用量信息）', discussion, liveModel };
    }
    if (discussion.agent === 'claude') {
      if (pane && tmuxLive?.runLiveTmuxCommand) {
        const res = await tmuxLive.runLiveTmuxCommand(pane, clean, 1800);
        return { command: clean, format: 'pre', text: res.output || '（已发送到 tmux）', discussion, liveModel: parseLiveTmuxModel(res.paneTail, discussion.agent) || liveModel };
      }
      const text = await runLocalClaudeSlash({ thread: discussion.thread, cwd: route?.cwd, command: '/' + cmd, model: discussion.model || null, effort: discussion.effort || null });
      return { command: clean, format: 'pre', text: text || '（未返回用量信息）', discussion, liveModel };
    }
    if (pane && tmuxLive?.runLiveTmuxCommand) {
      const res = await tmuxLive.runLiveTmuxCommand(pane, clean, 1600);
      return { command: clean, format: 'pre', text: res.output || '（已发送到 tmux）', discussion, liveModel: parseLiveTmuxModel(res.paneTail, discussion.agent) || liveModel };
    }
    return { command: clean, format: 'pre', text: 'Codex 离线模式暂不支持 /usage，请在运行中的 tmux 会话内查看。', discussion, liveModel };
  }

  if (cmd === 'context') {
    if (discussion.agent === 'bridge') {
      const res = await bridge.request(route, 'slash', {
        thread: discussion.thread, prompt: '/context', model: discussion.model || null, effort: discussion.effort || null,
      });
      return { command: clean, format: 'markdown', text: res?.output || '（未返回上下文信息）', discussion, liveModel };
    }
    if (discussion.agent === 'claude') {
      if (pane && tmuxLive?.runLiveTmuxCommand) {
        const res = await tmuxLive.runLiveTmuxCommand(pane, '/context', 1800);
        return { command: clean, format: 'pre', text: res.output || '（已发送到 tmux）', discussion, liveModel: parseLiveTmuxModel(res.paneTail, discussion.agent) || liveModel };
      }
      const text = await runLocalClaudeSlash({ thread: discussion.thread, cwd: route?.cwd, command: '/context', model: discussion.model || null, effort: discussion.effort || null });
      return { command: clean, format: 'markdown', text: text || '（未返回上下文信息）', discussion, liveModel };
    }
    if (pane && tmuxLive?.runLiveTmuxCommand) {
      const res = await tmuxLive.runLiveTmuxCommand(pane, '/context', 1600);
      return { command: clean, format: 'pre', text: res.output || '（已发送到 tmux）', discussion, liveModel: parseLiveTmuxModel(res.paneTail, discussion.agent) || liveModel };
    }
    return { command: clean, format: 'pre', text: '当前助手离线模式暂不支持 /context。', discussion, liveModel };
  }

  if (cmd === 'compact') {
    if (discussion.agent === 'bridge') {
      const res = await bridge.request(route, 'slash', {
        thread: discussion.thread, prompt: clean, model: discussion.model || null, effort: discussion.effort || null,
      });
      return { command: clean, format: 'pre', text: res?.output || '⎿  已完成会话上下文压缩。', discussion, liveModel };
    }
    if (pane && tmuxLive?.runLiveTmuxCommand) {
      const res = await tmuxLive.runLiveTmuxCommand(pane, clean, 2500);
      return { command: clean, format: 'pre', text: res.output || `⎿  已向 tmux（${pane.target}）发送 ${clean}。`, discussion, liveModel: parseLiveTmuxModel(res.paneTail, discussion.agent) || liveModel };
    }
    if (discussion.agent === 'agy' && discussion.thread) {
      const text = await runAgySubcommand(agents, ['conversations', 'compact', discussion.thread], 45000);
      return { command: clean, format: 'pre', text: text || '⎿  已完成 AGY 会话压缩。', discussion, liveModel };
    }
    if (discussion.agent === 'claude') {
      const text = await runLocalClaudeSlash({ thread: discussion.thread, cwd: route?.cwd, command: clean, model: discussion.model || null, effort: discussion.effort || null });
      return { command: clean, format: 'pre', text: text || '⎿  已完成 Claude 会话压缩。', discussion, liveModel };
    }
    return { command: clean, format: 'pre', text: '当前离线会话不支持 /compact。', discussion, liveModel };
  }

  // Remaining CLI utility commands: forward to live tmux first, otherwise map to native CLI!
  if (pane && tmuxLive?.runLiveTmuxCommand) {
    const res = await tmuxLive.runLiveTmuxCommand(pane, clean, 1500);
    return {
      command: clean,
      format: 'pre',
      text: res.output || `⎿  已在 tmux（${pane.target}）执行 ${clean}。`,
      discussion,
      liveModel: parseLiveTmuxModel(res.paneTail, discussion.agent) || liveModel,
    };
  }
  if (discussion.agent === 'agy') {
    const agyMap = { agents: ['agents'], mcp: ['mcp', 'list'], changelog: ['changelog'] };
    if (agyMap[cmd]) {
      const text = await runAgySubcommand(agents, agyMap[cmd], 15000);
      return { command: clean, format: 'pre', text: text || '（无输出）', discussion, liveModel };
    }
    return { command: clean, format: 'pre', text: `当前 AGY 为离线状态，/${cmd} 需在运行中的 tmux 会话里执行。`, discussion, liveModel };
  }
  if (discussion.agent === 'bridge') {
    const res = await bridge.request(route, 'slash', {
      thread: discussion.thread, prompt: clean, model: discussion.model || null, effort: discussion.effort || null,
    });
    return { command: clean, format: 'pre', text: res?.output || `⎿  已执行 ${clean}。`, discussion, liveModel };
  }
  if (discussion.agent === 'claude') {
    const text = await runLocalClaudeSlash({ thread: discussion.thread, cwd: route?.cwd, command: clean, model: discussion.model || null, effort: discussion.effort || null });
    return { command: clean, format: 'pre', text: text || `⎿  已执行 ${clean}。`, discussion, liveModel };
  }
  return { command: clean, format: 'pre', text: `当前离线会话暂不支持 /${cmd}。`, discussion, liveModel };
}
