import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import Fastify from 'fastify';
import { Agy } from '../lib/agy.mjs';
import { Assistants } from '../lib/assistants.mjs';
import { registerReading } from '../lib/reading-jobs.mjs';
import {
  buildDescendantMap,
  collectDescendants,
  detectLiveTmuxBusy,
  formatLivePrompt,
  inspectTmuxPaneStatus,
  parseAgyTranscriptDelta,
  readAppendedUtf8,
  runLiveTmuxTurn,
  sendToTmuxPane,
} from '../lib/tmux-live.mjs';

const exec = promisify(execFile);

test('tmux-live helpers format prompts, walk process trees and read appended AGY transcript lines safely', async t => {
  assert.equal(formatLivePrompt('  你好  ', []), '你好');
  const withExcerpt = formatLivePrompt('解释这段', [{ label: '正文段落', file: 'sections/intro.tex', line: 12, text: 'line1\nline2' }]);
  assert.match(withExcerpt, /解释这段/);
  assert.match(withExcerpt, /\[附带论文摘录\]/);
  assert.match(withExcerpt, /sections\/intro\.tex L12/);
  assert.match(withExcerpt, /> line1\n> line2/);

  const { children, commByPid } = buildDescendantMap('  100 1 bash\n  200 100 node\n  300 200 agy\n  400 1 other\n');
  assert.deepEqual(collectDescendants(100, children).sort((a, b) => a - b), [100, 200, 300]);
  assert.equal(commByPid.get(300), 'agy');

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-tr-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'transcript_full.jsonl');
  await fs.writeFile(file, '{"step_index":1,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","content":"hi"}\n');
  const initStat = await fs.stat(file);
  // Append one complete line plus an incomplete trailing line
  const extra = '{"step_index":2,"source":"MODEL","type":"PLANNER_RESPONSE","status":"DONE","content":"done!"}\n{"incomplete":';
  await fs.appendFile(file, extra);
  const delta = await readAppendedUtf8(file, initStat.size);
  const events = parseAgyTranscriptDelta(delta.text);
  assert.equal(events.length, 1);
  assert.equal(events[0].content, 'done!');
  assert.ok(delta.nextOffset < initStat.size + Buffer.byteLength(extra));
});

test('registerReading routes live tmux sessions without 409 and supports writable full-tool mode for idle AGY', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-live-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'paper');
  await fs.mkdir(root, { recursive: true });
  const idleId = randomUUID(), liveId = randomUUID();
  const db = new DatabaseSync(path.join(dir, 'conversation_summaries.db'));
  db.exec('CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY,workspace_uris TEXT,last_modified_time TEXT,title TEXT,preview TEXT)');
  db.prepare('INSERT INTO conversation_summaries VALUES(?,?,?,?,?)').run(idleId, JSON.stringify([pathToFileURL(root).href]), '2026-12-07 10:00:00+00:00', 'Idle', 'Preview');
  db.prepare('INSERT INTO conversation_summaries VALUES(?,?,?,?,?)').run(liveId, JSON.stringify([pathToFileURL(root).href]), '2026-12-07 10:01:00+00:00', 'Live', 'Preview');
  db.close();

  for (const cid of [idleId, liveId]) {
    const logs = path.join(dir, 'brain', cid, '.system_generated', 'logs');
    await fs.mkdir(logs, { recursive: true });
    await fs.writeFile(path.join(logs, 'transcript_full.jsonl'),
      JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>Init</USER_REQUEST>' }) + '\n' +
      JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Ready' }) + '\n');
  }

  const bin = path.join(dir, 'agy-fake');
  const cli = [
    '#!/usr/bin/env node',
    `const fs=require('node:fs'),args=process.argv.slice(2),[idleId,liveId]=${JSON.stringify([idleId, liveId])};`,
    "if(args[0]==='conversations'){console.log(idleId+'  1 MB  2026-12-07 10:00  idle  Idle');console.log(liveId+'  1 MB  2026-12-07 10:01  active  Live');process.exit();}",
    "const input=JSON.parse(fs.readFileSync(0,'utf8')).message.content;",
    "const native=args[args.indexOf('--conversation')+1];",
    "const isWritable=args.includes('--dangerously-skip-permissions') && args.includes('auto') && !args.includes('--settings');",
    "console.log(JSON.stringify({event:'init',conversation_id:native}));",
    "console.log(JSON.stringify({event:'result',result:{conversation_id:native,status:'SUCCESS',response:(isWritable?'WRITABLE:':'READONLY:')+input}}));",
  ].join('\n');
  await fs.writeFile(bin, cli, { mode: 0o700 });

  const injected = [];
  const fakePane = { socketName: 'default', socketPath: '/tmp/tmux-test/default', session: 'paper', windowIndex: '0', paneIndex: '0', paneId: '%1', target: 'paper:0.0' };
  const mockTmux = {
    findLiveTmuxPane: async ({ agent, thread }) => (agent === 'agy' && thread.toLowerCase() === liveId.toLowerCase() ? fakePane : null),
    runLiveTmuxTurn: async ({ prompt, materials, pane, onProgress }) => {
      injected.push({ prompt, materials, target: pane.target });
      onProgress?.({ stage: '终端正在执行：write_file…', preview: '正在修改…' });
      return 'TMUX_OK:' + prompt;
    },
  };

  const app = Fastify();
  const agy = new Agy({ bin, dataDir: dir });
  const stop = registerReading(app, { project: id => ({ id, path: root }) }, dir, new Assistants(agy), undefined, mockTmux);
  t.after(async () => { await stop(); await app.close(); });
  const api = (suffix, body) => app.inject({ url: '/api/mobile/projects/p' + suffix, method: body ? 'POST' : 'GET', payload: body });

  // 1. Live tmux session: /messages exposes liveTmux, /turns injects and completes cleanly
  const liveDisc = (await api('/discussions', { id: randomUUID(), agent: 'agy', title: 'LiveTmux', thread: liveId })).json();
  const liveMsgs = (await api(`/discussions/${liveDisc.id}/messages`)).json();
  assert.equal(liveMsgs.live, true);
  assert.equal(liveMsgs.liveTmux.target, 'paper:0.0');

  const liveTurnId = randomUUID();
  const liveStart = await api('/turns', { id: liveTurnId, discussion: liveDisc.id, prompt: '重画图一', materials: [] });
  assert.equal(liveStart.statusCode, 200);
  await new Promise(r => setTimeout(r, 60));
  const liveDone = (await api(`/turns/${liveTurnId}`)).json();
  assert.equal(liveDone.status, 'done');
  assert.equal(liveDone.answer, 'TMUX_OK:重画图一');
  assert.equal(injected.length, 1);
  assert.equal(injected[0].target, 'paper:0.0');

  // 2. Idle AGY session: writable=false stays read-only, writable=true enables full-tool flags & clean prompt
  const idleDisc = (await api('/discussions', { id: randomUUID(), agent: 'agy', title: 'IdleAgy', thread: idleId })).json();
  const roTurnId = randomUUID();
  assert.equal((await api('/turns', { id: roTurnId, discussion: idleDisc.id, prompt: '解释定义', materials: [], writable: false })).statusCode, 200);
  for (let i = 0; i < 30; i++) {
    const tState = (await api(`/turns/${roTurnId}`)).json();
    if (tState.status !== 'running') {
      assert.equal(tState.status, 'done');
      assert.match(tState.answer, /^READONLY:请延续这条对话/);
      break;
    }
    await new Promise(r => setTimeout(r, 30));
  }

  const rwTurnId = randomUUID();
  assert.equal((await api('/turns', { id: rwTurnId, discussion: idleDisc.id, prompt: '改写 intro.tex', materials: [], writable: true })).statusCode, 200);
  for (let i = 0; i < 30; i++) {
    const tState = (await api(`/turns/${rwTurnId}`)).json();
    if (tState.status !== 'running') {
      assert.equal(tState.status, 'done');
      assert.equal(tState.answer, 'WRITABLE:改写 intro.tex');
      break;
    }
    await new Promise(r => setTimeout(r, 30));
  }
});

test('sendToTmuxPane delivers UTF-8 multi-line text cleanly into a real tmux pane', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-tmux-real-'));
  const sock = path.join(dir, 'sock');
  const out = path.join(dir, 'captured.txt');
  t.after(async () => {
    await exec('tmux', ['-S', sock, 'kill-server']).catch(() => {});
    await fs.rm(dir, { recursive: true, force: true });
  });
  await exec('tmux', ['-S', sock, 'new-session', '-d', '-s', 'test', `cat > '${out}'`]);
  const { stdout } = await exec('tmux', ['-S', sock, 'list-panes', '-t', 'test', '-F', '#{pane_id}']);
  const paneId = stdout.trim();
  const payload = '第一行：把 \\ref{fig:rfcomm} 改清晰\n第二行：保留英文术语';
  await sendToTmuxPane({ socketPath: sock, paneId }, payload);
  await new Promise(r => setTimeout(r, 250));
  const captured = await fs.readFile(out, 'utf8');
  assert.ok(captured.includes('第一行：把 \\ref{fig:rfcomm} 改清晰'), 'first line delivered');
  assert.ok(captured.includes('第二行：保留英文术语'), 'second line delivered');
});

test('runLiveTmuxTurn uses activity-based watchdog, supports resumeOnly reconnect, and detects live busy state', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-watch-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const cid = randomUUID();
  const logs = path.join(dir, 'brain', cid, '.system_generated', 'logs');
  await fs.mkdir(logs, { recursive: true });
  const trFile = path.join(logs, 'transcript_full.jsonl');
  await fs.writeFile(trFile, '');

  const fakePane = { socketName: 'default', socketPath: '/tmp/fake', session: 'paper', paneId: '%1', target: 'paper:0.0' };

  // 1. Pane status detection for AGY live thinking vs idle
  const busyPane = inspectTmuxPaneStatus('> 问题\n▸ Thought for 33s, 2.7k tokens\n──────────\n>\n──────────\n? for shortcuts   auto · Gemini 4 Neon', 'agy');
  assert.equal(busyPane.busy, true);
  assert.match(busyPane.stage, /Thought for 33s/);
  const idlePane = inspectTmuxPaneStatus('已完成修改。\n──────────\n>\n──────────\n? for shortcuts   auto · Gemini 4 Neon', 'agy');
  assert.equal(idlePane.busy, false);

  // 2. Activity watchdog stays alive past idleTimeoutMs when tool events keep arriving
  const stages = [];
  let sentCount = 0;
  const controller = new AbortController();
  const promise = runLiveTmuxTurn({
    agent: 'agy',
    thread: cid,
    pane: fakePane,
    prompt: '长任务',
    materials: [],
    signal: controller.signal,
    agyDataDir: dir,
    idleTimeoutMs: 140,
    maxTimeoutMs: 2000,
    pollMs: 25,
    paneHeartbeatMs: 40,
    onProgress: p => stages.push(p.stage),
    captureFn: async () => '──────────\n>\n',
    sendFn: async () => { sentCount++; },
    interruptFn: async () => {},
  });

  await new Promise(r => setTimeout(r, 40));
  await fs.appendFile(trFile, JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>长任务</USER_REQUEST>' }) + '\n');
  await new Promise(r => setTimeout(r, 75));
  await fs.appendFile(trFile, JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command' }], content: '' }) + '\n');
  await new Promise(r => setTimeout(r, 75));
  // Already past 190ms > idleTimeoutMs(140ms), but still active!
  const midBusy = await detectLiveTmuxBusy({ agent: 'agy', thread: cid, pane: fakePane, agyDataDir: dir, paneTail: '' });
  assert.equal(midBusy.busy, true);
  assert.match(midBusy.stage, /run_command/);
  await fs.appendFile(trFile, JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '全部改好了！' }) + '\n');

  const answer = await promise;
  assert.equal(answer, '全部改好了！');
  assert.equal(sentCount, 1);
  assert.ok(stages.some(s => /run_command/.test(s)));

  // 3. After completion, detectLiveTmuxBusy reports idle, and resumeOnly with matching expectedPrompt returns immediately without sending
  const afterBusy = await detectLiveTmuxBusy({ agent: 'agy', thread: cid, pane: fakePane, agyDataDir: dir, paneTail: '' });
  assert.equal(afterBusy.busy, false);

  const immediate = await runLiveTmuxTurn({
    agent: 'agy',
    thread: cid,
    pane: fakePane,
    prompt: '',
    resumeOnly: true,
    expectedPrompt: '长任务',
    signal: new AbortController().signal,
    agyDataDir: dir,
    captureFn: async () => '',
    sendFn: async () => { throw new Error('must not send in resumeOnly'); },
    interruptFn: async () => {},
  });
  assert.equal(immediate, '全部改好了！');

  // 4. Silence longer than idleTimeoutMs fails with actionable reconnect message
  await assert.rejects(
    () => runLiveTmuxTurn({
      agent: 'agy',
      thread: cid,
      pane: fakePane,
      prompt: '静默任务',
      signal: new AbortController().signal,
      agyDataDir: dir,
      idleTimeoutMs: 70,
      maxTimeoutMs: 500,
      pollMs: 20,
      paneHeartbeatMs: 30,
      captureFn: async () => 'static pane',
      sendFn: async () => {},
      interruptFn: async () => {},
    }),
    /已暂停自动跟踪.*重新连接跟踪/,
  );
});

test('PaperMaker reconnect endpoint re-attaches without re-sending and suppresses stale timeout bubbles once answered', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-recon-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'paper');
  await fs.mkdir(root, { recursive: true });
  const liveId = randomUUID();
  const db = new DatabaseSync(path.join(dir, 'conversation_summaries.db'));
  db.exec('CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY,workspace_uris TEXT,last_modified_time TEXT,title TEXT,preview TEXT)');
  db.prepare('INSERT INTO conversation_summaries VALUES(?,?,?,?,?)').run(liveId, JSON.stringify([pathToFileURL(root).href]), '2026-12-07 10:01:00+00:00', 'Reconnect', 'Preview');
  db.close();
  const logs = path.join(dir, 'brain', liveId, '.system_generated', 'logs');
  await fs.mkdir(logs, { recursive: true });
  const trFile = path.join(logs, 'transcript_full.jsonl');
  await fs.writeFile(trFile,
    JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>开始写引言</USER_REQUEST>' }) + '\n' +
    JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'edit_file' }], content: '' }) + '\n');

  const fakePane = { socketName: 'default', socketPath: '/tmp/fake', session: 'paper', paneId: '%1', target: 'paper:0.0' };
  let callMode = 'timeout';
  let interrupted = 0;
  const seenCalls = [];
  const mockTmux = {
    findLiveTmuxPane: async ({ agent, thread }) => (agent === 'agy' && thread.toLowerCase() === liveId.toLowerCase() ? fakePane : null),
    captureTmuxPane: async () => '> 开始写引言\n▸ Thought for 18s\n──────────\n>\n',
    detectLiveTmuxBusy: async opts => detectLiveTmuxBusy({ ...opts, agyDataDir: dir }),
    interruptTmuxPane: async () => { interrupted++; },
    runLiveTmuxTurn: async opts => {
      seenCalls.push({ resumeOnly: Boolean(opts.resumeOnly), expectedPrompt: opts.expectedPrompt || '' });
      if (callMode === 'timeout') {
        throw new Error('终端已持续 25 分钟无新输出，已暂停自动跟踪；可点「重新连接跟踪」。');
      }
      await fs.appendFile(trFile, JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '引言已完成！' }) + '\n');
      return '引言已完成！';
    },
  };

  const app = Fastify();
  const agy = new Agy({ bin: '/bin/false', dataDir: dir });
  const stop = registerReading(app, { project: id => ({ id, path: root }) }, dir, new Assistants(agy), undefined, mockTmux);
  t.after(async () => { await stop(); await app.close(); });
  const api = (suffix, body) => app.inject({ url: '/api/mobile/projects/p' + suffix, method: body !== undefined ? 'POST' : 'GET', payload: body });

  const disc = (await api('/discussions', { id: randomUUID(), agent: 'agy', title: 'ReconnectTest', thread: liveId })).json();
  const turnId = randomUUID();
  assert.equal((await api('/turns', { id: turnId, discussion: disc.id, prompt: '开始写引言', materials: [] })).statusCode, 200);
  await new Promise(r => setTimeout(r, 40));

  // Timed out -> status bubble has canReconnect: true, and tmuxBusy is detected
  const afterTimeout = (await api(`/discussions/${disc.id}/messages`)).json();
  assert.equal(afterTimeout.tmuxBusy?.busy, true);
  const statusMsg = afterTimeout.messages.find(m => m.role === 'status');
  assert.ok(statusMsg, 'timeout status should be visible while unanswered');
  assert.equal(statusMsg.canReconnect, true);

  // Live screen & interrupt endpoints work
  const scr = (await api(`/discussions/${disc.id}/tmux-screen`)).json();
  assert.equal(scr.alive, true);
  assert.match(scr.screen, /Thought for 18s/);
  assert.equal((await api(`/discussions/${disc.id}/tmux-interrupt`, {})).statusCode, 200);
  assert.equal(interrupted, 1);

  // Now click reconnect -> reuses turn, runs with resumeOnly: true, completes and hides status bubble
  callMode = 'complete';
  const recon = (await api(`/discussions/${disc.id}/reconnect`, {})).json();
  assert.equal(recon.id, turnId);
  assert.equal(recon.reattached, true);
  await new Promise(r => setTimeout(r, 50));

  assert.equal(seenCalls.at(-1).resumeOnly, true);
  assert.equal(seenCalls.at(-1).expectedPrompt, '开始写引言');

  const afterDone = (await api(`/discussions/${disc.id}/messages`)).json();
  assert.equal(afterDone.messages.some(m => m.role === 'status'), false, 'stale timeout status should disappear once answered');
  assert.equal(afterDone.messages.at(-1).role, 'assistant');
  assert.equal(afterDone.messages.at(-1).text, '引言已完成！');

  // AGY conversation scratch/artifact files under brain/<thread> are previewable online, while secrets outside/inside remain blocked
  const scratchDir = path.join(dir, 'brain', liveId, 'scratch', 'ds-task-0004');
  await fs.mkdir(scratchDir, { recursive: true });
  const cotFile = path.join(scratchDir, 'cot-trace.md');
  await fs.writeFile(cotFile, '# Raw CoT Trace\n\nLine 2\n');
  await fs.writeFile(path.join(scratchDir, '.env'), 'SECRET=1\n');
  await fs.writeFile(path.join(dir, 'oauth_creds.json'), '{"token":"secret"}\n');

  const okCot = await api(`/discussions/${disc.id}/file-preview?path=${encodeURIComponent(cotFile)}`);
  assert.equal(okCot.statusCode, 200);
  assert.equal(okCot.json().basename, 'cot-trace.md');
  assert.equal(okCot.json().relativePath, 'scratch/ds-task-0004/cot-trace.md');
  assert.equal(okCot.json().lines[0].text, '# Raw CoT Trace');

  const blockedInner = await api(`/discussions/${disc.id}/file-preview?path=${encodeURIComponent(path.join(scratchDir, '.env'))}`);
  assert.equal(blockedInner.statusCode, 403);
  const blockedOuter = await api(`/discussions/${disc.id}/file-preview?path=${encodeURIComponent(path.join(dir, 'oauth_creds.json'))}`);
  assert.equal(blockedOuter.statusCode, 403);
});
