import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Fastify from 'fastify';
import { registerReading } from '../lib/reading-jobs.mjs';
import { extractUploadedAttachmentsFromText, sanitizeUploadName } from '../lib/uploads.mjs';

test('sanitizeUploadName cleans traversal, keeps Unicode names and infers extension from MIME', () => {
  assert.deepEqual(sanitizeUploadName('../../etc/passwd'), { displayName: 'passwd', ext: '' });
  assert.deepEqual(sanitizeUploadName(encodeURIComponent('审稿意见 2026.pdf')), { displayName: '审稿意见_2026.pdf', ext: '.pdf' });
  assert.deepEqual(sanitizeUploadName('', 'image/png'), { displayName: 'image.png', ext: '.png' });
  const parsed = extractUploadedAttachmentsFromText('请帮我看图\n\n[已上传文件]\n1. shot.png (image, 12 KB): /tmp/u/shot.png');
  assert.equal(parsed.text, '请帮我看图');
  assert.equal(parsed.attachments.length, 1);
  assert.equal(parsed.attachments[0].name, 'shot.png');
  assert.equal(parsed.attachments[0].kind, 'image');
});

test('chat uploads support PNG, PDF and TXT under .runtime data dir, scoped preview, inline read-only text and turn persistence', async t => {
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pm-upload-'));
  const dataDir = path.join(baseDir, '.runtime', 'data');
  const work = path.join(baseDir, 'paper');
  await fs.mkdir(dataDir, { recursive: true });
  await fs.mkdir(work, { recursive: true });
  await fs.writeFile(path.join(baseDir, 'secret.txt'), 'TOP_SECRET');
  t.after(() => fs.rm(baseDir, { recursive: true, force: true }));

  const promptsSeen = [];
  const nativeId = randomUUID();
  const provider = {
    check: async () => ({}),
    history: async () => [],
    run: async (_p, _job, prompt, _signal, onThread) => {
      onThread(nativeId);
      promptsSeen.push(prompt);
      return '已收到你的附件。';
    },
    close() {},
  };

  const app = Fastify();
  const stop = registerReading(app, { project: id => ({ id, path: work }) }, dataDir, provider, undefined, { findLiveTmuxPane: async () => null });
  t.after(async () => { await stop(); await app.close(); });

  const discussionId = randomUUID();
  const created = await app.inject({
    method: 'POST',
    url: '/api/mobile/projects/p/discussions',
    payload: { id: discussionId, agent: 'codex', title: 'Uploads', thread: nativeId, cwd: work },
  });
  assert.equal(created.statusCode, 200);

  const upload = (name, mime, buf) => app.inject({
    method: 'POST',
    url: `/api/mobile/projects/p/discussions/${discussionId}/uploads`,
    headers: { 'content-type': 'application/octet-stream', 'x-file-name': encodeURIComponent(name), 'x-file-type': mime },
    payload: buf,
  });

  // 1. Empty upload rejected
  assert.equal((await upload('empty.txt', 'text/plain', Buffer.alloc(0))).statusCode, 400);

  // 2. Upload PNG, PDF, and TXT
  const png1x1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=', 'base64');
  const pngRes = await upload('截图.png', 'image/png', png1x1);
  assert.equal(pngRes.statusCode, 200);
  const pngMeta = pngRes.json();
  assert.equal(pngMeta.kind, 'image');
  assert.equal(pngMeta.name, '截图.png');

  const minimalPdf = Buffer.from(
    '%PDF-1.4\n1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj\n2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj\n3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 120 80] >>endobj\nxref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \ntrailer<< /Size 4 /Root 1 0 R >>\nstartxref\n184\n%%EOF\n',
    'ascii',
  );
  const pdfRes = await upload('review.pdf', 'application/pdf', minimalPdf);
  assert.equal(pdfRes.statusCode, 200);
  const pdfMeta = pdfRes.json();
  assert.equal(pdfMeta.kind, 'pdf');

  const txtRes = await upload('notes.txt', 'text/plain', Buffer.from('Reviewer comment #1: clarify Fig 1.\n', 'utf8'));
  assert.equal(txtRes.statusCode, 200);
  const txtMeta = txtRes.json();
  assert.equal(txtMeta.kind, 'text');

  // 3. All uploaded files are previewable via scoped /file-image & /file-preview even under .runtime/data
  const imgGet = await app.inject({
    method: 'GET',
    url: `/api/mobile/projects/p/discussions/${discussionId}/file-image?path=${encodeURIComponent(pngMeta.path)}`,
  });
  assert.equal(imgGet.statusCode, 200);
  assert.equal(imgGet.rawPayload.equals(png1x1), true);

  const pdfImgGet = await app.inject({
    method: 'GET',
    url: `/api/mobile/projects/p/discussions/${discussionId}/file-image?path=${encodeURIComponent(pdfMeta.path)}&page=1&scale=400`,
  });
  assert.equal(pdfImgGet.statusCode, 200);
  assert.deepEqual(pdfImgGet.rawPayload.subarray(0, 4), Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  const txtGet = await app.inject({
    method: 'GET',
    url: `/api/mobile/projects/p/discussions/${discussionId}/file-preview?path=${encodeURIComponent(txtMeta.path)}`,
  });
  assert.equal(txtGet.statusCode, 200);
  assert.match(txtGet.json().lines[0].text, /Reviewer comment #1/);

  // 4. Reject tampered attachment path outside uploads dir
  const badTurn = await app.inject({
    method: 'POST',
    url: '/api/mobile/projects/p/turns',
    payload: {
      id: randomUUID(),
      discussion: discussionId,
      prompt: 'leak',
      materials: [],
      attachments: [{ path: path.join(baseDir, 'secret.txt'), name: 'secret.txt' }],
    },
  });
  assert.equal(badTurn.statusCode, 403);

  // 5. Send turn with empty prompt + all 3 attachments (read-only mode inlines TXT content!)
  const turnId = randomUUID();
  const okTurn = await app.inject({
    method: 'POST',
    url: '/api/mobile/projects/p/turns',
    payload: {
      id: turnId,
      discussion: discussionId,
      prompt: '',
      materials: [],
      attachments: [pngMeta, pdfMeta, txtMeta],
      writable: false,
    },
  });
  assert.equal(okTurn.statusCode, 200);
  await new Promise(r => setTimeout(r, 60));
  assert.equal(promptsSeen.length, 1);
  assert.match(promptsSeen[0], /请查看我上传的文件/);
  assert.match(promptsSeen[0], /\[已上传文件\]/);
  assert.match(promptsSeen[0], /Reviewer comment #1: clarify Fig 1\./);

  // 6. GET /messages returns stored attachments cleanly
  const msgs = (await app.inject({ method: 'GET', url: `/api/mobile/projects/p/discussions/${discussionId}/messages` })).json();
  assert.equal(msgs.messages[0].role, 'user');
  assert.equal(msgs.messages[0].attachments.length, 3);
  assert.equal(msgs.messages[0].attachments[0].name, '截图.png');
});
