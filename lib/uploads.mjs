import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { resolveScopedFile } from './file-preview.mjs';

const execute = promisify(execFile);
const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
export const MAX_TURN_ATTACHMENTS = 8;

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg']);
const TEXT_EXTS = new Set([
  '.txt', '.md', '.markdown', '.tex', '.bib', '.cls', '.sty',
  '.py', '.c', '.h', '.cc', '.cpp', '.hpp', '.rs', '.go', '.java',
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.json', '.jsonl',
  '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf', '.csv', '.tsv',
  '.log', '.sh', '.bash', '.zsh', '.xml', '.html', '.css', '.sql',
  '.diff', '.patch', '.rtf',
]);

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.tex': 'application/x-tex',
  '.bib': 'application/x-bibtex',
  '.json': 'application/json',
  '.csv': 'text/csv',
};

export function projectUploadsDir(dataDir, projectId) {
  const safeProj = String(projectId || 'default').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'default';
  return path.join(dataDir, 'uploads', safeProj);
}

export function sanitizeUploadName(rawName, contentType = '') {
  let decoded = '';
  try { decoded = decodeURIComponent(String(rawName || '')); } catch { decoded = String(rawName || ''); }
  const base = path.basename(decoded.replace(/\\/g, '/').replace(/[\x00-\x1f\x7f]/g, '')).trim();
  const extRaw = path.extname(base);
  const extClean = /^\.[A-Za-z0-9]{1,12}$/.test(extRaw) ? extRaw.toLowerCase() : '';
  let stem = (extRaw ? base.slice(0, -extRaw.length) : base)
    .replace(/^\.+/, '')
    .replace(/[^\p{L}\p{N}._-]+/gu, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  let ext = extClean;
  if (!ext && contentType) {
    const ct = contentType.split(';')[0].trim().toLowerCase();
    const byMime = {
      'image/png': '.png',
      'image/jpeg': '.jpg',
      'image/gif': '.gif',
      'image/webp': '.webp',
      'image/svg+xml': '.svg',
      'application/pdf': '.pdf',
      'text/plain': '.txt',
      'text/markdown': '.md',
      'application/json': '.json',
      'text/csv': '.csv',
    };
    if (byMime[ct]) ext = byMime[ct];
  }
  if (!stem) stem = ext === '.png' || ext === '.jpg' ? 'image' : 'upload';
  return { displayName: stem + ext, ext };
}

function classifyUpload(ext, buffer, clientMime) {
  if (IMAGE_EXTS.has(ext)) return { kind: 'image', mime: MIME_BY_EXT[ext] || clientMime || 'application/octet-stream' };
  if (ext === '.pdf' && buffer.length >= 5 && buffer.subarray(0, 5).toString('ascii') === '%PDF-') {
    return { kind: 'pdf', mime: 'application/pdf' };
  }
  const probe = buffer.subarray(0, Math.min(8192, buffer.length));
  const looksText = !probe.includes(0);
  if (TEXT_EXTS.has(ext) && looksText) {
    return { kind: 'text', mime: MIME_BY_EXT[ext] || 'text/plain' };
  }
  if (!ext && looksText && /^text\//i.test(clientMime || '')) {
    return { kind: 'text', mime: 'text/plain' };
  }
  return { kind: 'file', mime: MIME_BY_EXT[ext] || clientMime || 'application/octet-stream' };
}

export async function saveChatUpload(dataDir, projectId, buffer, rawName, clientMime = '') {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw fail('不能上传空文件。', 400);
  if (buffer.length > MAX_UPLOAD_BYTES) throw fail('单个文件不能超过 25 MB。', 413);
  const { displayName, ext } = sanitizeUploadName(rawName, clientMime);
  const { kind, mime } = classifyUpload(ext, buffer, clientMime);
  const dir = projectUploadsDir(dataDir, projectId);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const realDir = await fs.realpath(dir);
  const now = new Date();
  const stamp = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
    '-',
    String(now.getHours()).padStart(2, '0'),
    String(now.getMinutes()).padStart(2, '0'),
    String(now.getSeconds()).padStart(2, '0'),
  ].join('');
  const savedName = `${stamp}-${randomBytes(3).toString('hex')}-${displayName}`;
  const fullPath = path.join(realDir, savedName);
  await fs.writeFile(fullPath, buffer, { mode: 0o600 });
  return {
    id: randomUUID(),
    name: displayName,
    savedName,
    path: fullPath,
    size: buffer.length,
    mime,
    kind,
  };
}

export async function validateTurnAttachments(value, dataDir, projectId) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_TURN_ATTACHMENTS) {
    throw fail(`一次最多附带 ${MAX_TURN_ATTACHMENTS} 个上传文件。`, 400);
  }
  if (!value.length) return [];
  const uploadDir = projectUploadsDir(dataDir, projectId);
  const realRoot = await fs.realpath(uploadDir).catch(() => null);
  if (!realRoot) throw fail('找不到上传的文件，请重新上传。', 400);
  const result = [];
  const seen = new Set();
  for (const raw of value) {
    if (!raw || typeof raw.path !== 'string' || !raw.path.trim()) throw fail('上传附件路径无效。', 400);
    const info = await resolveScopedFile(raw.path, [realRoot]);
    if (seen.has(info.realPath)) continue;
    seen.add(info.realPath);
    const ext = path.extname(info.realPath).toLowerCase();
    const displayName = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 120) : info.basename;
    let kind = 'file';
    if (IMAGE_EXTS.has(ext)) kind = 'image';
    else if (ext === '.pdf') kind = 'pdf';
    else if (TEXT_EXTS.has(ext)) kind = 'text';
    result.push({
      name: displayName,
      path: info.realPath,
      size: info.size,
      kind,
      mime: MIME_BY_EXT[ext] || (typeof raw.mime === 'string' ? raw.mime.slice(0, 100) : 'application/octet-stream'),
    });
  }
  return result;
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export async function formatAttachmentsForPrompt(attachments, { inlineText = false } = {}) {
  if (!Array.isArray(attachments) || !attachments.length) return '';
  const lines = ['[已上传文件]'];
  for (let i = 0; i < attachments.length; i++) {
    const a = attachments[i];
    lines.push(`${i + 1}. ${a.name} (${a.kind}, ${formatSize(a.size)}): ${a.path}`);
    if (inlineText && a.kind === 'text') {
      try {
        const raw = await fs.readFile(a.path, 'utf8');
        const snippet = raw.length > 20000 ? raw.slice(0, 20000) + '\n…（文件较长，已截断前 20,000 字）' : raw;
        lines.push('```', snippet, '```');
      } catch { /* ignore unreadable */ }
    } else if (inlineText && a.kind === 'pdf') {
      try {
        const { stdout } = await execute('pdftotext', [a.path, '-'], { encoding: 'utf8', timeout: 8000, maxBuffer: 4 * 1024 * 1024 });
        const trimmed = stdout.trim();
        if (trimmed) {
          const snippet = trimmed.length > 20000 ? trimmed.slice(0, 20000) + '\n…（PDF 文本较长，已截断前 20,000 字）' : trimmed;
          lines.push('（以下为 PDF 提取的文本内容）', '```', snippet, '```');
        }
      } catch { /* pdftotext optional */ }
    }
  }
  return lines.join('\n');
}

export function extractUploadedAttachmentsFromText(text) {
  const raw = String(text || '');
  const marker = '\n\n[已上传文件]\n';
  const idx = raw.indexOf(marker);
  const startMarker = raw.startsWith('[已上传文件]\n') ? 0 : idx;
  if (startMarker < 0) return { text: raw, attachments: [] };
  const head = startMarker === 0 ? '' : raw.slice(0, startMarker).trimEnd();
  const tail = raw.slice(startMarker + (startMarker === 0 ? '[已上传文件]\n'.length : marker.length));
  const attachments = [];
  for (const line of tail.split('\n')) {
    const m = /^\d+\.\s+(.+?)\s+\((image|pdf|text|file),\s*([^)]+)\):\s+(\/\S+)\s*$/.exec(line.trim());
    if (m) {
      attachments.push({ name: m[1], kind: m[2], sizeLabel: m[3], path: m[4] });
    }
  }
  return attachments.length ? { text: head, attachments } : { text: raw, attachments: [] };
}
