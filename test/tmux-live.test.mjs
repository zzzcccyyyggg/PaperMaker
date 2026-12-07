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
  formatLivePrompt,
  parseAgyTranscriptDelta,
  readAppendedUtf8,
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
