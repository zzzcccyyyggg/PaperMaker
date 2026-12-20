function leadingSpaces(line) {
  let n = 0;
  for (const ch of line) {
    if (ch === ' ') n++;
    else if (ch === '\t') n += 2;
    else break;
  }
  return n;
}

function stripIndent(line, count) {
  let i = 0, cols = 0;
  while (i < line.length && cols < count) {
    if (line[i] === ' ') cols++;
    else if (line[i] === '\t') cols += 2;
    else break;
    i++;
  }
  return line.slice(i);
}

const isBlank = line => /^\s*$/.test(line);
const isRule = line => /^\s{0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/.test(line);
const matchHeading = line => /^\s{0,3}(#{1,6})(?:\s+(.*?))?\s*$/.exec(line);
const matchFence = line => /^\s{0,3}(`{3,}|~{3,})([^\n]*)$/.exec(line);
const matchQuote = line => /^\s{0,3}>\s?(.*)$/.exec(line);
const matchListItem = line => /^(\s*)(?:([-*+])|(\d{1,9})([.)]))\s+(.*)$/.exec(line);

function isTableSeparator(line) {
  if (!line || !line.includes('-')) return false;
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  if (!trimmed) return false;
  const cells = trimmed.split('|');
  if (cells.length < 2 && !line.trim().startsWith('|') && !line.trim().endsWith('|')) return false;
  return cells.every(c => /^\s*:?-{2,}:?\s*$/.test(c));
}

function tableAlignments(line) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => {
    const t = cell.trim();
    if (t.startsWith(':') && t.endsWith(':')) return 'center';
    if (t.endsWith(':')) return 'right';
    if (t.startsWith(':')) return 'left';
    return '';
  });
}

function splitTableRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells = [];
  let buf = '', inCode = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\' && i + 1 < s.length && !inCode) {
      if (s[i + 1] === '|') { buf += '|'; i++; continue; }
      buf += ch + s[i + 1]; i++; continue;
    }
    if (ch === '`') {
      let run = 1;
      while (s[i + run] === '`') run++;
      if (!inCode) inCode = run;
      else if (inCode === run) inCode = 0;
      buf += s.slice(i, i + run);
      i += run - 1;
      continue;
    }
    if (ch === '|' && !inCode) {
      cells.push(buf.trim());
      buf = '';
      continue;
    }
    buf += ch;
  }
  cells.push(buf.trim());
  return cells;
}

function isTableStart(lines, i) {
  if (i + 1 >= lines.length) return false;
  if (!lines[i].includes('|') || isBlank(lines[i])) return false;
  return isTableSeparator(lines[i + 1]);
}

function isBlockStart(lines, i) {
  const line = lines[i];
  if (isBlank(line)) return true;
  if (matchFence(line) || isRule(line) || matchHeading(line) || matchQuote(line)) return true;
  if (/^\s{0,3}(?:\$\$|\\\[)\s*$/.test(line)) return true;
  if (isTableStart(lines, i)) return true;
  if (matchListItem(line)) return true;
  return false;
}

function collectFence(lines, start) {
  const open = matchFence(lines[start]);
  const marker = open[1][0], len = open[1].length;
  const lang = open[2].trim().split(/\s+/)[0] || '';
  const body = [];
  let i = start + 1;
  while (i < lines.length) {
    const close = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(lines[i]);
    if (close && close[1][0] === marker && close[1].length >= len) { i++; break; }
    body.push(lines[i]);
    i++;
  }
  return { node: { type: 'code', lang, text: body.join('\n') }, next: i };
}

function collectDisplayMath(lines, start) {
  const trimmed = lines[start].trim();
  const isBracket = trimmed.startsWith('\\[');
  const closeToken = isBracket ? '\\]' : '$$';
  const rest = trimmed.slice(2);
  if (rest.includes(closeToken)) {
    const end = rest.indexOf(closeToken);
    if (!rest.slice(end + 2).trim()) {
      return { node: { type: 'math', text: rest.slice(0, end).trim() }, next: start + 1 };
    }
  }
  const body = rest ? [rest] : [];
  let i = start + 1;
  while (i < lines.length) {
    const t = lines[i].trim();
    if (t === closeToken) { i++; break; }
    if (t.endsWith(closeToken)) {
      const before = lines[i].slice(0, lines[i].lastIndexOf(closeToken));
      if (before.trim()) body.push(before);
      i++;
      break;
    }
    body.push(lines[i]);
    i++;
  }
  return { node: { type: 'math', text: body.join('\n').trim() }, next: i };
}

function collectList(lines, start, depth) {
  const first = matchListItem(lines[start]);
  const baseIndent = leadingSpaces(lines[start]);
  const ordered = Boolean(first[3]);
  const startNum = ordered ? Number(first[3]) : 1;
  const items = [];
  let i = start;

  while (i < lines.length) {
    let peek = i;
    while (peek < lines.length && isBlank(lines[peek])) peek++;
    if (peek >= lines.length) break;
    if (isRule(lines[peek])) break;
    const m = matchListItem(lines[peek]);
    if (!m) break;
    const ind = leadingSpaces(lines[peek]);
    if (Boolean(m[3]) !== ordered || Math.abs(ind - baseIndent) > 1) break;
    i = peek;

    let itemText = m[5];
    let checked = null;
    if (!ordered) {
      const task = /^\[([ xX])\]\s+(.*)$/.exec(itemText);
      if (task) {
        checked = task[1].toLowerCase() === 'x';
        itemText = task[2];
      }
    }
    const markerWidth = m[0].length - m[5].length;
    const contentIndent = leadingSpaces(lines[i]) + Math.max(2, markerWidth - m[1].length);
    const cont = [];
    i++;
    let inFence = null;

    while (i < lines.length) {
      const line = lines[i];
      if (inFence) {
        cont.push(line);
        const close = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
        if (close && close[1][0] === inFence.ch && close[1].length >= inFence.len) inFence = null;
        i++;
        continue;
      }
      if (isBlank(line)) {
        let j = i + 1;
        while (j < lines.length && isBlank(lines[j])) j++;
        if (j < lines.length && leadingSpaces(lines[j]) > baseIndent) {
          cont.push('');
          i++;
          continue;
        }
        break;
      }
      const lineIndent = leadingSpaces(line);
      if (lineIndent > baseIndent) {
        const fence = /^\s*(`{3,}|~{3,})/.exec(line);
        if (fence) inFence = { ch: fence[1][0], len: fence[1].length };
        cont.push(line);
        i++;
        continue;
      }
      if ((!cont.length || !isBlank(cont.at(-1))) && !isBlockStart(lines, i)) {
        cont.push(line);
        i++;
        continue;
      }
      break;
    }

    const nonBlankIndents = cont.filter(l => !isBlank(l) && leadingSpaces(l) > baseIndent).map(leadingSpaces);
    const minIndent = nonBlankIndents.length ? Math.min(...nonBlankIndents) : 0;
    const dedent = Math.min(contentIndent, minIndent);
    const bodyLines = [itemText, ...cont.map(l => (isBlank(l) ? '' : stripIndent(l, dedent)))];
    const blocks = parseBlocks(bodyLines.join('\n'), depth + 1);
    items.push({ checked, blocks });
  }

  return { node: { type: 'list', ordered, start: startNum, items }, next: i };
}

export function parseBlocks(source, depth = 0) {
  const lines = String(source ?? '').replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) { i++; continue; }

    if (matchFence(line)) {
      const { node, next } = collectFence(lines, i);
      blocks.push(node);
      i = next;
      continue;
    }

    if (/^\s{0,3}(?:\$\$|\\\[)/.test(line)) {
      const trimmed = line.trim();
      const closeTok = trimmed.startsWith('\\[') ? '\\]' : '$$';
      const rest = trimmed.slice(2);
      const isWholeLineBlock = !rest.trim() || (rest.includes(closeTok) && !rest.slice(rest.indexOf(closeTok) + 2).trim());
      if (isWholeLineBlock) {
        const { node, next } = collectDisplayMath(lines, i);
        blocks.push(node);
        i = next;
        continue;
      }
    }

    if (isRule(line)) {
      blocks.push({ type: 'hr' });
      i++;
      continue;
    }

    const heading = matchHeading(line);
    if (heading) {
      const text = (heading[2] || '').replace(/\s+#+\s*$/, '').trim();
      blocks.push({ type: 'heading', level: heading[1].length, text });
      i++;
      continue;
    }

    if (isTableStart(lines, i)) {
      const headers = splitTableRow(lines[i]);
      const align = tableAlignments(lines[i + 1]);
      const rows = [];
      i += 2;
      while (i < lines.length && !isBlank(lines[i]) && lines[i].includes('|')) {
        if (matchFence(lines[i]) || isRule(lines[i]) || matchHeading(lines[i])) break;
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      blocks.push({ type: 'table', headers, align, rows });
      continue;
    }

    if (matchQuote(line) && depth < 12) {
      const quoted = [];
      while (i < lines.length) {
        const q = matchQuote(lines[i]);
        if (!q) break;
        quoted.push(q[1]);
        i++;
      }
      blocks.push({ type: 'blockquote', blocks: parseBlocks(quoted.join('\n'), depth + 1) });
      continue;
    }

    if (matchListItem(line) && depth < 12) {
      const { node, next } = collectList(lines, i, depth);
      blocks.push(node);
      i = next;
      continue;
    }

    const para = [line];
    i++;
    while (i < lines.length && !isBlockStart(lines, i)) {
      para.push(lines[i]);
      i++;
    }
    blocks.push({ type: 'paragraph', text: para.join('\n') });
  }

  return blocks;
}

function decodeSafe(value) {
  try { return decodeURIComponent(value); } catch { return value; }
}

function parseLineSuffix(rawPath, rawHash) {
  let filePath = rawPath;
  let line = null, endLine = null;
  if (rawHash) {
    const m = /^L?(\d+)(?:C\d+)?(?:-L?(\d+)(?:C\d+)?)?$/i.exec(rawHash);
    if (m) {
      line = Number(m[1]);
      endLine = m[2] && Number(m[2]) !== line ? Number(m[2]) : null;
    }
  }
  if (line === null) {
    const colon = /:(\d+)(?:-(\d+))?$/.exec(filePath);
    if (colon) {
      filePath = filePath.slice(0, colon.index);
      line = Number(colon[1]);
      endLine = colon[2] && Number(colon[2]) !== line ? Number(colon[2]) : null;
    }
  }
  return { filePath, line, endLine };
}

export function parseLinkTarget(raw) {
  if (typeof raw !== 'string') return null;
  let target = raw.trim();
  if (target.startsWith('<') && target.endsWith('>')) target = target.slice(1, -1).trim();
  if (!target) return null;

  if (/^https?:\/\//i.test(target)) {
    let url;
    try { url = new URL(target); } catch { return null; }
    if (url.username || url.password) return null;
    return { kind: 'web', href: url.href };
  }

  if (/^file:\/\//i.test(target)) {
    let filePath = '', hash = '';
    try {
      const url = new URL(target);
      filePath = decodeSafe(url.pathname);
      hash = url.hash.replace(/^#/, '');
    } catch {
      const stripped = target.replace(/^file:\/\//i, '');
      const hashAt = stripped.indexOf('#');
      filePath = decodeSafe(hashAt >= 0 ? stripped.slice(0, hashAt) : stripped);
      hash = hashAt >= 0 ? stripped.slice(hashAt + 1) : '';
    }
    const parsed = parseLineSuffix(filePath, hash);
    if (!parsed.filePath) return null;
    const basename = parsed.filePath.split('/').filter(Boolean).at(-1) || parsed.filePath;
    const loc = parsed.line ? (parsed.endLine ? `L${parsed.line}–${parsed.endLine}` : `L${parsed.line}`) : '';
    return { kind: 'file', path: parsed.filePath, line: parsed.line, endLine: parsed.endLine, basename, loc };
  }

  if (/^conversation:\/\//i.test(target)) {
    const id = target.slice('conversation://'.length).trim();
    if (!id) return null;
    return { kind: 'conversation', id };
  }

  if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(target)) return null;

  if (/[./\\]/.test(target) && !/\s/.test(target)) {
    const hashAt = target.indexOf('#');
    const rawPath = decodeSafe(hashAt >= 0 ? target.slice(0, hashAt) : target);
    const hash = hashAt >= 0 ? target.slice(hashAt + 1) : '';
    const parsed = parseLineSuffix(rawPath, hash);
    if (!parsed.filePath) return null;
    const basename = parsed.filePath.split('/').filter(Boolean).at(-1) || parsed.filePath;
    const loc = parsed.line ? (parsed.endLine ? `L${parsed.line}–${parsed.endLine}` : `L${parsed.line}`) : '';
    return { kind: 'file', path: parsed.filePath, line: parsed.line, endLine: parsed.endLine, basename, loc };
  }

  return null;
}

export function formatFileDisplay(rawLabel, info) {
  let text = (rawLabel || '').trim();
  let hadCodeTicks = false;
  for (let pass = 0; pass < 3; pass++) {
    if (text.length >= 2 && text.startsWith('`') && text.endsWith('`') && !text.slice(1, -1).includes('`')) {
      hadCodeTicks = true;
      text = text.slice(1, -1).trim();
    } else if (text.length >= 4 && text.startsWith('**') && text.endsWith('**') && !text.slice(2, -2).includes('**')) {
      text = text.slice(2, -2).trim();
    } else if (text.length >= 2 && text.startsWith('*') && text.endsWith('*') && !text.slice(1, -1).includes('*')) {
      text = text.slice(1, -1).trim();
    } else {
      break;
    }
  }
  if (!text || /^(?:file:\/\/|\/(?:home|Users|tmp|var|etc|opt|usr)\/)/.test(text)) {
    text = info.path.endsWith('/') ? info.basename + '/' : info.basename;
  }
  const hasLine = info.line !== null && (
    text === String(info.line) ||
    new RegExp(`(?:#?L|:\\s*|第\\s*)${info.line}(?:[^\\d]|$)`).test(text)
  );
  const loc = hasLine ? '' : info.loc;
  const isCode = hadCodeTicks || (/[./\\_]/.test(text) && !/[\u4e00-\u9fff]/.test(text));
  return { text, loc, isCode };
}

export function isPreviewableMediaPath(filePath) {
  return typeof filePath === 'string' && /\.(?:pdf|png|jpe?g|gif|webp|svg)$/i.test(filePath.trim());
}

export function shortenFilePath(filePath, workspaceCwd) {
  if (!filePath) return '';
  const clean = filePath.replace(/\/+$/, '');
  if (workspaceCwd) {
    const root = workspaceCwd.replace(/\/+$/, '');
    if (clean === root) return clean.split('/').filter(Boolean).at(-1) || clean;
    if (clean.startsWith(root + '/')) return clean.slice(root.length + 1);
  }
  const home = /^\/home\/[^/]+\/(.+)$/.exec(clean);
  if (home) return '~/' + home[1];
  return clean;
}

const isWordChar = ch => Boolean(ch && /[\p{L}\p{N}_]/u.test(ch));

function skipCodeSpan(text, i) {
  let run = 0;
  while (text[i + run] === '`') run++;
  let j = i + run;
  while (j < text.length) {
    if (text[j] === '`') {
      let endRun = 0;
      while (text[j + endRun] === '`') endRun++;
      if (endRun === run) return j + endRun;
      j += endRun;
      continue;
    }
    j++;
  }
  return i + run;
}

function parseLinkAt(text, start) {
  let i = start + 1, depth = 1;
  while (i < text.length && depth > 0) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length) { i += 2; continue; }
    if (ch === '`') { i = skipCodeSpan(text, i); continue; }
    if (ch === '\n' && text[i + 1] === '\n') return null;
    if (ch === '[') depth++;
    else if (ch === ']') depth--;
    i++;
  }
  if (depth !== 0 || text[i] !== '(') return null;
  const label = text.slice(start + 1, i - 1);
  let j = i + 1;
  while (j < text.length && text[j] === ' ') j++;
  let rawTarget = '';
  if (text[j] === '<') {
    const close = text.indexOf('>', j + 1);
    if (close < 0 || text.slice(j, close).includes('\n')) return null;
    rawTarget = text.slice(j + 1, close);
    j = close + 1;
    while (j < text.length && text[j] === ' ') j++;
    if (text[j] !== ')') return null;
    return { label, rawTarget, end: j + 1 };
  }
  let parens = 1, targetEnd = -1;
  const targetStart = j;
  const isFileScheme = /^file:\/\//i.test(text.slice(targetStart, targetStart + 8));
  while (j < text.length && parens > 0) {
    const ch = text[j];
    if (ch === '\\' && j + 1 < text.length) { j += 2; continue; }
    if (ch === '\n') return null;
    if (ch === '(') parens++;
    else if (ch === ')') {
      parens--;
      if (parens === 0) { if (targetEnd < 0) targetEnd = j; j++; break; }
    } else if (/\s/.test(ch) && parens === 1 && targetEnd < 0) {
      let nextNonSpace = j + 1;
      while (nextNonSpace < text.length && /\s/.test(text[nextNonSpace])) nextNonSpace++;
      if (!isFileScheme || text[nextNonSpace] === '"' || text[nextNonSpace] === "'" || text[nextNonSpace] === ')') {
        targetEnd = j;
      }
    }
    j++;
  }
  if (parens !== 0 || targetEnd < targetStart) return null;
  rawTarget = text.slice(targetStart, targetEnd).trim();
  return { label, rawTarget, end: j };
}

function findClosingDelimiter(text, from, delim, boundaryCheck) {
  let i = from;
  while (i < text.length) {
    if (text[i] === '\\' && i + 1 < text.length) { i += 2; continue; }
    if (text[i] === '`') { i = skipCodeSpan(text, i); continue; }
    if (text[i] === '[') {
      const link = parseLinkAt(text, i);
      if (link) { i = link.end; continue; }
    }
    if (text[i] === '\n' && text[i + 1] === '\n') return -1;
    if (text.startsWith(delim, i)) {
      const prev = text[i - 1], next = text[i + delim.length];
      if (prev && !/\s/.test(prev)) {
        if (delim === '*' && (prev === '*' || next === '*')) { i++; continue; }
        if (delim === '**' && next === '*') { i++; continue; }
        if (delim === '_' && (prev === '_' || next === '_')) { i++; continue; }
        if (delim === '__' && next === '_') { i++; continue; }
        if (!boundaryCheck || !isWordChar(next)) return i;
      }
    }
    i++;
  }
  return -1;
}

const BARE_MEDIA_PATH_RE = /^(?:\.\.?\/|\/(?:home|Users|tmp|var|opt)\/)?(?:[A-Za-z0-9._+-]+\/)+[A-Za-z0-9._+-]+\.(?:pdf|png|jpe?g|gif|webp|svg)(?=$|[\s.,;:!?)\]）】」'"，。；！？、])/i;
const BARE_ABS_DIR_RE = /^\/(?:home|Users|tmp|var|opt)\/(?:[A-Za-z0-9._+-]+\/)+(?=$|[\s.,;:!?)\]）】」'"，。；！？、])/;
const BARE_ABS_FILE_RE = /^\/(?:home|Users|tmp|var|opt)\/(?:[A-Za-z0-9._+-]+\/)+[A-Za-z0-9._+-]+\.(?:md|markdown|mdx|txt|tex|bib|cls|sty|log|json|jsonl|ya?ml|toml|csv|tsv|py|c|h|cc|cpp|hpp|rs|go|js|mjs|cjs|ts|tsx|jsx|sh|bash|zsh|sql|html?|css|xml|diff|patch|cfg|conf|ini)(?:#L\d+(?:-L?\d+)?|:\d+(?:[-–]\d+)?)?(?=$|[\s.,;:!?)\]）】」'"，。；！？、])/i;

function matchBareMediaPath(text, start) {
  const prev = text[start - 1];
  if (prev && (isWordChar(prev) || prev === '/' || prev === '\\')) return null;
  const m = BARE_MEDIA_PATH_RE.exec(text.slice(start));
  if (m) return { raw: m[0], end: start + m[0].length };
  if (text[start] === '/') {
    const fm = BARE_ABS_FILE_RE.exec(text.slice(start));
    if (fm) return { raw: fm[0], end: start + fm[0].length };
    const dm = BARE_ABS_DIR_RE.exec(text.slice(start));
    if (dm) return { raw: dm[0], end: start + dm[0].length };
  }
  return null;
}

function matchBareUrl(text, start) {
  const isFile = text.startsWith('file:///', start);
  const isWeb = !isFile && (text.startsWith('https://', start) || text.startsWith('http://', start));
  if (!isFile && !isWeb) return null;
  let i = start, parens = 0;
  while (i < text.length) {
    const ch = text[i];
    if (/[\s<>"`，。；！？【】（）《》、]/.test(ch)) break;
    if (ch === '(') parens++;
    else if (ch === ')') {
      if (parens === 0) break;
      parens--;
    }
    i++;
  }
  let raw = text.slice(start, i);
  if (isWeb) raw = raw.replace(/[.,;:!?]+$/, '');
  else raw = raw.replace(/[.,;:!?]+$/, '');
  return raw ? { raw, end: start + raw.length } : null;
}

export function parseInline(text, depth = 0) {
  const nodes = [];
  let buf = '', i = 0;
  const flush = () => { if (buf) { nodes.push({ type: 'text', value: buf }); buf = ''; } };

  while (i < text.length) {
    const ch = text[i];

    if (ch === '\n') {
      flush();
      nodes.push({ type: 'br' });
      i++;
      continue;
    }

    if (ch === '\\' && i + 1 < text.length) {
      const next = text[i + 1];
      if (next === '(' || next === '[') {
        const close = next === '(' ? '\\)' : '\\]';
        const end = text.indexOf(close, i + 2);
        if (end > i + 2) {
          flush();
          nodes.push({ type: 'math', display: next === '[', value: text.slice(i + 2, end) });
          i = end + 2;
          continue;
        }
      }
      if (/^[\\`*_[\]{}()#+\-.!~|>$]$/.test(next)) {
        buf += next;
        i += 2;
        continue;
      }
    }

    if (ch === '`') {
      let run = 0;
      while (text[i + run] === '`') run++;
      let j = i + run, found = -1;
      while (j < text.length) {
        if (text[j] === '\n' && text[j + 1] === '\n') break;
        if (text[j] === '`') {
          let endRun = 0;
          while (text[j + endRun] === '`') endRun++;
          if (endRun === run) { found = j; break; }
          j += endRun;
          continue;
        }
        j++;
      }
      if (found > i + run) {
        let code = text.slice(i + run, found);
        if (code.length >= 2 && code.startsWith(' ') && code.endsWith(' ') && /[^ ]/.test(code)) {
          code = code.slice(1, -1);
        }
        flush();
        nodes.push({ type: 'code', value: code });
        i = found + run;
        continue;
      }
      buf += text.slice(i, i + run);
      i += run;
      continue;
    }

    if (ch === '$') {
      if (text[i + 1] === '$') {
        const end = text.indexOf('$$', i + 2);
        if (end > i + 2 && text.slice(i + 2, end).trim()) {
          flush();
          nodes.push({ type: 'math', display: true, value: text.slice(i + 2, end).trim() });
          i = end + 2;
          continue;
        }
      } else if (text[i + 1] && !/[\s$\n]/.test(text[i + 1])) {
        let j = i + 1, found = -1;
        while (j < text.length && text[j] !== '\n') {
          if (text[j] === '\\' && j + 1 < text.length) { j += 2; continue; }
          if (text[j] === '$') {
            if (!/\s/.test(text[j - 1]) && !/\d/.test(text[j + 1] || '')) { found = j; break; }
          }
          j++;
        }
        if (found > i + 1) {
          flush();
          nodes.push({ type: 'math', display: false, value: text.slice(i + 1, found) });
          i = found + 1;
          continue;
        }
      }
    }

    if (ch === '!' && text[i + 1] === '[') {
      const link = parseLinkAt(text, i + 1);
      if (link) {
        const parsed = parseLinkTarget(link.rawTarget);
        if (parsed) {
          flush();
          if (parsed.kind === 'file') {
            nodes.push({ type: 'image', alt: link.label, info: parsed });
          } else if (parsed.kind === 'web') {
            nodes.push({ type: 'link', href: parsed.href, children: parseInline(link.label || parsed.href, depth + 1) });
          }
          i = link.end;
          continue;
        }
      }
    }

    if (ch === '[') {
      const link = parseLinkAt(text, i);
      if (link) {
        const parsed = parseLinkTarget(link.rawTarget);
        if (parsed) {
          flush();
          if (parsed.kind === 'web') {
            nodes.push({ type: 'link', href: parsed.href, children: parseInline(link.label, depth + 1) });
          } else if (parsed.kind === 'file') {
            nodes.push({ type: 'file', label: link.label, info: parsed });
          } else if (parsed.kind === 'conversation') {
            nodes.push({ type: 'conversation', label: link.label || parsed.id.slice(0, 8), id: parsed.id });
          }
          i = link.end;
          continue;
        }
      }
    }

    if ((ch === 'h' || ch === 'f') && (text.startsWith('https://', i) || text.startsWith('http://', i) || text.startsWith('file:///', i))) {
      const bare = matchBareUrl(text, i);
      if (bare) {
        const parsed = parseLinkTarget(bare.raw);
        if (parsed) {
          flush();
          if (parsed.kind === 'web') {
            nodes.push({ type: 'link', href: parsed.href, children: [{ type: 'text', value: bare.raw }] });
          } else if (parsed.kind === 'file') {
            nodes.push({ type: 'file', label: '', info: parsed });
          }
          i = bare.end;
          continue;
        }
      }
    }

    if (ch === '.' || ch === '/' || /[A-Za-z0-9_]/.test(ch)) {
      const mediaPath = matchBareMediaPath(text, i);
      if (mediaPath) {
        const parsed = parseLinkTarget(mediaPath.raw);
        if (parsed?.kind === 'file') {
          flush();
          nodes.push({ type: 'file', label: mediaPath.raw, info: parsed });
          i = mediaPath.end;
          continue;
        }
      }
    }

    if (depth < 6 && ch === '~' && text[i + 1] === '~' && text[i + 2] && !/[\s~]/.test(text[i + 2])) {
      const end = findClosingDelimiter(text, i + 2, '~~', false);
      if (end > i + 2) {
        flush();
        nodes.push({ type: 'del', children: parseInline(text.slice(i + 2, end), depth + 1) });
        i = end + 2;
        continue;
      }
    }

    if (depth < 6 && (ch === '*' || ch === '_')) {
      const isUnderscore = ch === '_';
      const prev = text[i - 1];
      if (!isUnderscore || !isWordChar(prev)) {
        if (!isUnderscore && text.startsWith('***', i) && text[i + 3] && !/[\s*]/.test(text[i + 3])) {
          const end = findClosingDelimiter(text, i + 3, '***', false);
          if (end > i + 3) {
            flush();
            nodes.push({ type: 'strong', children: [{ type: 'em', children: parseInline(text.slice(i + 3, end), depth + 1) }] });
            i = end + 3;
            continue;
          }
        }
        const dbl = ch + ch;
        if (text.startsWith(dbl, i) && text[i + 2] && !/\s/.test(text[i + 2]) && text[i + 2] !== ch) {
          const looksLikeKernelSymbol = isUnderscore && /^[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]*/.test(text.slice(i + 2));
          const end = looksLikeKernelSymbol ? -1 : findClosingDelimiter(text, i + 2, dbl, isUnderscore);
          if (end > i + 2) {
            const inner = text.slice(i + 2, end);
            if (!isUnderscore || (!/^[A-Za-z0-9_]+$/.test(inner) && !/(?:^|\s)__/.test(inner))) {
              flush();
              nodes.push({ type: 'strong', children: parseInline(inner, depth + 1) });
              i = end + 2;
              continue;
            }
          }
        }
        if (text[i + 1] && !/\s/.test(text[i + 1]) && text[i + 1] !== ch) {
          const end = findClosingDelimiter(text, i + 1, ch, isUnderscore);
          if (end > i + 1) {
            flush();
            nodes.push({ type: 'em', children: parseInline(text.slice(i + 1, end), depth + 1) });
            i = end + 1;
            continue;
          }
        }
      }
    }

    buf += ch;
    i++;
  }

  flush();
  return nodes;
}

function renderInlineNodes(host, nodes, options) {
  const doc = options.doc || document;
  const katex = options.katex ?? (typeof window !== 'undefined' ? window.katex : null);
  for (const node of nodes) {
    if (node.type === 'text') {
      host.append(doc.createTextNode(node.value));
    } else if (node.type === 'br') {
      host.append(doc.createElement('br'));
    } else if (node.type === 'code') {
      const trimmedCode = node.value.trim();
      const isCodeMedia = trimmedCode.includes('/') && !/\s/.test(trimmedCode) && isPreviewableMediaPath(trimmedCode);
      const isCodeAbsDir = !/\s/.test(trimmedCode) && /^\/(?:home|Users|tmp|var|opt)\/(?:[A-Za-z0-9._+-]+\/)+$/.test(trimmedCode);
      const isCodeAbsFile = !/\s/.test(trimmedCode) && BARE_ABS_FILE_RE.test(trimmedCode);
      if (isCodeMedia || isCodeAbsDir || isCodeAbsFile) {
        const parsed = parseLinkTarget(trimmedCode);
        if (parsed?.kind === 'file') {
          const display = formatFileDisplay('`' + trimmedCode + '`', parsed);
          const btn = doc.createElement('button');
          btn.type = 'button';
          btn.className = 'md-file-ref is-code';
          btn.title = shortenFilePath(parsed.path, options.workspaceCwd);
          btn.dataset.filePath = parsed.path;
          btn.append(doc.createTextNode(display.text));
          if (options.onFileClick) btn.onclick = () => options.onFileClick(parsed, display);
          if (isCodeMedia && options.onMediaRef) options.onMediaRef(parsed, display.text);
          host.append(btn);
          continue;
        }
      }
      const el = doc.createElement('code');
      el.textContent = node.value;
      host.append(el);
    } else if (node.type === 'strong' || node.type === 'em' || node.type === 'del') {
      const el = doc.createElement(node.type);
      renderInlineNodes(el, node.children, options);
      host.append(el);
    } else if (node.type === 'link') {
      const a = doc.createElement('a');
      a.href = node.href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      renderInlineNodes(a, node.children, options);
      host.append(a);
    } else if (node.type === 'file' || node.type === 'image') {
      const rawLabel = node.type === 'image' ? (node.alt || node.info.basename) : node.label;
      const display = formatFileDisplay(rawLabel, node.info);
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = display.isCode ? 'md-file-ref is-code' : 'md-file-ref';
      const shortPath = shortenFilePath(node.info.path, options.workspaceCwd);
      btn.title = node.info.loc ? `${shortPath} (${node.info.loc})` : shortPath;
      btn.dataset.filePath = node.info.path;
      if (node.info.line !== null) btn.dataset.fileLine = String(node.info.line);
      if (node.info.endLine !== null) btn.dataset.fileEndLine = String(node.info.endLine);
      btn.append(doc.createTextNode(display.text));
      if (display.loc) {
        const loc = doc.createElement('span');
        loc.className = 'md-file-loc';
        loc.textContent = display.loc;
        btn.append(loc);
      }
      if (options.onFileClick) {
        btn.onclick = () => options.onFileClick(node.info, display);
      }
      if (options.onMediaRef && isPreviewableMediaPath(node.info.path)) {
        options.onMediaRef(node.info, display.text);
      }
      host.append(btn);
    } else if (node.type === 'conversation') {
      const chip = doc.createElement('span');
      chip.className = 'md-conv-ref';
      chip.title = node.id;
      chip.textContent = node.label;
      host.append(chip);
    } else if (node.type === 'math') {
      if (katex) {
        const span = doc.createElement('span');
        try {
          katex.render(node.value, span, { displayMode: node.display, trust: false, throwOnError: true });
          host.append(span);
          continue;
        } catch { /* fall through to literal text */ }
      }
      host.append(doc.createTextNode(node.display ? `$$${node.value}$$` : `$${node.value}$`));
    }
  }
}

const MAX_MERMAID_CACHE = 64;
const mermaidSvgCache = new Map();
let mermaidLoadPromise = null;
let mermaidReady = false;
let mermaidRenderQueue = Promise.resolve();
let mermaidSeq = 0;
let mermaidModalState = null;

function defaultMermaidScriptUrl() {
  if (typeof window === 'undefined' || !window.location) return '/mobile/vendor/mermaid/mermaid.min.js?v=13.0.0';
  return window.location.pathname.startsWith('/work')
    ? '/work/vendor/mermaid/mermaid.min.js?v=13.0.0'
    : '/mobile/vendor/mermaid/mermaid.min.js?v=13.0.0';
}

function lruCacheSet(map, key, value, max) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > max) map.delete(map.keys().next().value);
}

function loadMermaidRuntime(scriptUrl) {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return Promise.reject(new Error('Mermaid requires a browser environment.'));
  }
  if (window.mermaid?.render) return Promise.resolve(window.mermaid);
  if (mermaidLoadPromise) return mermaidLoadPromise;
  mermaidLoadPromise = new Promise((resolve, reject) => {
    const existing = document.querySelector('script[data-mermaid-vendor="1"]');
    if (existing) {
      existing.addEventListener('load', () => window.mermaid?.render ? resolve(window.mermaid) : reject(new Error('Mermaid unavailable.')), { once: true });
      existing.addEventListener('error', () => { mermaidLoadPromise = null; reject(new Error('Mermaid script failed to load.')); }, { once: true });
      return;
    }
    const script = document.createElement('script');
    script.src = scriptUrl || defaultMermaidScriptUrl();
    script.async = true;
    script.dataset.mermaidVendor = '1';
    script.onload = () => {
      if (window.mermaid?.render) resolve(window.mermaid);
      else { mermaidLoadPromise = null; reject(new Error('Mermaid global not found.')); }
    };
    script.onerror = () => {
      script.remove();
      mermaidLoadPromise = null;
      reject(new Error('Mermaid script failed to load.'));
    };
    document.head.append(script);
  });
  return mermaidLoadPromise;
}

function initMermaidOnce(mermaid) {
  if (mermaidReady) return;
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    suppressErrorRendering: true,
    theme: 'base',
    themeVariables: {
      fontFamily: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Noto Sans CJK SC", "Microsoft YaHei", sans-serif',
      fontSize: '14px',
      background: '#f7f8f3',
      primaryColor: '#eef3ee',
      primaryBorderColor: '#1d4b37',
      primaryTextColor: '#1b2420',
      secondaryColor: '#f3f5f1',
      secondaryBorderColor: '#6b7c73',
      tertiaryColor: '#eef1ec',
      tertiaryBorderColor: '#8d9b93',
      lineColor: '#56675e',
      textColor: '#1b2420',
      edgeLabelBackground: '#f7f8f3',
    },
    flowchart: { wrappingWidth: 320, nodeSpacing: 34, rankSpacing: 38, curve: 'basis' },
    sequence: { useMaxWidth: true },
  });
  mermaidReady = true;
}

function sanitizeSvgTree(svgEl) {
  svgEl.querySelectorAll?.('script, iframe, object, embed').forEach(node => node.remove());
  const all = [svgEl, ...(svgEl.querySelectorAll ? Array.from(svgEl.querySelectorAll('*')) : [])];
  for (const node of all) {
    if (!node.attributes) continue;
    for (const attr of Array.from(node.attributes)) {
      const name = attr.name.toLowerCase();
      const val = String(attr.value || '').trim();
      if (name.startsWith('on')) node.removeAttribute(attr.name);
      else if ((name === 'href' || name === 'xlink:href') && /^javascript:/i.test(val)) node.removeAttribute(attr.name);
    }
  }
}

function parseSafeSvg(svgString, doc) {
  if (typeof DOMParser === 'undefined') return null;
  const parsed = new DOMParser().parseFromString(svgString, 'image/svg+xml');
  if (parsed.querySelector('parsererror')) return null;
  const root = parsed.documentElement;
  if (!root || root.localName !== 'svg') return null;
  const imported = doc.importNode ? doc.importNode(root, true) : root.cloneNode(true);
  sanitizeSvgTree(imported);
  return imported;
}

function formatMermaidType(rawType) {
  const t = String(rawType || '').toLowerCase();
  if (t.startsWith('flowchart')) return 'flowchart';
  if (t.startsWith('sequence')) return 'sequence';
  if (t.startsWith('state')) return 'state';
  if (t.startsWith('class')) return 'class';
  if (t.startsWith('er')) return 'ER';
  if (t.startsWith('gantt')) return 'gantt';
  if (t.startsWith('pie')) return 'pie';
  if (t.startsWith('gitgraph')) return 'git';
  if (t.startsWith('xychart')) return 'chart';
  if (t.startsWith('mindmap')) return 'mindmap';
  return t ? t.replace(/-v\d+$/, '') : '';
}

function parseSvgIntrinsicSize(svgEl, entry) {
  if (entry?.width > 0 && entry?.height > 0) return { width: entry.width, height: entry.height };
  const vb = svgEl?.getAttribute?.('viewBox')?.trim().split(/[\s,]+/).map(Number);
  if (vb?.length === 4 && vb[2] > 0 && vb[3] > 0) return { width: vb[2], height: vb[3] };
  return { width: 640, height: 480 };
}

const MERMAID_ZOOM_STEPS = [50, 75, 100, 125, 150, 200, 250, 350];

function ensureMermaidModal(doc, onCopy) {
  let modal = doc.getElementById('md-mermaid-modal');
  if (modal) {
    if (onCopy) modal._onCopy = onCopy;
    return modal;
  }
  modal = doc.createElement('dialog');
  modal.id = 'md-mermaid-modal';
  modal.className = 'md-mermaid-modal';
  modal.setAttribute('aria-label', 'Mermaid 图表预览');

  const head = doc.createElement('div');
  head.className = 'md-mermaid-modal-head';
  const title = doc.createElement('strong');
  title.className = 'md-mermaid-modal-title';
  title.textContent = 'Mermaid 图表';

  const tools = doc.createElement('div');
  tools.className = 'md-mermaid-modal-tools';

  const mkBtn = (label, cls, aria) => {
    const b = doc.createElement('button');
    b.type = 'button';
    b.className = cls || 'md-mermaid-btn';
    b.textContent = label;
    if (aria) b.setAttribute('aria-label', aria);
    return b;
  };
  const zoomOut = mkBtn('−', 'md-mermaid-btn', '缩小');
  const zoomFit = mkBtn('适应', 'md-mermaid-btn', '适应窗口');
  const zoomIn = mkBtn('＋', 'md-mermaid-btn', '放大');
  const copyBtn = mkBtn('复制源码', 'md-mermaid-btn');
  const dlBtn = mkBtn('下载 SVG', 'md-mermaid-btn');
  const closeBtn = mkBtn('关闭', 'md-mermaid-btn is-primary');
  tools.append(zoomOut, zoomFit, zoomIn, copyBtn, dlBtn, closeBtn);
  head.append(title, tools);

  const stage = doc.createElement('div');
  stage.className = 'md-mermaid-modal-stage is-fit';
  modal.append(head, stage);
  doc.body.append(modal);

  const applyZoom = () => {
    if (!mermaidModalState) return;
    const { svgEl, width, height, zoom } = mermaidModalState;
    if (!svgEl) return;
    if (zoom === 'fit') {
      stage.classList.add('is-fit');
      const availW = Math.max(240, (stage.clientWidth || 720) - 28);
      const availH = Math.max(200, (stage.clientHeight || 520) - 28);
      const scale = Math.min(1.6, availW / width, availH / height);
      svgEl.style.width = Math.max(120, Math.round(width * scale)) + 'px';
      svgEl.style.height = 'auto';
      svgEl.style.maxWidth = 'none';
      zoomFit.textContent = '适应';
    } else {
      stage.classList.remove('is-fit');
      svgEl.style.width = Math.round(width * (zoom / 100)) + 'px';
      svgEl.style.height = 'auto';
      svgEl.style.maxWidth = 'none';
      zoomFit.textContent = zoom + '%';
    }
  };

  zoomOut.onclick = () => {
    if (!mermaidModalState) return;
    const cur = mermaidModalState.zoom === 'fit' ? 100 : mermaidModalState.zoom;
    const prev = [...MERMAID_ZOOM_STEPS].reverse().find(z => z < cur);
    mermaidModalState.zoom = prev || MERMAID_ZOOM_STEPS[0];
    applyZoom();
  };
  zoomIn.onclick = () => {
    if (!mermaidModalState) return;
    const cur = mermaidModalState.zoom === 'fit' ? 100 : mermaidModalState.zoom;
    mermaidModalState.zoom = MERMAID_ZOOM_STEPS.find(z => z > cur) || MERMAID_ZOOM_STEPS.at(-1);
    applyZoom();
  };
  zoomFit.onclick = () => {
    if (!mermaidModalState) return;
    mermaidModalState.zoom = mermaidModalState.zoom === 'fit' ? 100 : 'fit';
    applyZoom();
  };
  copyBtn.onclick = () => {
    if (!mermaidModalState) return;
    const fn = modal._onCopy;
    if (fn) fn(mermaidModalState.source, copyBtn);
    else if (navigator.clipboard?.writeText) void navigator.clipboard.writeText(mermaidModalState.source);
  };
  dlBtn.onclick = () => {
    if (!mermaidModalState?.svgText) return;
    const blob = new Blob([mermaidModalState.svgText], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = doc.createElement('a');
    a.href = url;
    a.download = `mermaid-${mermaidModalState.diagramType || 'diagram'}.svg`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  closeBtn.onclick = () => modal.close();
  modal.addEventListener('click', e => { if (e.target === modal) modal.close(); });
  modal.addEventListener('close', () => {
    mermaidModalState = null;
    stage.replaceChildren();
  });
  modal._onCopy = onCopy || null;
  modal._applyZoom = applyZoom;
  modal._stage = stage;
  modal._title = title;
  return modal;
}

function openMermaidModal(entry, source, options) {
  const doc = options.doc || document;
  const modal = ensureMermaidModal(doc, options.onCopy);
  const svgEl = parseSafeSvg(entry.svg, doc);
  if (!svgEl) return;
  const { width, height } = parseSvgIntrinsicSize(svgEl, entry);
  svgEl.removeAttribute('width');
  svgEl.removeAttribute('height');
  const typeLabel = formatMermaidType(entry.diagramType);
  modal._title.textContent = typeLabel ? `Mermaid · ${typeLabel}` : 'Mermaid 图表';
  modal._stage.replaceChildren(svgEl);
  mermaidModalState = { svgEl, svgText: entry.svg, source, width, height, diagramType: typeLabel || 'diagram', zoom: 'fit' };
  if (!modal.open) modal.showModal();
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => modal._applyZoom?.());
  else modal._applyZoom?.();
}

function enqueueMermaidRender(source, scriptUrl, explicitMermaid) {
  const key = source.trim();
  const cached = mermaidSvgCache.get(key);
  if (cached) return Promise.resolve(cached);
  const task = mermaidRenderQueue.then(async () => {
    const again = mermaidSvgCache.get(key);
    if (again) return again;
    const mermaid = explicitMermaid || await loadMermaidRuntime(scriptUrl);
    initMermaidOnce(mermaid);
    const id = 'pm-mmd-' + (++mermaidSeq);
    const res = await mermaid.render(id, key);
    const entry = {
      svg: res.svg,
      diagramType: res.diagramType || '',
      width: Number(res.width) || 0,
      height: Number(res.height) || 0,
    };
    lruCacheSet(mermaidSvgCache, key, entry, MAX_MERMAID_CACHE);
    return entry;
  });
  mermaidRenderQueue = task.catch(() => {});
  return task;
}

function renderMermaidBlock(host, block, options, doc) {
  const source = block.text.trim();
  const wrap = doc.createElement('div');
  wrap.className = 'md-code md-mermaid';

  const bar = doc.createElement('div');
  bar.className = 'md-code-bar';
  const lang = doc.createElement('span');
  lang.className = 'md-code-lang';
  lang.textContent = 'mermaid';
  const actions = doc.createElement('span');
  actions.className = 'md-code-actions';

  const zoomBtn = doc.createElement('button');
  zoomBtn.type = 'button';
  zoomBtn.className = 'md-copy-btn md-mermaid-zoom-btn';
  zoomBtn.textContent = '放大';
  zoomBtn.hidden = true;

  const toggleBtn = doc.createElement('button');
  toggleBtn.type = 'button';
  toggleBtn.className = 'md-copy-btn md-mermaid-toggle-btn';
  toggleBtn.textContent = '源码';
  toggleBtn.hidden = true;

  actions.append(zoomBtn, toggleBtn);
  if (options.onCopy) {
    const copyBtn = doc.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'md-copy-btn';
    copyBtn.textContent = '复制';
    copyBtn.onclick = () => options.onCopy(block.text, copyBtn);
    actions.append(copyBtn);
  }
  bar.append(lang, actions);

  const stage = doc.createElement('div');
  stage.className = 'md-mermaid-stage';
  stage.hidden = true;

  const pre = doc.createElement('pre');
  const code = doc.createElement('code');
  code.textContent = block.text;
  pre.append(code);

  wrap.append(bar, stage, pre);
  host.append(wrap);

  if (!source || options.mermaid === false) return;
  const canRender = Boolean(options.mermaid) || (typeof window !== 'undefined' && typeof document !== 'undefined' && typeof DOMParser !== 'undefined');
  if (!canRender) return;

  let renderedEntry = null;
  let showingSource = false;

  const applyView = () => {
    if (!renderedEntry) {
      stage.hidden = true;
      pre.hidden = false;
      zoomBtn.hidden = true;
      toggleBtn.hidden = true;
      return;
    }
    stage.hidden = showingSource;
    pre.hidden = !showingSource;
    zoomBtn.hidden = showingSource;
    toggleBtn.hidden = false;
    toggleBtn.textContent = showingSource ? '图表' : '源码';
  };

  const mountEntry = entry => {
    const svgEl = parseSafeSvg(entry.svg, doc);
    if (!svgEl) return false;
    renderedEntry = entry;
    const typeLabel = formatMermaidType(entry.diagramType);
    lang.textContent = typeLabel ? `mermaid · ${typeLabel}` : 'mermaid';
    stage.replaceChildren(svgEl);
    stage.classList.add('is-ready');
    stage.title = '点击放大查看图表';
    stage.onclick = () => openMermaidModal(entry, block.text, options);
    zoomBtn.onclick = () => openMermaidModal(entry, block.text, options);
    toggleBtn.onclick = () => {
      showingSource = !showingSource;
      applyView();
    };
    wrap.classList.add('is-rendered');
    wrap.classList.remove('is-error');
    applyView();
    return true;
  };

  const cached = mermaidSvgCache.get(source);
  if (cached && mountEntry(cached)) return;

  const hint = doc.createElement('span');
  hint.className = 'md-mermaid-loading';
  hint.textContent = '正在渲染图表…';
  stage.replaceChildren(hint);
  stage.hidden = false;

  void enqueueMermaidRender(source, options.mermaidUrl || defaultMermaidScriptUrl(), options.mermaid).then(entry => {
    if (!mountEntry(entry)) {
      wrap.classList.add('is-error');
      applyView();
    }
  }, () => {
    wrap.classList.add('is-error');
    lang.textContent = 'mermaid · 源码';
    applyView();
  });
}

function renderBlocks(host, blocks, options) {
  const doc = options.doc || document;
  const katex = options.katex ?? (typeof window !== 'undefined' ? window.katex : null);
  for (const block of blocks) {
    if (block.type === 'heading') {
      const tag = 'h' + Math.min(6, Math.max(3, block.level + 1));
      const h = doc.createElement(tag);
      h.className = 'md-h md-h' + block.level;
      renderInlineNodes(h, parseInline(block.text), options);
      host.append(h);
    } else if (block.type === 'hr') {
      const hr = doc.createElement('hr');
      hr.className = 'md-hr';
      host.append(hr);
    } else if (block.type === 'paragraph') {
      const p = doc.createElement('p');
      renderInlineNodes(p, parseInline(block.text), options);
      host.append(p);
    } else if (block.type === 'code') {
      if (/^mermaid$/i.test(block.lang || '')) {
        renderMermaidBlock(host, block, options, doc);
        continue;
      }
      const wrap = doc.createElement('div');
      wrap.className = 'md-code';
      const bar = doc.createElement('div');
      bar.className = 'md-code-bar';
      const lang = doc.createElement('span');
      lang.className = 'md-code-lang';
      lang.textContent = block.lang || 'code';
      bar.append(lang);
      if (options.onCopy) {
        const copyBtn = doc.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'md-copy-btn';
        copyBtn.textContent = '复制';
        copyBtn.onclick = () => options.onCopy(block.text, copyBtn);
        bar.append(copyBtn);
      }
      wrap.append(bar);
      const pre = doc.createElement('pre');
      const code = doc.createElement('code');
      code.textContent = block.text;
      pre.append(code);
      wrap.append(pre);
      host.append(wrap);
    } else if (block.type === 'math') {
      const box = doc.createElement('div');
      box.className = 'md-math';
      let rendered = false;
      if (katex) {
        try {
          katex.render(block.text, box, { displayMode: true, trust: false, throwOnError: true });
          rendered = true;
        } catch { /* fall back */ }
      }
      if (!rendered) {
        const pre = doc.createElement('pre');
        pre.textContent = block.text;
        box.append(pre);
      }
      host.append(box);
    } else if (block.type === 'blockquote') {
      const bq = doc.createElement('blockquote');
      bq.className = 'md-quote';
      renderBlocks(bq, block.blocks, options);
      host.append(bq);
    } else if (block.type === 'list') {
      const list = doc.createElement(block.ordered ? 'ol' : 'ul');
      if (block.ordered && block.start !== 1) list.start = block.start;
      for (const item of block.items) {
        const li = doc.createElement('li');
        if (item.checked !== null) {
          li.className = 'md-task';
          const box = doc.createElement('input');
          box.type = 'checkbox';
          box.disabled = true;
          box.checked = item.checked;
          li.append(box);
        }
        if (item.blocks.length === 1 && item.blocks[0].type === 'paragraph') {
          renderInlineNodes(li, parseInline(item.blocks[0].text), options);
        } else {
          renderBlocks(li, item.blocks, options);
        }
        list.append(li);
      }
      host.append(list);
    } else if (block.type === 'table') {
      const wrap = doc.createElement('div');
      wrap.className = 'md-table-wrap';
      const table = doc.createElement('table');
      table.className = 'md-table';
      const thead = doc.createElement('thead');
      const hr = doc.createElement('tr');
      const cols = Math.max(block.headers.length, ...block.rows.map(r => r.length));
      for (let c = 0; c < cols; c++) {
        const th = doc.createElement('th');
        if (block.align[c]) th.style.textAlign = block.align[c];
        renderInlineNodes(th, parseInline(block.headers[c] || ''), options);
        hr.append(th);
      }
      thead.append(hr);
      table.append(thead);
      if (block.rows.length) {
        const tbody = doc.createElement('tbody');
        for (const row of block.rows) {
          const tr = doc.createElement('tr');
          for (let c = 0; c < cols; c++) {
            const td = doc.createElement('td');
            if (block.align[c]) td.style.textAlign = block.align[c];
            renderInlineNodes(td, parseInline(row[c] || ''), options);
            tr.append(td);
          }
          tbody.append(tr);
        }
        table.append(tbody);
      }
      wrap.append(table);
      host.append(wrap);
    }
  }
}

export function renderMarkdown(host, text, options = {}) {
  const blocks = parseBlocks(text);
  renderBlocks(host, blocks, options);
}
