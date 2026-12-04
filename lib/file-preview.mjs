import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';

const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const blockedSegments = new Set(['.ssh', '.gnupg', '.aws', '.kube', '.claude', '.codex', '.codex2', '.gemini', '.runtime']);
const blockedNames = /^(?:\.env(?:\.|$)|web-password$|papilot\.env$|id_(?:rsa|ed25519|ecdsa|dsa)$|authorized_keys$|credentials\.json$|secrets?\..+|\S+\.(?:pem|key|p12|pfx|jks)$)/i;

function isSensitive(filePath) {
  const parts = filePath.split(path.sep).filter(Boolean);
  if (parts.some(seg => blockedSegments.has(seg))) return true;
  const base = parts.at(-1) || '';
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

export async function resolveScopedFile(requested, roots) {
  if (typeof requested !== 'string' || !requested.trim() || requested.length > 4096 || /[\x00-\x1f]/.test(requested)) {
    throw fail('文件路径无效。', 400);
  }
  const clean = requested.trim();
  const candidates = path.isAbsolute(clean) ? [clean] : roots.map(r => path.resolve(r, clean));
  for (const candidate of candidates) {
    const real = await fs.realpath(candidate).catch(() => null);
    if (!real) continue;
    const owner = roots.find(root => real.startsWith(root + path.sep));
    if (!owner) continue;
    if (isSensitive(real)) throw fail('不允许预览该敏感文件。', 403);
    const stat = await fs.stat(real).catch(() => null);
    if (!stat?.isFile()) throw fail('目标不是可读取的普通文件。', 400);
    return { realPath: real, root: owner, relativePath: path.relative(owner, real), basename: path.basename(real), size: stat.size };
  }
  throw fail('该文件不在当前会话或论文的工作区内，无法预览。', 403);
}

export async function readCodePreview(requested, roots, options = {}) {
  const info = await resolveScopedFile(requested, roots);
  const handle = await fs.open(info.realPath, 'r');
  try {
    const probe = Buffer.alloc(Math.min(8192, info.size));
    const { bytesRead } = await handle.read(probe, 0, probe.length, 0);
    if (probe.subarray(0, bytesRead).includes(0)) throw fail('该文件是二进制文件，不支持文本预览。', 415);
  } finally {
    await handle.close();
  }

  const maxLines = Math.min(200, Math.max(20, Number(options.maxLines) || 120));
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
  let lineNo = 0;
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
      const text = rawLine.length > 1200 ? rawLine.slice(0, 1200) + '…' : rawLine;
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
