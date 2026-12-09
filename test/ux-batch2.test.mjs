import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import { normalizeRoots, readCodePreview, resolveScopedMedia, resolveScopedPdf } from '../lib/file-preview.mjs';
import { registerReading } from '../lib/reading-jobs.mjs';
import { extractLatexErrors } from '../public/pdf.mjs';

test('file preview reads line windows safely and blocks escapes, secrets and binaries', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-preview-'));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-outside-'));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });

  const codePath = path.join(dir, 'src', 'info_task.py');
  await fs.mkdir(path.dirname(codePath), { recursive: true });
  const sourceLines = Array.from({ length: 160 }, (_, i) => `line_${i + 1} = ${i + 1}`);
  await fs.writeFile(codePath, sourceLines.join('\n') + '\n');

  await fs.writeFile(path.join(dir, '.env'), 'SECRET=1\n');
  await fs.mkdir(path.join(dir, '.git'), { recursive: true });
  await fs.writeFile(path.join(dir, '.git', 'config'), '[core]\n');
  await fs.writeFile(path.join(dir, 'bin.dat'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01]));
  await fs.writeFile(path.join(dir, 'paper.pdf'), '%PDF-1.7\n1 0 obj\n<<>>\nendobj\n');
  await fs.writeFile(path.join(dir, 'fake.pdf'), 'not actually a pdf');
  await fs.writeFile(path.join(outside, 'secret.txt'), 'outside');
  await fs.symlink(path.join(outside, 'secret.txt'), path.join(dir, 'escape.txt'));

  const roots = await normalizeRoots([dir]);
  const slice = await readCodePreview(codePath, roots, { line: 83, endLine: 96 });
  assert.equal(slice.relativePath, 'src/info_task.py');
  assert.equal(slice.highlightStart, 83);
  assert.equal(slice.highlightEnd, 96);
  assert.equal(slice.startLine, 63);
  assert.equal(slice.hasBefore, true);
  assert.equal(slice.hasAfter, true);
  assert.ok(slice.lines.some(l => l.number === 83 && l.text === 'line_83 = 83'));

  const relSlice = await readCodePreview('src/info_task.py', roots, { startLine: 1, maxLines: 25 });
  assert.equal(relSlice.startLine, 1);
  assert.equal(relSlice.endLine, 25);
  assert.equal(relSlice.hasBefore, false);
  assert.equal(relSlice.hasAfter, true);

  await assert.rejects(readCodePreview(path.join(dir, '.env'), roots), { statusCode: 403 });
  await assert.rejects(readCodePreview(path.join(dir, '.git', 'config'), roots), { statusCode: 403 });
  await assert.rejects(readCodePreview(path.join(dir, 'escape.txt'), roots), { statusCode: 403 });
  await assert.rejects(readCodePreview(path.join(outside, 'secret.txt'), roots), { statusCode: 403 });
  await assert.rejects(readCodePreview(path.join(dir, 'bin.dat'), roots), { statusCode: 415 });

  const pdfInfo = await resolveScopedPdf(path.join(dir, 'paper.pdf'), roots);
  assert.equal(pdfInfo.basename, 'paper.pdf');
  await assert.rejects(resolveScopedPdf(path.join(dir, 'fake.pdf'), roots), { statusCode: 400 });
});

test('discussions support scoped file preview, history pagination, live progress and deletion', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-batch2-'));
  const work = path.join(dir, 'work');
  await fs.mkdir(work, { recursive: true });
  await fs.writeFile(path.join(work, 'sample.c'), 'int main() {\n  return 0;\n}\n');
  await fs.writeFile(path.join(work, 'out.pdf'), '%PDF-1.5\n%test\n');
  await fs.writeFile(path.join(work, '.env'), 'TOKEN=secret\n');

  const nativeHistory = Array.from({ length: 40 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    text: 'Message #' + (i + 1),
  }));
  let releaseTurn;
  const turnGate = new Promise(resolve => { releaseTurn = resolve; });
  const provider = {
    check: async () => ({}),
    history: async (_p, _a, _t, limit = 32) => nativeHistory.slice(-limit),
    run: async (_p, _job, _prompt, _signal, onThread, onProgress) => {
      onThread(nativeId);
      onProgress?.({ stage: 'AGY 正在生成回答…', preview: '部分流式预览' });
      await turnGate;
      return '最终完整回答';
    },
    close() {},
  };

  const nativeId = randomUUID(), discussionId = randomUUID(), turnId = randomUUID();
  const app = Fastify();
  const stop = registerReading(app, { project: id => ({ id, path: work }) }, dir, provider);
  t.after(async () => {
    releaseTurn?.();
    await stop();
    await app.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const api = (suffix, body) => app.inject({
    method: body === undefined ? 'GET' : 'POST',
    url: '/api/mobile/projects/p' + suffix,
    payload: body,
  });

  const created = (await api('/discussions', { id: discussionId, agent: 'codex', title: 'Batch2', thread: nativeId, cwd: work })).json();
  assert.equal(created.id, discussionId);

  // History paging
  const page1 = (await api(`/discussions/${discussionId}/messages?limit=32`)).json();
  assert.equal(page1.messages.length, 32);
  assert.equal(page1.hasMore, true);
  assert.equal(page1.messages[0].text, 'Message #9');

  const page2 = (await api(`/discussions/${discussionId}/messages?limit=64`)).json();
  assert.equal(page2.messages.length, 40);
  assert.equal(page2.hasMore, false);
  assert.equal(page2.messages[0].text, 'Message #1');

  // File preview & PDF routes
  const preview = await api(`/discussions/${discussionId}/file-preview?path=${encodeURIComponent(path.join(work, 'sample.c'))}&line=2`);
  assert.equal(preview.statusCode, 200);
  assert.equal(preview.json().highlightStart, 2);
  assert.equal(preview.json().lines[1].text, '  return 0;');

  const denied = await api(`/discussions/${discussionId}/file-preview?path=${encodeURIComponent(path.join(work, '.env'))}`);
  assert.equal(denied.statusCode, 403);

  const pdfResp = await api(`/discussions/${discussionId}/file-pdf?path=${encodeURIComponent(path.join(work, 'out.pdf'))}`);
  assert.equal(pdfResp.statusCode, 200);
  assert.match(pdfResp.headers['content-type'], /application\/pdf/);
  assert.ok(pdfResp.rawPayload.subarray(0, 5).toString('ascii') === '%PDF-');

  // Scoped media preview (PNG + PDF-to-PNG + leading root basename relative resolution + ETag 304)
  const png1x1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=', 'base64');
  await fs.mkdir(path.join(work, 'figures'), { recursive: true });
  await fs.writeFile(path.join(work, 'figures', 'chart.png'), png1x1);
  const minimalPdf = Buffer.from(
    '%PDF-1.4\n1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj\n2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj\n3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 120 80] >>endobj\nxref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \ntrailer<< /Size 4 /Root 1 0 R >>\nstartxref\n184\n%%EOF\n',
    'ascii',
  );
  await fs.writeFile(path.join(work, 'figures', 'fig1.pdf'), minimalPdf);

  const pngInfo = await api(`/discussions/${discussionId}/file-media-info?path=${encodeURIComponent('work/figures/chart.png')}`);
  assert.equal(pngInfo.statusCode, 200);
  assert.equal(pngInfo.json().kind, 'image');
  assert.equal(pngInfo.json().pages, 1);

  const pngImg = await api(`/discussions/${discussionId}/file-image?path=${encodeURIComponent('figures/chart.png')}`);
  assert.equal(pngImg.statusCode, 200);
  assert.match(pngImg.headers['content-type'], /image\/png/);
  assert.equal(pngImg.rawPayload.equals(png1x1), true);
  assert.ok(pngImg.headers.etag);

  const pngNotMod = await app.inject({
    method: 'GET',
    url: `/api/mobile/projects/p/discussions/${discussionId}/file-image?path=${encodeURIComponent('figures/chart.png')}`,
    headers: { 'if-none-match': pngImg.headers.etag },
  });
  assert.equal(pngNotMod.statusCode, 304);

  const pdfMeta = await api(`/discussions/${discussionId}/file-media-info?path=${encodeURIComponent('work/figures/fig1.pdf')}`);
  assert.equal(pdfMeta.statusCode, 200);
  assert.equal(pdfMeta.json().kind, 'pdf');
  assert.equal(pdfMeta.json().pages, 1);

  const pdfPng = await api(`/discussions/${discussionId}/file-image?path=${encodeURIComponent('work/figures/fig1.pdf')}&page=1&scale=600`);
  assert.equal(pdfPng.statusCode, 200);
  assert.match(pdfPng.headers['content-type'], /image\/png/);
  assert.deepEqual(pdfPng.rawPayload.subarray(0, 4), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  const badMedia = await api(`/discussions/${discussionId}/file-image?path=${encodeURIComponent('sample.c')}`);
  assert.equal(badMedia.statusCode, 415);

  // Scoped directory preview: lists dirs first, hides .env / .git / outside symlinks, bounds parentPath
  const dirResp = await api(`/discussions/${discussionId}/file-preview?path=${encodeURIComponent(work + '/')}`);
  assert.equal(dirResp.statusCode, 200);
  const dirData = dirResp.json();
  assert.equal(dirData.kind, 'directory');
  assert.equal(dirData.parentPath, null);
  assert.equal(dirData.entries[0].name, 'figures');
  assert.equal(dirData.entries[0].kind, 'directory');
  assert.ok(dirData.entries.some(e => e.name === 'sample.c' && e.kind === 'file'));
  assert.ok(!dirData.entries.some(e => e.name === '.env' || e.name === '.git'), 'sensitive entries must be omitted');

  const subDirResp = await api(`/discussions/${discussionId}/file-preview?path=${encodeURIComponent('figures/')}`);
  assert.equal(subDirResp.statusCode, 200);
  assert.equal(subDirResp.json().kind, 'directory');
  assert.equal(subDirResp.json().parentPath, await fs.realpath(work));
  assert.ok(subDirResp.json().entries.some(e => e.name === 'fig1.pdf'));

  const roots = await normalizeRoots([work]);
  await assert.rejects(resolveScopedMedia(path.join(work, '.env'), roots), { statusCode: 403 });

  // Live progress + block deletion while running
  const started = await api('/turns', { id: turnId, discussion: discussionId, prompt: 'Check progress', materials: [] });
  assert.equal(started.statusCode, 200);
  await new Promise(r => setTimeout(r, 30));

  const polling = (await api(`/turns/${turnId}`)).json();
  assert.equal(polling.status, 'running');
  assert.equal(polling.progress.stage, 'AGY 正在生成回答…');
  assert.equal(polling.progress.preview, '部分流式预览');
  assert.ok(polling.progress.elapsedMs >= 0);

  const runningMenu = (await api('/discussions')).json();
  assert.equal(runningMenu.discussions.find(d => d.id === discussionId)?.running, true);

  const busyDelete = await api(`/discussions/${discussionId}/delete`, {});
  assert.equal(busyDelete.statusCode, 409);

  releaseTurn();
  await new Promise(r => setTimeout(r, 40));
  const doneTurn = (await api(`/turns/${turnId}`)).json();
  assert.equal(doneTurn.status, 'done');
  assert.equal(doneTurn.answer, '最终完整回答');

  const idleMenu = (await api('/discussions')).json();
  assert.equal(idleMenu.discussions.find(d => d.id === discussionId)?.running, false);

  // Delete succeeds once idle
  const removed = await api(`/discussions/${discussionId}/delete`, {});
  assert.equal(removed.statusCode, 200);
  const menu = (await api('/discussions')).json();
  assert.equal(menu.discussions.length, 0);
  assert.equal(menu.selected, null);
});

test('extractLatexErrors pulls error stanzas from LaTeX logs and falls back to tail', () => {
  const log = [
    'This is pdfTeX, Version 3.14159265',
    '(/usr/share/texlive/texmf-dist/tex/latex/base/article.cls)',
    '! Undefined control sequence.',
    'l.42 \\badmacro',
    '               {hello}',
    'Here is how much of TeX memory you used:',
  ].join('\n');
  const err = extractLatexErrors(log);
  assert.match(err, /Undefined control sequence/);
  assert.match(err, /l\.42 \\badmacro/);

  const clean = extractLatexErrors('line 1\nline 2\nOutput written on main.pdf (13 pages).');
  assert.match(clean, /Output written on main\.pdf/);
});
