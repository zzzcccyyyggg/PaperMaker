import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { registerReading } from '../lib/reading-jobs.mjs';
import { bridgeWorkspace } from '../lib/bridge.mjs';
import { clearModelCache, normalizeEffort, normalizeModel, parseAgyModelsOutput, parseLiveTmuxModel } from '../lib/models.mjs';

test('parseAgyModelsOutput strips spinner frames and parses both space-padded and tab-separated rows', () => {
  const raw = '\r⠋ Fetching available models...\r⠙ Fetching available models...\rgemini-4-neon-high             Gemini 4 Neon (High)\n' +
    'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)\n' +
    'claude-opus-5-5-high\tClaude Opus 5.5 (High)\n';
  assert.deepEqual(parseAgyModelsOutput(raw), [
    { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
    { id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)' },
    { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
  ]);
});

test('parseLiveTmuxModel extracts AGY footer model and effort cleanly', () => {
  const pane = [
    '──────────────────────────',
    '>',
    '──────────────────────────',
    '? for shortcuts                    auto · Gemini 4 Neon · xhigh',
  ].join('\n');
  assert.deepEqual(parseLiveTmuxModel(pane, 'agy'), { label: 'Gemini 4 Neon', effort: 'xhigh' });
  assert.deepEqual(parseLiveTmuxModel('Model switched to Claude Opus 5.5 (High)\n', 'agy'), { label: 'Claude Opus 5.5 (High)', effort: null });
});

test('normalizeModel and normalizeEffort validate inputs and reset keywords', () => {
  assert.equal(normalizeModel('default'), null);
  assert.equal(normalizeModel('reset'), null);
  assert.equal(normalizeModel('opus[1m]'), 'opus[1m]');
  assert.equal(normalizeModel('claude-opus-5-5'), 'claude-opus-5-5');
  assert.throws(() => normalizeModel('bad model; rm -rf /'), /不支持的字符/);
  assert.equal(normalizeEffort('HIGH'), 'high');
  assert.equal(normalizeEffort('default'), null);
  assert.throws(() => normalizeEffort('turbo'), /推理深度仅支持/);
});

test('Bridge discussions persist model/effort, list models, and forward them on run', async t => {
  clearModelCache();
  const dir = await mkdtemp(path.join(os.tmpdir(), 'reader-models-bridge-'));
  const cwd = path.join(dir, 'paper-rewrite'), thread = randomUUID(), identity = { profile: 'fixture-models', device: randomUUID() };
  const route = { ...identity, cwd, workspace: bridgeWorkspace({ cwd }) };
  const calls = [];
  const bridge = {
    route: async () => ({ ...identity, cwd }),
    request: async (target, action, args = {}) => {
      calls.push({ target, action, args });
      if (action === 'models') {
        return {
          defaultModel: 'opus',
          defaultEffort: null,
          models: [{ id: 'opus', label: 'Opus' }, { id: 'sonnet', label: 'Sonnet' }],
          efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        };
      }
      if (action === 'slash') {
        if (args.prompt === '/usage') return { output: 'Current session: 56% used' };
        if (args.prompt === '/context') return { output: '## Context Usage\n\n**Tokens:** 4.3k / 1m' };
        if (args.prompt === '/model') return { output: 'Current model: `Opus 5.5`' };
        return { output: 'ok:' + args.prompt };
      }
      const state = { route, current: true, live: false, terminal: null };
      if (action === 'run') return { answer: 'Answer using ' + (args.model || 'default') + '/' + (args.effort || 'default') };
      return state;
    },
  };
  const app = Fastify(), stop = registerReading(app, { project: id => ({ id, path: dir }) }, dir, { close() {} }, bridge);
  t.after(async () => { clearModelCache(); await stop(); await app.close(); await rm(dir, { recursive: true, force: true }); });
  const req = (suffix, b) => app.inject({ url: '/api/mobile/projects/p' + suffix, method: b ? 'POST' : 'GET', payload: b });

  const d = (await req('/discussions', { id: randomUUID(), agent: 'bridge', thread, title: 'Bridge test', route })).json();
  const catalog = (await req('/discussions/' + d.id + '/models')).json();
  assert.equal(catalog.defaultModel, 'opus');
  assert.equal(catalog.currentModel, null);
  assert.deepEqual(catalog.models.map(m => m.id), ['opus', 'sonnet']);

  // Inline /usage, /context, /model, /model sonnet via /slash endpoint
  const usageRes = (await req('/discussions/' + d.id + '/slash', { command: '/usage' })).json();
  assert.equal(usageRes.format, 'pre');
  assert.match(usageRes.text, /56% used/);
  const ctxRes = (await req('/discussions/' + d.id + '/slash', { command: '/context' })).json();
  assert.equal(ctxRes.format, 'markdown');
  assert.match(ctxRes.text, /Context Usage/);
  const listModelRes = (await req('/discussions/' + d.id + '/slash', { command: '/model' })).json();
  assert.match(listModelRes.text, /Current model: `Opus 5\.5`/);
  assert.ok(listModelRes.actions.some(a => a.command === '/model sonnet'));
  const switchViaSlash = (await req('/discussions/' + d.id + '/slash', { command: '/model sonnet' })).json();
  assert.equal(switchViaSlash.discussion.model, 'sonnet');
  const effortViaSlash = (await req('/discussions/' + d.id + '/slash', { command: '/effort high' })).json();
  assert.equal(effortViaSlash.discussion.effort, 'high');

  // Claude/Bridge rejects effort=none
  assert.equal((await req('/discussions/' + d.id + '/model', { effort: 'none' })).statusCode, 400);

  const turn = await req('/turns', { id: randomUUID(), discussion: d.id, prompt: 'Check section 2', materials: [] });
  assert.equal(turn.statusCode, 200);
  const runCall = calls.find(c => c.action === 'run');
  assert.equal(runCall.args.model, 'sonnet');
  assert.equal(runCall.args.effort, 'high');

  const resetRes = (await req('/discussions/' + d.id + '/slash', { command: '/model default' })).json();
  assert.equal(resetRes.discussion.model, null);
  const resetEff = (await req('/discussions/' + d.id + '/slash', { command: '/effort default' })).json();
  assert.equal(resetEff.discussion.effort, null);
});

test('Live tmux discussion maps /model, /status, and /tmux commands inline', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'reader-models-tmux-'));
  const thread = randomUUID();
  const sent = [];
  const fakePane = { socketName: 'default', socketPath: '/tmp/tmux-test/default', session: 'paper', target: 'paper:0.0', paneId: '%0' };
  const tmuxLive = {
    findLiveTmuxPane: async () => fakePane,
    captureTmuxPane: async () => '? for shortcuts    auto · Gemini 4 Neon · xhigh\n',
    runLiveTmuxCommand: async (_pane, cmd) => {
      sent.push(cmd);
      return {
        output: cmd.startsWith('/model ') ? 'Model switched to Claude Opus 5.5 (High)' : 'CLI output for ' + cmd,
        paneTail: '? for shortcuts    auto · Claude Opus 5.5 · high\n',
      };
    },
    runLiveTmuxTurn: async () => 'ok',
  };
  const provider = {
    agy: { locate: () => dir, isOpen: async () => false, history: async () => [] },
    check: async () => ({ cwd: dir }),
    history: async () => [],
    close() {},
  };
  const app = Fastify(), stop = registerReading(app, { project: id => ({ id, path: dir }) }, dir, provider, undefined, tmuxLive);
  t.after(async () => { await stop(); await app.close(); await rm(dir, { recursive: true, force: true }); });
  const req = (suffix, b) => app.inject({ url: '/api/mobile/projects/p' + suffix, method: b ? 'POST' : 'GET', payload: b });

  const d = (await req('/discussions', { id: randomUUID(), agent: 'agy', thread, title: 'AGY live', cwd: dir })).json();
  const msgs = (await req('/discussions/' + d.id + '/messages')).json();
  assert.deepEqual(msgs.liveModel, { label: 'Gemini 4 Neon', effort: 'xhigh' });

  const switched = (await req('/discussions/' + d.id + '/slash', { command: '/model claude-opus-5-5-high' })).json();
  assert.match(switched.text, /Model switched to Claude Opus 5\.5/);
  assert.deepEqual(switched.liveModel, { label: 'Claude Opus 5.5', effort: 'high' });

  const statusRes = (await req('/discussions/' + d.id + '/slash', { command: '/status' })).json();
  assert.match(statusRes.text, /CLI output for \/status/);
  assert.deepEqual(sent, ['/model claude-opus-5-5-high', '/status']);
});
