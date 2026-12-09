import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export const VALID_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]-]{0,119}$/;
export const VALID_EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const CACHE_TTL_MS = 5 * 60 * 1000;

export function normalizeModel(value) {
  if (value === null || value === undefined || value === '' || value === 'default' || value === 'reset') return null;
  if (typeof value !== 'string') throw Object.assign(new Error('模型名称无效。'), { statusCode: 400 });
  const trimmed = value.trim();
  if (!trimmed || trimmed === 'default' || trimmed === 'reset') return null;
  if (!VALID_MODEL_RE.test(trimmed)) throw Object.assign(new Error('模型名称包含不支持的字符。'), { statusCode: 400 });
  return trimmed;
}

export function normalizeEffort(value) {
  if (value === null || value === undefined || value === '' || value === 'default' || value === 'reset') return null;
  if (typeof value !== 'string') throw Object.assign(new Error('推理深度无效。'), { statusCode: 400 });
  const trimmed = value.trim().toLowerCase();
  if (!trimmed || trimmed === 'default' || trimmed === 'reset') return null;
  if (!VALID_EFFORTS.includes(trimmed)) {
    throw Object.assign(new Error('推理深度仅支持：' + VALID_EFFORTS.join(' / ') + '。'), { statusCode: 400 });
  }
  return trimmed;
}

export function stripAnsi(text) {
  return String(text || '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

export function parseAgyModelsOutput(raw) {
  const models = [];
  const seen = new Set();
  for (const rawLine of stripAnsi(raw).split('\n')) {
    const line = rawLine.split('\r').at(-1)?.trim() || '';
    if (!line || /Fetching available models/i.test(line)) continue;
    const match = /^([A-Za-z0-9][A-Za-z0-9._:/-]{1,100})(?:\t+|\s{2,})(.+)$/.exec(line);
    if (!match) continue;
    const id = match[1].trim();
    const label = match[2].trim();
    if (!seen.has(id)) {
      seen.add(id);
      models.push({ id, label });
    }
  }
  return models;
}

export function parseLiveTmuxModel(paneText, agent) {
  const lines = stripAnsi(paneText)
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean);
  if (!lines.length) return null;
  const tail = lines.slice(-12).reverse();
  if (agent === 'agy') {
    for (const line of tail) {
      const m = /(?:^|\s)(?:auto|plan|accept-edits|manual)\s+·\s+(.+?)(?:\s+·\s+(none|low|medium|high|xhigh|max))?$/i.exec(line);
      if (m) return { label: m[1].trim(), effort: m[2]?.toLowerCase() || null };
      const sw = /Model (?:switched to|already set to)\s+(.+?)$/i.exec(line);
      if (sw) return { label: sw[1].trim(), effort: null };
    }
  }
  if (agent === 'claude') {
    for (const line of tail) {
      const m = /\b(claude-[a-z0-9.-]+|opus(?:\[1m\])?|sonnet(?:\[1m\])?|haiku)\b/i.exec(line);
      if (m) return { label: m[1], effort: null };
    }
  }
  if (agent === 'codex') {
    for (const line of tail) {
      const m = /\b(gpt-[a-z0-9.-]+|o[1-9][a-z0-9.-]*)\b/i.exec(line);
      if (m) return { label: m[1], effort: null };
    }
  }
  return null;
}

function dedupeModels(list) {
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (!item?.id || seen.has(item.id)) continue;
    seen.add(item.id);
    out.push({ id: item.id, label: item.label || item.id });
  }
  return out;
}

async function readJsonFile(filePath) {
  try { return JSON.parse(await fs.readFile(filePath, 'utf8')); } catch { return null; }
}

async function listLocalClaudeModels() {
  const dir = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  const [settings, stats] = await Promise.all([
    readJsonFile(path.join(dir, 'settings.json')),
    readJsonFile(path.join(dir, 'stats-cache.json')),
  ]);
  const defaultModel = typeof settings?.model === 'string' ? settings.model : null;
  const items = [
    { id: 'opus', label: 'Opus（最新别名）' },
    { id: 'sonnet', label: 'Sonnet（最新别名）' },
    { id: 'haiku', label: 'Haiku（快速别名）' },
  ];
  if (defaultModel && !items.some(m => m.id === defaultModel)) {
    items.unshift({ id: defaultModel, label: defaultModel + '（默认）' });
  }
  for (const key of Object.keys(settings?.modelSettings || {})) {
    items.push({ id: key, label: key });
  }
  for (const key of Object.keys(stats?.modelUsage || {})) {
    items.push({ id: key, label: key });
  }
  return {
    agent: 'claude',
    defaultModel,
    defaultEffort: null,
    models: dedupeModels(items),
    efforts: CLAUDE_EFFORTS,
    supportsEffort: true,
    customAllowed: true,
  };
}

async function listCodexModels() {
  const dir = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const [cache, configText] = await Promise.all([
    readJsonFile(path.join(dir, 'models_cache.json')),
    fs.readFile(path.join(dir, 'config.toml'), 'utf8').catch(() => ''),
  ]);
  const defaultModel = /^\s*model\s*=\s*"([^"]+)"/m.exec(configText)?.[1] || null;
  const defaultEffort = /^\s*model_reasoning_effort\s*=\s*"([^"]+)"/m.exec(configText)?.[1] || null;
  const items = [];
  if (defaultModel) items.push({ id: defaultModel, label: defaultModel + '（默认）' });
  for (const m of cache?.models || []) {
    if (typeof m?.slug === 'string' && m.slug) {
      items.push({ id: m.slug, label: m.display_name ? `${m.display_name} (${m.slug})` : m.slug });
    }
  }
  if (!items.length) {
    items.push(
      { id: 'gpt-5.4', label: 'GPT-5.4' },
      { id: 'o3', label: 'o3' },
    );
  }
  return {
    agent: 'codex',
    defaultModel,
    defaultEffort,
    models: dedupeModels(items),
    efforts: CLAUDE_EFFORTS,
    supportsEffort: true,
    customAllowed: true,
  };
}

async function listAgyModels(agents) {
  const bin = agents?.agy?.bin || path.join(os.homedir(), '.local/bin/agy');
  const dataDir = agents?.agy?.dataDir || path.join(os.homedir(), '.gemini/antigravity-cli');
  const [settings, cliRes] = await Promise.all([
    readJsonFile(path.join(dataDir, 'settings.json')),
    exec(bin, ['models'], { timeout: 12000, maxBuffer: 2 * 1024 * 1024, env: { ...process.env, NO_COLOR: '1' } })
      .then(r => (r.stdout || '') + '\n' + (r.stderr || ''))
      .catch(() => ''),
  ]);
  const defaultModel = typeof settings?.model === 'string' ? settings.model : null;
  const models = parseAgyModelsOutput(cliRes);
  return {
    agent: 'agy',
    defaultModel,
    defaultEffort: null,
    models,
    efforts: VALID_EFFORTS,
    supportsEffort: true,
    customAllowed: true,
  };
}

const catalogCache = new Map();

export function clearModelCache() {
  catalogCache.clear();
}

export async function listAgentModels({ agent, route, agents, bridge, refresh = false }) {
  const key = agent === 'bridge' ? `bridge:${route?.profile || 'default'}` : agent;
  const hit = catalogCache.get(key);
  if (!refresh && hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;

  let value;
  if (agent === 'agy') {
    value = await listAgyModels(agents);
  } else if (agent === 'bridge') {
    const res = await bridge.request(route, 'models');
    value = {
      agent: 'bridge',
      defaultModel: res?.defaultModel || null,
      defaultEffort: res?.defaultEffort || null,
      models: dedupeModels(res?.models || []),
      efforts: Array.isArray(res?.efforts) && res.efforts.length ? res.efforts : CLAUDE_EFFORTS,
      supportsEffort: true,
      customAllowed: true,
    };
  } else if (agent === 'claude') {
    value = await listLocalClaudeModels();
  } else {
    value = await listCodexModels();
  }
  catalogCache.set(key, { at: Date.now(), value });
  return value;
}
