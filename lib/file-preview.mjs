import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';

const execute = promisify(execFile);
const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const blockedSegments = new Set(['.ssh', '.gnupg', '.aws', '.kube', '.claude', '.codex', '.codex2', '.gemini', '.runtime']);
const blockedNames = /^(?:\.env(?:\.|$)|web-password$|papilot\.env$|id_(?:rsa|ed25519|ecdsa|dsa)$|authorized_keys$|credentials\.json$|secrets?\..+|\S+\.(?:pem|key|p12|pfx|jks)$)/i;
const mediaTypes = {
  '.png': { kind: 'image', mime: 'image/png' },
  '.jpg': { kind: 'image', mime: 'image/jpeg' },
  '.jpeg': { kind: 'image', mime: 'image/jpeg' },
  '.gif': { kind: 'image', mime: 'image/gif' },
  '.webp': { kind: 'image', mime: 'image/webp' },
  '.svg': { kind: 'image', mime: 'image/svg+xml' },
  '.pdf': { kind: 'pdf', mime: 'application/pdf' },
};
const MAX_MEDIA_BYTES = 60 * 1024 * 1024;
const pdfPngCache = new Map();
const pdfPngInflight = new Map();
const pdfPagesCache = new Map();
const MAX_PNG_CACHE = 16;
const MAX_PAGES_CACHE = 64;

function isSensitive(filePath, root) {
  const rel = root ? path.relative(root, filePath) : filePath;
  const parts = rel.split(path.sep).filter(Boolean);
  if (parts.some(seg => blockedSegments.has(seg))) return true;
  const base = parts.at(-1) || path.basename(filePath);
  if (blockedNames.test(base)) return true;
  if (parts.at(-2) === '.git' && base === 'config') return true;
  return false;
}

export async function normalizeRoots(candidates) {
  const home = await fs.realpath(os.homedir()).catch(() => os.homedir());
  const roots = [];
  const seen = new Set();
  for (const raw of candidates) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const real = await fs.realpath(raw).catch(() => null);
    if (!real || real === path.sep || real === home || seen.has(real)) continue;
    seen.add(real);
    roots.push(real);
  }
  return roots;
}

export async function resolveScopedEntry(requested, roots) {
  if (typeof requested !== 'string' || !requested.trim() || requested.length > 4096 || /[\x00-\x1f]/.test(requested)) {
    throw fail('文件路径无效。', 400);
  }
  const clean = requested.trim().replace(/\/+$/, '') || '/';
  const candidates = [];
  if (path.isAbsolute(clean)) {
    candidates.push(clean);
  } else {
    const normalized = clean.replace(/^\.\//, '');
    for (const r of roots) {
      candidates.push(path.resolve(r, normalized));
      const base = path.basename(r);
      if (base && (normalized === base || normalized.startsWith(base + '/'))) {
        const rest = normalized === base ? '' : normalized.slice(base.length + 1);
        candidates.push(rest ? path.resolve(r, rest) : r);
      }
    }
  }
  for (const candidate of candidates) {
    const real = await fs.realpath(candidate).catch(() => null);
    if (!real) continue;
    const owner = roots.find(root => real === root || real.startsWith(root + path.sep));
    if (!owner) continue;
    if (isSensitive(real, owner)) throw fail('不允许预览该敏感文件。', 403);
    const stat = await fs.stat(real).catch(() => null);
    if (!stat || (!stat.isFile() && !stat.isDirectory())) throw fail('目标不是可读取的文件或目录。', 400);
    return {
      realPath: real,
      root: owner,
      relativePath: path.relative(owner, real) || '.',
      basename: path.basename(real),
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      isDirectory: stat.isDirectory(),
      isFile: stat.isFile(),
    };
  }
  throw fail('该文件或目录不在当前会话或论文的工作区内，无法预览。', 403);
}

export async function resolveScopedFile(requested, roots) {
  const entry = await resolveScopedEntry(requested, roots);
  if (!entry.isFile) throw fail('目标不是可读取的普通文件。', 400);
  return entry;
}

export async function readDirectoryPreview(requested, roots) {
  const info = await resolveScopedEntry(requested, roots);
  if (!info.isDirectory) throw fail('目标不是目录。', 400);
  const dirents = await fs.readdir(info.realPath, { withFileTypes: true });
  const entries = [];
  for (const dirent of dirents) {
    if (dirent.name === '.git' || dirent.name === '.' || dirent.name === '..') continue;
    const full = path.join(info.realPath, dirent.name);
    const realTarget = await fs.realpath(full).catch(() => null);
    if (!realTarget) continue;
    if (realTarget !== info.root && !realTarget.startsWith(info.root + path.sep)) continue;
    if (isSensitive(realTarget, info.root)) continue;
    const stat = await fs.stat(realTarget).catch(() => null);
    if (!stat || (!stat.isFile() && !stat.isDirectory())) continue;
    entries.push({
      name: dirent.name,
      path: realTarget,
      relativePath: path.relative(info.root, realTarget),
      kind: stat.isDirectory() ? 'directory' : 'file',
      size: stat.isFile() ? stat.size : null,
      mtimeMs: stat.mtimeMs,
    });
    if (entries.length >= 400) break;
  }
  entries.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }) : a.kind === 'directory' ? -1 : 1));
  const parentPath = info.realPath !== info.root ? path.dirname(info.realPath) : null;
  return {
    kind: 'directory',
    path: info.realPath,
    relativePath: info.relativePath,
    basename: info.basename,
    parentPath,
    truncated: dirents.length > entries.length && entries.length >= 400,
    entries,
  };
}

export async function readCodePreview(requested, roots, options = {}) {
  const entry = await resolveScopedEntry(requested, roots);
  if (entry.isDirectory) return readDirectoryPreview(entry.realPath, roots);
  const info = entry;
  const handle = await fs.open(info.realPath, 'r');
  try {
    const probe = Buffer.alloc(Math.min(8192, info.size));
    const { bytesRead } = await handle.read(probe, 0, probe.length, 0);
    if (probe.subarray(0, bytesRead).includes(0)) throw fail('该文件是二进制文件，不支持文本预览。', 415);
  } finally {
    await handle.close();
  }

  const maxLines = Math.min(800, Math.max(20, Number(options.maxLines) || 120));
  const hlStart = Number.isInteger(options.line) && options.line >= 1 ? options.line : null;
  const hlEnd = hlStart && Number.isInteger(options.endLine) && options.endLine >= hlStart ? options.endLine : hlStart;
  const explicitStart = Number.isInteger(options.startLine) && options.startLine >= 1 ? options.startLine : null;

  let winStart, winEnd;
  if (explicitStart !== null) {
    winStart = explicitStart;
    winEnd = winStart + maxLines - 1;
  } else if (hlStart !== null) {
    winStart = Math.max(1, hlStart - 20);
    const desiredEnd = Math.max(hlEnd + 35, winStart + Math.min(maxLines, 80) - 1);
    winEnd = Math.min(winStart + maxLines - 1, desiredEnd);
  } else {
    winStart = 1;
    winEnd = maxLines;
  }

  const lines = [];
  let lineNo = 0, totalChars = 0;
  let hasAfter = false;
  const stream = createReadStream(info.realPath, { encoding: 'utf8' });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const rawLine of rl) {
      lineNo++;
      if (lineNo < winStart) continue;
      if (lineNo > winEnd) {
        hasAfter = true;
        break;
      }
      const text = rawLine.length > 4000 ? rawLine.slice(0, 4000) + '…' : rawLine;
      totalChars += text.length + 1;
      if (lines.length && totalChars > 262144) {
        hasAfter = true;
        break;
      }
      lines.push({ number: lineNo, text });
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  return {
    path: info.realPath,
    relativePath: info.relativePath,
    basename: info.basename,
    size: info.size,
    startLine: lines[0]?.number ?? winStart,
    endLine: lines.at(-1)?.number ?? winStart,
    hasBefore: winStart > 1,
    hasAfter,
    highlightStart: hlStart,
    highlightEnd: hlEnd,
    lines,
  };
}

export async function resolveScopedPdf(requested, roots) {
  const info = await resolveScopedFile(requested, roots);
  if (path.extname(info.realPath).toLowerCase() !== '.pdf') throw fail('目标不是 PDF 文件。', 400);
  const handle = await fs.open(info.realPath, 'r');
  try {
    const head = Buffer.alloc(5);
    const { bytesRead } = await handle.read(head, 0, 5, 0);
    if (bytesRead < 5 || head.toString('ascii') !== '%PDF-') throw fail('该文件不是有效的 PDF。', 400);
  } finally {
    await handle.close();
  }
  return info;
}

export async function resolveScopedMedia(requested, roots) {
  const info = await resolveScopedFile(requested, roots);
  const ext = path.extname(info.realPath).toLowerCase();
  if (!Object.hasOwn(mediaTypes, ext)) throw fail('不支持该图片或 PDF 格式。', 415);
  if (info.size > MAX_MEDIA_BYTES) throw fail('文件过大，暂不支持直接预览。', 413);
  const spec = mediaTypes[ext];
  if (spec.kind === 'pdf') {
    const handle = await fs.open(info.realPath, 'r');
    try {
      const head = Buffer.alloc(5);
      const { bytesRead } = await handle.read(head, 0, 5, 0);
      if (bytesRead < 5 || head.toString('ascii') !== '%PDF-') throw fail('该文件不是有效的 PDF。', 400);
    } finally {
      await handle.close();
    }
  }
  return { ...info, ext, kind: spec.kind, mime: spec.mime };
}

function lruSet(map, key, value, max) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}

export async function pdfPageCount(realPath, size, mtimeMs) {
  const key = `${realPath}:${size}:${Math.trunc(mtimeMs)}`;
  if (pdfPagesCache.has(key)) return pdfPagesCache.get(key);
  let pages = 1;
  try {
    const { stdout } = await execute('pdfinfo', [realPath], { encoding: 'utf8', timeout: 8000, maxBuffer: 512 * 1024 });
    const m = /^Pages:\s+(\d+)/m.exec(stdout);
    if (m) pages = Math.max(1, Math.min(2000, Number(m[1])));
  } catch {
    pages = 1;
  }
  lruSet(pdfPagesCache, key, pages, MAX_PAGES_CACHE);
  return pages;
}

export async function renderPdfPagePng(realPath, size, mtimeMs, options = {}) {
  const page = Number.isInteger(options.page) ? Math.max(1, Math.min(200, options.page)) : 1;
  const scale = Number.isInteger(options.scale) ? Math.max(400, Math.min(2400, options.scale)) : 1200;
  const key = `${realPath}:${size}:${Math.trunc(mtimeMs)}:${page}:${scale}`;
  if (pdfPngCache.has(key)) {
    const hit = pdfPngCache.get(key);
    pdfPngCache.delete(key);
    pdfPngCache.set(key, hit);
    return hit;
  }
  if (pdfPngInflight.has(key)) return pdfPngInflight.get(key);
  const job = (async () => {
    try {
      const { stdout } = await execute(
        'pdftoppm',
        ['-f', String(page), '-l', String(page), '-singlefile', '-scale-to', String(scale), '-png', realPath],
        { encoding: 'buffer', timeout: 20000, maxBuffer: 24 * 1024 * 1024 },
      );
      if (!stdout?.length) throw fail('无法渲染该 PDF 页面。', 422);
      lruSet(pdfPngCache, key, stdout, MAX_PNG_CACHE);
      return stdout;
    } catch (err) {
      if (err?.statusCode) throw err;
      throw fail('PDF 渲染图片失败，可尝试直接打开原 PDF。', 422);
    } finally {
      pdfPngInflight.delete(key);
    }
  })();
  pdfPngInflight.set(key, job);
  return job;
}
