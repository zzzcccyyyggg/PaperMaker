// Positions index the author's untouched UTF-16 string. The scanner's copy masks
// comments and literal environments without shifting even a CRLF or a surrogate.
const literalEnvs = new Set(['verbatim', 'verbatim*', 'Verbatim', 'BVerbatim', 'LVerbatim', 'lstlisting', 'minted', 'comment']);
const headingLevels = { part: 1, chapter: 1, section: 1, subsection: 2, subsubsection: 3, paragraph: 4, subparagraph: 5 };
const twoPathInputs = new Set(['import', 'subimport', 'inputfrom', 'subinputfrom', 'includefrom', 'subincludefrom']);
const tableEnvs = new Set(['table', 'table*', 'sidewaystable', 'sidewaystable*', 'tabular', 'tabular*', 'tabularx', 'longtable']);
const grids = new Set(['tabular', 'tabular*', 'tabularx', 'longtable']);
const figureEnvs = new Set(['figure', 'figure*', 'sidewaysfigure', 'sidewaysfigure*', 'wrapfigure']);
const mathEnvs = new Set(['equation', 'align', 'alignat', 'gather', 'multline', 'displaymath', 'flalign', 'eqnarray']);
const isLetter = char => char !== undefined && /[A-Za-z@]/.test(char);
const isSpace = char => char !== undefined && /\s/.test(char);
const isNewline = char => char === '\r' || char === '\n';
const withoutStar = name => name.replace(/\*$/, '');

function spaces(text, start) {
  while (isSpace(text[start])) start++;
  return start;
}

function command(text, start) {
  let end = start + 1;
  if (isLetter(text[end])) {
    while (isLetter(text[end])) end++;
  } else if (end < text.length) end++;
  return { name: text.slice(start + 1, end), start, end };
}

// Braces protect closing brackets in optional TeX arguments such as [{[a]}].
function group(text, start, open = '{') {
  start = spaces(text, start);
  if (text[start] !== open) return null;
  const close = open === '{' ? '}' : ']';
  let depth = 1, braces = 0;
  for (let i = start + 1; i < text.length; i++) {
    const char = text[i];
    if (char === '\\') { i++; continue; }
    if (open === '[' && char === '{') { braces++; continue; }
    if (open === '[' && char === '}' && braces) { braces--; continue; }
    if (braces) continue;
    if (char === open) depth++;
    if (char === close && --depth === 0) return { start, end: i + 1, value: text.slice(start + 1, i) };
  }
  return null;
}

function argumentsAfter(text, cmd) {
  let end = cmd.end;
  if (text[end] === '*') end++;
  const options = [];
  let opt;
  while ((opt = group(text, end, '['))) { options.push(opt); end = opt.end; }
  return { end, options, arg: group(text, end) };
}

function verbEnd(text, cmd) {
  let pos = cmd.end + (text[cmd.end] === '*' ? 1 : 0);
  const delim = text[pos];
  if (!delim || isSpace(delim)) return cmd.end;
  for (let i = pos + 1; i < text.length && !isNewline(text[i]); i++) {
    if (text[i] === delim) return i + 1;
  }
  return cmd.end;
}

function mask(text) {
  const pattern = /\\(?:[A-Za-z@]+|[\s\S])|%[^\r\n]*/g;
  const parts = [];
  let last = 0, m;
  function replace(start, end, fill) {
    parts.push(text.slice(last, start), text.slice(start, end).replace(/[^\r\n]/g, fill));
    last = end;
  }
  while ((m = pattern.exec(text))) {
    if (m[0][0] === '%') {
      replace(m.index, pattern.lastIndex, ' ');
    } else if (m[0] === '\\verb') {
      const end = verbEnd(text, { end: pattern.lastIndex });
      replace(pattern.lastIndex, end, 'x');
      pattern.lastIndex = end;
    } else if (m[0] === '\\begin') {
      const arg = group(text, pattern.lastIndex);
      if (!arg || !literalEnvs.has(arg.value)) continue;
      const finish = text.indexOf('\\end{' + arg.value + '}', arg.end);
      const end = finish < 0 ? text.length : finish;
      replace(arg.end, end, 'x');
      pattern.lastIndex = end;
    }
  }
  return parts.length ? parts.join('') + text.slice(last) : text;
}

function nextBreak(text, i) {
  return i + (text[i] === '\r' && text[i + 1] === '\n' ? 2 : 1);
}

function lineNumbers(text) {
  const starts = [0];
  for (let i = 0; i < text.length;) {
    if (isNewline(text[i])) { i = nextBreak(text, i); starts.push(i); }
    else i++;
  }
  return offset => {
    let low = 0, high = starts.length;
    while (low + 1 < high) {
      const mid = (low + high) >>> 1;
      if (starts[mid] <= offset) low = mid;
      else high = mid;
    }
    return low + 1;
  };
}

function findEnvironmentEnd(text, opening, limit = text.length) {
  const name = opening.value;
  let depth = 1;
  for (let i = opening.end; i < limit;) {
    const slash = text.indexOf('\\', i);
    if (slash < 0 || slash >= limit) break;
    const cmd = command(text, slash);
    i = cmd.end;
    if (cmd.name !== 'begin' && cmd.name !== 'end') continue;
    const env = group(text, i);
    if (!env) continue;
    i = env.end;
    if (env.value !== name) continue;
    if (cmd.name === 'begin') depth++;
    else if (--depth === 0) return { bodyEnd: slash, end: i };
  }
  return null;
}

function documentBounds(text) {
  let depth = 0;
  for (let i = 0; i < text.length;) {
    const char = text[i];
    if (char === '{') depth++;
    if (char === '}') depth = Math.max(0, depth - 1);
    if (char !== '\\') { i++; continue; }
    const cmd = command(text, i);
    i = cmd.end;
    if (depth || cmd.name !== 'begin') continue;
    const arg = group(text, i);
    if (!arg) continue;
    const end = findEnvironmentEnd(text, arg);
    if (arg.value === 'document') return [arg.end, end?.bodyEnd ?? text.length];
    if (end) i = end.end;
  }
  return [0, text.length];
}

function findCommand(text, wanted, start = 0, end = text.length) {
  for (let i = start; i < end;) {
    if (text[i] !== '\\') { i++; continue; }
    const cmd = command(text, i);
    if (cmd.name === wanted) {
      const args = argumentsAfter(text, cmd);
      if (args.arg && args.arg.end <= end) return { ...cmd, arg: args.arg, options: args.options };
    }
    i = cmd.end;
  }
  return null;
}

function followingLabel(text, pos) {
  const i = spaces(text, pos);
  if (text[i] !== '\\') return null;
  const cmd = command(text, i);
  if (cmd.name !== 'label') return null;
  return group(text, cmd.end);
}

function closeMath(text, start, delimiter, limit) {
  const finder = /[\\$]/g;
  finder.lastIndex = start;
  let token;
  while ((token = finder.exec(text)) && token.index < limit) {
    const i = token.index;
    if (text.startsWith(delimiter, i)) return i + delimiter.length;
    if (text[i] === '\\') finder.lastIndex = command(text, i).end;
  }
  return -1;
}

function pathArgument(text, cmd) {
  const arg = argumentsAfter(text, cmd).arg;
  if (twoPathInputs.has(cmd.name)) {
    const file = arg && group(text, arg.end);
    if (!file) return null;
    return { end: file.end, path: [arg.value.replace(/\/+$/, ''), file.value].filter(Boolean).join('/') };
  }
  if (arg) return { end: arg.end, path: arg.value.trim() };
  if (cmd.name !== 'input') return null;
  const start = spaces(text, cmd.end);
  const unbraced = /^[^\s\\{}%]+/.exec(text.slice(start));
  return unbraced ? { end: start + unbraced[0].length, path: unbraced[0] } : null;
}

/** Returns non-overlapping entries in source order, with exclusive end offsets. */
export function parseFile(text, file = '', macros = null) {
  const syntax = mask(text), getLine = lineNumbers(text);
  const [begin, limit] = documentBounds(syntax);
  const entries = [];
  function emit(kind, start, end, properties = {}) {
    while (start < end && isSpace(syntax[start])) start++;
    while (end > start && isSpace(syntax[end - 1])) end--;
    if (start === end) return;
    const raw = text.slice(start, end);
    if (kind === 'paragraph') {
      const label = findCommand(syntax, 'label', start, end)?.arg;
      if (label) properties.label = label.value.trim();
    }
    entries.push({ kind, file, start, end, line: getLine(start), endLine: getLine(end - 1), raw, ...properties });
  }
  let pending = begin, depth = 0;
  function standalone(kind, start, end, props) {
    emit('paragraph', pending, start);
    emit(kind, start, end, props);
    pending = end;
    return end;
  }
  function display(start, end) {
    const trailing = followingLabel(syntax, end);
    const label = findCommand(syntax, 'label', start, end)?.arg ?? trailing;
    return standalone('equation', start, trailing?.end ?? end, label ? { label: label.value.trim() } : {});
  }
  for (let i = begin; i < limit;) {
    const char = syntax[i];
    if (isNewline(char) && !depth) {
      const end = nextBreak(text, i);
      let j = end;
      while (text[j] === ' ' || text[j] === '\t') j++;
      // A commented-out line is not a TeX paragraph break.
      if (isNewline(text[j])) { emit('paragraph', pending, i); pending = j; }
      i = end;
      continue;
    }
    if (char === '{') depth++;
    if (char === '}') depth = Math.max(0, depth - 1);
    if (char === '$') {
      const doubled = syntax[i + 1] === '$';
      const end = closeMath(syntax, i + (doubled ? 2 : 1), doubled ? '$$' : '$', limit);
      if (end !== -1) {
        i = doubled && !depth ? display(i, end) : end;
        continue;
      }
    }
    if (char !== '\\') { i++; continue; }
    const cmd = command(syntax, i);
    if (cmd.name === '[' || cmd.name === '(') {
      const end = closeMath(syntax, cmd.end, cmd.name === '[' ? '\\]' : '\\)', limit);
      if (end !== -1) {
        i = cmd.name === '[' && !depth ? display(i, end) : end;
        continue;
      }
    }
    if (depth) { i = cmd.end; continue; }
    if (Object.hasOwn(headingLevels, cmd.name)) {
      const arg = argumentsAfter(syntax, cmd).arg;
      if (arg && arg.end <= limit) {
        const label = followingLabel(syntax, arg.end);
        i = standalone('heading', i, label?.end ?? arg.end, {
          level: headingLevels[cmd.name], title: plain(text.slice(arg.start + 1, arg.end - 1), macros),
          ...(label ? { label: label.value.trim() } : {})
        });
        continue;
      }
    }
    if (['input', 'include', 'subfile'].includes(cmd.name) || twoPathInputs.has(cmd.name)) {
      const path = pathArgument(syntax, cmd);
      if (path && path.path && !/[\\{}#$]/.test(path.path) && path.end <= limit) {
        i = standalone('include', i, path.end, { path: path.path });
        continue;
      }
    }
    if (cmd.name === 'begin') {
      const env = group(syntax, cmd.end);
      if (env) {
        const closing = findEnvironmentEnd(syntax, env, limit);
        const end = closing?.end ?? limit;
        if (env.value === 'comment') {
          emit('paragraph', pending, i);
          i = pending = end;
          continue;
        }
        const trailing = followingLabel(syntax, end);
        const label = findCommand(syntax, 'label', env.end, end)?.arg ?? trailing;
        const name = env.value;
        const kind = tableEnvs.has(name) ? 'table' : figureEnvs.has(name) ? 'figure' : mathEnvs.has(withoutStar(name)) ? 'equation' : 'block';
        const caption = (kind === 'table' || kind === 'figure') && findCommand(syntax, 'caption', env.end, end);
        i = standalone(kind, i, trailing?.end ?? end, {
          environment: name, ...(label ? { label: label.value.trim() } : {}),
          ...(caption ? { title: plain(text.slice(caption.arg.start + 1, caption.arg.end - 1), macros) } : {})
        });
        continue;
      }
    }
    if (cmd.name === 'par') { emit('paragraph', pending, i); pending = cmd.end; }
    i = cmd.end;
  }
  emit('paragraph', pending, limit);
  return entries;
}

const accents = { "'": '\u0301', '"': '\u0308', '^': '\u0302', '~': '\u0303', '=': '\u0304', '.': '\u0307', c: '\u0327', v: '\u030c', H: '\u030b', k: '\u0328', u: '\u0306', r: '\u030a' };
accents[String.fromCharCode(96)] = '\u0300';
const literalCommands = { '&': '&', '%': '%', '#': '#', '$': '$', '_': '_', '{': '{', '}': '}', '~': '~', ' ': ' ', ',': '\u2009', ';': ' ', ':': ' ', '!': '', '/': '', ldots: '…', dots: '…', textemdash: '—', textendash: '–', textasciitilde: '~', textbackslash: '\\', LaTeX: 'LaTeX', TeX: 'TeX', S: '§', P: '¶', dag: '†', ddag: '‡', copyright: '©', checkmark: '✓', ae: 'æ', AE: 'Æ', oe: 'œ', OE: 'Œ', ss: 'ß', aa: 'å', AA: 'Å', o: 'ø', O: 'Ø', l: 'ł', L: 'Ł', i: 'ı', j: 'ȷ' };
const styles = { emph: 'em', textit: 'em', textsl: 'em', textbf: 'strong', texttt: 'code', textsc: 'span', underline: 'u', textsuperscript: 'sup', textsubscript: 'sub', textrm: 'span', textsf: 'span', textnormal: 'span', mbox: 'span', text: 'span' };
const ignoredSwitches = new Set(['noindent', 'indent', 'ignorespaces', 'protect', 'leavevmode', 'centering', 'raggedright', 'raggedleft', 'tiny', 'scriptsize', 'footnotesize', 'small', 'normalsize', 'large', 'Large', 'LARGE', 'huge', 'Huge', 'bfseries', 'itshape', 'rmfamily', 'sffamily', 'ttfamily', 'scshape', 'normalfont', 'hfill', 'vfill', 'smallskip', 'medskip', 'bigskip', 'xspace']);
const protectedMacros = new Set(['begin', 'end', 'ref', 'eqref', 'pageref', 'autoref', 'cref', 'Cref', 'cite', 'citep', 'citet', 'label', 'caption', 'input', 'include', 'section', 'subsection', 'subsubsection', 'paragraph', 'subparagraph', 'part', 'chapter', 'textbf', 'emph', 'textit', 'texttt', 'textsc', 'url', 'href', 'footnote', 'item', 'includegraphics', 'multicolumn', 'multirow', 'title', 'author', 'date', 'maketitle', 'newcommand', 'renewcommand', 'providecommand', 'DeclareRobustCommand', 'def', 'textcolor', 'color', 'verb']);

function stripTeXComments(value) {
  return value.replace(/(?<!\\)%[^\r\n]*/g, '');
}

function macroNameAt(text, syntax, pos) {
  pos = spaces(syntax, pos);
  if (syntax[pos] === '{') {
    const g = group(syntax, pos);
    if (!g) return null;
    const inner = text.slice(g.start + 1, g.end - 1).trim();
    const m = /^\\([A-Za-z]+)$/.exec(inner);
    return m ? { name: m[1], end: g.end } : null;
  }
  if (syntax[pos] === '\\') {
    const c = command(syntax, pos);
    return /^[A-Za-z]+$/.test(c.name) ? { name: c.name, end: c.end } : null;
  }
  return null;
}

function consumeMacroDef(text, syntax, cmd) {
  let pos = cmd.end;
  if (syntax[pos] === '*') pos++;
  const target = macroNameAt(text, syntax, pos);
  if (!target) return null;
  pos = target.end;
  let argc = 0, defaultArg = null;
  const opt1 = group(syntax, pos, '[');
  if (opt1 && /^\s*[0-9]\s*$/.test(opt1.value)) {
    argc = Number(opt1.value.trim());
    pos = opt1.end;
    const opt2 = group(syntax, pos, '[');
    if (opt2 && argc >= 1) {
      defaultArg = text.slice(opt2.start + 1, opt2.end - 1);
      pos = opt2.end;
    }
  }
  const body = group(syntax, pos);
  if (!body) return null;
  return { name: target.name, argc, defaultArg, body: stripTeXComments(text.slice(body.start + 1, body.end - 1)), end: body.end };
}

export function parseMacros(text, existing = new Map()) {
  const macros = existing instanceof Map ? existing : new Map();
  const syntax = mask(text);
  const branchStack = [];
  for (let i = 0; i < syntax.length;) {
    if (syntax[i] !== '\\') { i++; continue; }
    const cmd = command(syntax, i);
    i = cmd.end;
    if (/^if[A-Za-z]+$/.test(cmd.name) && cmd.name !== 'iff') {
      branchStack.push(false);
      continue;
    }
    if (cmd.name === 'else') {
      if (branchStack.length) branchStack[branchStack.length - 1] = true;
      continue;
    }
    if (cmd.name === 'fi') {
      branchStack.pop();
      continue;
    }
    if (!['newcommand', 'renewcommand', 'providecommand', 'DeclareRobustCommand'].includes(cmd.name)) continue;
    const def = consumeMacroDef(text, syntax, cmd);
    if (!def) continue;
    i = def.end;
    if (protectedMacros.has(def.name)) continue;
    const inElse = branchStack.some(Boolean);
    if (inElse && macros.has(def.name)) continue;
    if (cmd.name === 'providecommand' && macros.has(def.name)) continue;
    macros.set(def.name, { argc: def.argc, defaultArg: def.defaultArg, body: def.body });
  }
  return macros;
}

function expandMacro(macro, text, syntax, cmd) {
  let pos = cmd.end;
  const args = [];
  if (macro.argc > 0) {
    let needed = macro.argc;
    if (macro.defaultArg !== null) {
      const opt = group(syntax, pos, '[');
      if (opt) { args.push(text.slice(opt.start + 1, opt.end - 1)); pos = opt.end; }
      else args.push(macro.defaultArg);
      needed--;
    }
    for (let k = 0; k < needed; k++) {
      const g = group(syntax, pos);
      if (!g) return null;
      args.push(text.slice(g.start + 1, g.end - 1));
      pos = g.end;
    }
  }
  let expanded = macro.body.replace(/#([1-9])/g, (_, idx) => args[Number(idx) - 1] ?? '');
  if (/\\xspace\b\s*$/.test(expanded)) {
    const nextChar = text[pos];
    const needsSpace = Boolean(nextChar && /[A-Za-z0-9\u4e00-\u9fff]/.test(nextChar));
    expanded = expanded.replace(/\\xspace\b\s*$/, needsSpace ? ' ' : '');
  }
  return { expanded, end: pos };
}

function accent(text, cmd) {
  if (!Object.hasOwn(accents, cmd.name)) return null;
  let start = cmd.end;
  if (isLetter(cmd.name)) start = spaces(text, start);
  const arg = group(text, start);
  let letter = arg?.value ?? text[start];
  if (letter === '\\i') letter = 'i';
  if (letter === '\\j') letter = 'j';
  if (!letter || !/^\p{L}$/u.test(letter)) return null;
  return { text: (letter + accents[cmd.name]).normalize('NFC'), end: arg?.end ?? start + letter.length };
}

// Plain display text for headings, search, and bibliography fields. Unknown commands
// keep their arguments, so readers can still identify custom manuscript macros.
export function plain(value, macros = null, depth = 0) {
  if (depth > 8) return value;
  const syntax = mask(value);
  const out = [];
  for (let i = 0; i < value.length;) {
    const char = value[i];
    if (char === '\\') {
      const cmd = command(value, i), args = argumentsAfter(syntax, cmd), arg = args.arg;
      const mark = accent(value, cmd);
      if (mark) { out.push(mark.text); i = mark.end; continue; }
      if (['newcommand', 'renewcommand', 'providecommand', 'DeclareRobustCommand'].includes(cmd.name)) {
        const def = consumeMacroDef(value, syntax, cmd);
        if (def) { i = def.end; continue; }
      }
      if (cmd.name === 'textcolor' || cmd.name === 'colorbox') {
        const body = arg && group(syntax, arg.end);
        if (body) { out.push(plain(value.slice(body.start + 1, body.end - 1), macros, depth + 1)); i = body.end; continue; }
      }
      if (cmd.name === 'color' && arg) { i = arg.end; continue; }
      if (ignoredSwitches.has(cmd.name)) { i = cmd.end; continue; }
      if (Object.hasOwn(literalCommands, cmd.name)) { out.push(literalCommands[cmd.name]); i = cmd.end; continue; }
      if (Object.hasOwn(styles, cmd.name) && arg) { out.push(plain(value.slice(arg.start + 1, arg.end - 1), macros, depth + 1)); i = arg.end; continue; }
      const macro = macros?.get?.(cmd.name);
      if (macro) {
        const exp = expandMacro(macro, value, syntax, cmd);
        if (exp) { out.push(plain(exp.expanded, macros, depth + 1)); i = exp.end; continue; }
      }
      if (arg) { out.push(value.slice(i, arg.end)); i = arg.end; continue; }
      out.push(value.slice(i, cmd.end));
      i = cmd.end;
    } else if (char === '%') {
      while (i < value.length && !isNewline(value[i])) i++;
      if (i < value.length) i = nextBreak(value, i);
    } else {
      if (char !== '{' && char !== '}') out.push(char === '~' ? ' ' : char);
      i++;
    }
  }
  return out.join('').replace(/\s+/g, ' ').trim();
}

function quotedBib(text, start) {
  let braces = 0;
  for (let i = start + 1; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') { i++; continue; }
    if (c === '{') braces++;
    if (c === '}') braces = Math.max(0, braces - 1);
    if (!braces && c === '"') return { value: text.slice(start + 1, i), end: i + 1 };
  }
  return null;
}

/** BibTeX and biblatex entries. Braces, quotes and concatenated @strings stay scoped. */
export function parseBibliography(text) {
  const result = new Map(), strings = new Map();
  const entries = /@\s*([a-z]+)\s*([({])/gi;
  let match;
  while ((match = entries.exec(text))) {
    const lineStart = Math.max(text.lastIndexOf('\n', match.index - 1), text.lastIndexOf('\r', match.index - 1)) + 1;
    if (/^\s*%/.test(text.slice(lineStart, match.index))) continue;
    const type = match[1].toLowerCase(), close = match[2] === '{' ? '}' : ')';
    let i = spaces(text, entries.lastIndex);
    if (type === 'comment' || type === 'preamble') {
      if (match[2] === '{') entries.lastIndex = group(text, entries.lastIndex - 1)?.end ?? entries.lastIndex;
      else {
        const end = text.indexOf('\n', i);
        entries.lastIndex = end < 0 ? text.length : end;
      }
      continue;
    }
    let key = '';
    if (type !== 'string') {
      const start = i;
      while (i < text.length && text[i] !== ',' && text[i] !== close && !isNewline(text[i])) i++;
      if (text[i] !== ',') continue;
      key = text.slice(start, i++).trim();
    }
    const fields = Object.create(null);
    while (i < text.length) {
      i = spaces(text, i);
      if (text[i] === ',') { i++; continue; }
      if (text[i] === '%') { while (i < text.length && !isNewline(text[i])) i++; continue; }
      if (text[i] === close) { i++; break; }
      const start = i;
      while (i < text.length && /[A-Za-z0-9_:.+-]/.test(text[i])) i++;
      const field = text.slice(start, i).toLowerCase();
      i = spaces(text, i);
      if (!field || text[i] !== '=') break;
      i++;
      let value = '';
      while (i < text.length) {
        i = spaces(text, i);
        if (text[i] === '{' || text[i] === '"') {
          const part = text[i] === '{' ? group(text, i) : quotedBib(text, i);
          if (!part) break;
          value += part.value; i = part.end;
        } else {
          const first = i;
          while (i < text.length && !isSpace(text[i]) && ![',', '#', close].includes(text[i])) i++;
          const token = text.slice(first, i);
          value += strings.get(token.toLowerCase()) ?? token;
        }
        i = spaces(text, i);
        if (text[i] !== '#') break;
        i++;
      }
      if (type === 'string') strings.set(field, value);
      else fields[field] = value;
    }
    entries.lastIndex = Math.max(entries.lastIndex, i);
    if (key) result.set(key, { title: plain(fields.title || ''), author: plain(fields.author || fields.editor || ''), year: plain(fields.year || fields.date?.match(/\d{4}/)?.[0] || '') });
  }
  return result;
}

function child(parent, tag, className = '') {
  const node = parent.ownerDocument.createElement(tag);
  if (className) node.className = className;
  parent.append(node);
  return node;
}

function sourceNode(parent, value, block = false) {
  const node = child(parent, block ? 'pre' : 'code', 'tex-source');
  node.textContent = value;
  return node;
}

function lookup(collection, key) {
  return collection instanceof Map ? collection.get(key) : collection && Object.hasOwn(collection, key) ? collection[key] : undefined;
}

function renderReference(parent, key, type, context) {
  const target = type === 'cite' ? lookup(context.bibliography, key) : lookup(context.labels, key) ?? lookup(context.references, key);
  const number = type === 'cite' ? lookup(context.citationNumbers, key) ?? target?.number : target?.number;
  const display = target?.display ?? number ?? (typeof target === 'string' ? target : key);
  const button = child(parent, 'button', 'tex-reference');
  button.type = 'button';
  button.dataset.reference = key;
  button.dataset.referenceType = type;
  button.textContent = String(display);
  button.setAttribute('aria-label', (type === 'cite' ? '查看文献 ' : '查看引用 ') + key);
}

function renderMath(parent, latex, original, display, context) {
  const node = child(parent, display ? 'div' : 'span', display ? 'tex-equation' : 'tex-inline-math');
  const katex = context.katex ?? parent.ownerDocument.defaultView?.katex;
  if (katex?.render) {
    try {
      katex.render(latex, node, { displayMode: display, throwOnError: true, trust: false, strict: 'ignore', output: 'htmlAndMathml' });
      return node;
    } catch { /* The unmodified expression remains legible with unsupported macros. */ }
  }
  node.replaceChildren();
  child(node, 'code', 'tex-math-source').textContent = original;
  return node;
}

const citations = new Set(['cite', 'citep', 'citet', 'citealt', 'citealp', 'citeauthor', 'citeyear', 'citeyearpar', 'autocite', 'parencite', 'textcite', 'footcite', 'supercite', 'Citep', 'Citet', 'parencites', 'cites']);
const references = new Set(['ref', 'eqref', 'pageref', 'autoref', 'cref', 'Cref', 'vref', 'Vref', 'nameref']);
const typographicText = text => text.replace(/---/g, '—').replace(/--/g, '–').replace(/\x60\x60/g, '“').replace(/''/g, '”');

function renderKeys(parent, cmd, args, context) {
  const cite = citations.has(cmd.name);
  const bracketed = cite && ['cite', 'autocite', 'supercite'].includes(cmd.name);
  const parenthesized = ['eqref', 'citep', 'Citep', 'citeyearpar', 'parencite', 'parencites'].includes(cmd.name);
  if (bracketed) parent.append('[');
  if (parenthesized) parent.append('(');
  if (args.options.length > 1) parent.append(plain(args.options[0].value) + ' ');
  const keys = args.arg.value.split(',').map(k => k.trim()).filter(Boolean);
  keys.forEach((key, i) => {
    if (i) parent.append(', ');
    renderReference(parent, key, cite ? 'cite' : 'ref', context);
  });
  if (args.options.length) parent.append(', ' + plain(args.options.at(-1).value));
  if (parenthesized) parent.append(')');
  if (bracketed) parent.append(']');
}

function externalLink(parent, url, label, context, depth) {
  let parsed;
  try { parsed = new URL(url); } catch { return false; }
  if (!['https:', 'http:', 'mailto:'].includes(parsed.protocol)) return false;
  const link = child(parent, 'a');
  link.href = parsed.href; link.rel = 'noreferrer noopener'; link.target = '_blank';
  if (label === undefined) link.textContent = url;
  else inline(link, label, context, depth + 1);
  return true;
}

function unknownCommand(parent, text, start, end) {
  let cursor = end;
  if (text[cursor] === '*') cursor++;
  while (true) {
    const i = spaces(text, cursor);
    const arg = text[i] === '{' || text[i] === '[' ? group(text, i, text[i]) : null;
    if (!arg) break;
    cursor = arg.end;
  }
  sourceNode(parent, text.slice(start, cursor));
  return cursor;
}

function inline(parent, text, context, depth = 0, offset = null) {
  if (depth > 64) { sourceNode(parent, text); return; }
  const syntax = mask(text);
  for (let i = 0; i < text.length;) {
    const char = text[i];
    if (char === '%') {
      while (i < text.length && !isNewline(text[i])) i++;
      if (i < text.length) i = nextBreak(text, i);
      continue;
    }
    if (char === '~') { parent.append('\u00a0'); i++; continue; }
    if (char === '$' || text.startsWith('\\(', i) || text.startsWith('\\[', i)) {
      const open = char === '$' ? (text[i + 1] === '$' ? '$$' : '$') : text.slice(i, i + 2);
      const close = open === '\\(' ? '\\)' : open === '\\[' ? '\\]' : open;
      const end = closeMath(syntax, i + open.length, close, text.length);
      if (end !== -1) {
        renderMath(parent, text.slice(i + open.length, end - close.length), text.slice(i, end), open === '$$' || open === '\\[', context);
        i = end; continue;
      }
    }
    if (char === '{') {
      const arg = group(syntax, i);
      if (arg) { inline(parent, text.slice(i + 1, arg.end - 1), context, depth + 1, offset===null?null:offset+i+1); i = arg.end; continue; }
    }
    if (char !== '\\') {
      let end = i + 1;
      while (end < text.length && !'\\$%~{'.includes(text[end])) end++;
      const raw=text.slice(i,end), node=parent.ownerDocument.createTextNode(typographicText(raw));
      if(offset!==null)sourceTextNodes.set(node,{start:offset+i,raw});
      parent.append(node);i=end;continue;
    }
    const cmd = command(text, i);
    const args = argumentsAfter(syntax, cmd), arg = args.arg;
    const argument = arg && text.slice(arg.start + 1, arg.end - 1);
    if (cmd.name === 'verb') {
      const end = verbEnd(text, cmd);
      if (end > cmd.end) {
        const delim = cmd.end + (text[cmd.end] === '*' ? 1 : 0);
        child(parent, 'code').textContent = text.slice(delim + 1, end - 1);
        i = end; continue;
      }
    }
    if (arg && (citations.has(cmd.name) || references.has(cmd.name))) {
      renderKeys(parent, cmd, args, context); i = arg.end; continue;
    }
    if (arg && Object.hasOwn(styles, cmd.name)) {
      const node = child(parent, styles[cmd.name], cmd.name === 'textsc' ? 'tex-sc' : '');
      inline(node, argument, context, depth + 1, offset===null?null:offset+arg.start+1); i = arg.end; continue;
    }
    if (['newcommand', 'renewcommand', 'providecommand', 'DeclareRobustCommand'].includes(cmd.name)) {
      const def = consumeMacroDef(text, syntax, cmd);
      if (def) { i = def.end; continue; }
    }
    if ((cmd.name === 'textcolor' || cmd.name === 'colorbox') && arg) {
      const body = group(syntax, arg.end);
      if (body) { inline(parent, text.slice(body.start + 1, body.end - 1), context, depth + 1, offset===null?null:offset+body.start+1); i = body.end; continue; }
    }
    if (cmd.name === 'color' && arg) { i = arg.end; continue; }
    if (arg && cmd.name === 'footnote') {
      const note = parent.ownerDocument.createElement('span');
      const toggle = child(parent, 'button', 'tex-footnote');
      toggle.type = 'button'; toggle.textContent = '注'; toggle.setAttribute('aria-label', '展开脚注');
      toggle.setAttribute('aria-expanded', 'false');
      note.hidden = true; note.className = 'tex-footnote-text';
      inline(note, argument, context, depth + 1); parent.append(note);
      toggle.addEventListener('click', () => {
        note.hidden = !note.hidden;
        toggle.setAttribute('aria-expanded', String(!note.hidden));
        toggle.setAttribute('aria-label', note.hidden ? '展开脚注' : '收起脚注');
      });
      i = arg.end; continue;
    }
    if (arg && cmd.name === 'label') { i = arg.end; continue; }
    if (arg && cmd.name === 'url' && externalLink(parent, argument, undefined, context, depth)) { i = arg.end; continue; }
    if (arg && cmd.name === 'href') {
      const caption = group(syntax, arg.end);
      if (caption && externalLink(parent, argument, text.slice(caption.start + 1, caption.end - 1), context, depth)) { i = caption.end; continue; }
    }
    if (['\\', 'newline', 'linebreak'].includes(cmd.name)) {
      child(parent, 'br'); i = args.options.at(-1)?.end ?? cmd.end; continue;
    }
    if (ignoredSwitches.has(cmd.name)) { i = cmd.end; continue; }
    const mark = accent(text, cmd);
    if (mark) { parent.append(mark.text); i = mark.end; continue; }
    if (Object.hasOwn(literalCommands, cmd.name)) { parent.append(literalCommands[cmd.name]); i = cmd.end; continue; }
    const macro = context.macros?.get?.(cmd.name);
    if (macro && depth < 12) {
      const exp = expandMacro(macro, text, syntax, cmd);
      if (exp) { inline(parent, exp.expanded, context, depth + 1, null); i = exp.end; continue; }
    }
    i = unknownCommand(parent, text, i, cmd.end);
  }
}

function environmentBody(raw, allowed) {
  const syntax = mask(raw);
  for (let i = 0; i < syntax.length;) {
    const begin = findCommand(syntax, 'begin', i);
    if (!begin) return null;
    i = begin.arg.end;
    if (allowed && !allowed.has(begin.arg.value)) continue;
    const closing = findEnvironmentEnd(syntax, begin.arg);
    return closing && { name: begin.arg.value, start: i, end: closing.bodyEnd, syntax };
  }
  return null;
}

function displayEquation(parent, raw, context) {
  let expr;
  if (raw.startsWith('$$') || raw.startsWith('\\[')) {
    const close = raw.startsWith('$$') ? '$$' : '\\]';
    const end = closeMath(mask(raw), 2, close, raw.length);
    if (end !== -1) expr = raw.slice(2, end - close.length);
  } else {
    const env = environmentBody(raw);
    if (env) {
      const name = withoutStar(env.name);
      expr = raw.slice(env.start, env.end);
      const wrapper = { align: 'aligned', alignat: 'alignedat', gather: 'gathered', flalign: 'aligned', multline: 'gathered' }[name];
      if (wrapper) expr = '\\begin{' + wrapper + '}' + expr + '\\end{' + wrapper + '}';
      else if (!['equation', 'displaymath'].includes(name)) expr = raw;
    }
  }
  renderMath(parent, (expr ?? raw).replace(/\\label\s*\{[^{}]*\}/g, ''), raw, true, context);
}

function tableBody(raw) {
  const env = environmentBody(raw, grids);
  if (!env) return null;
  let pos = group(env.syntax, env.start, '[')?.end ?? env.start;
  const first = group(env.syntax, pos);
  if (!first) return null;
  pos = first.end;
  if (env.name === 'tabularx' || env.name === 'tabular*') {
    pos = group(env.syntax, pos, '[')?.end ?? pos;
    const columns = group(env.syntax, pos);
    if (!columns) return null;
    pos = columns.end;
  }
  return raw.slice(pos, env.end);
}

function ruleEnd(syntax, cmd) {
  const simple = ['hline', 'toprule', 'midrule', 'bottomrule', 'addlinespace', 'morecmidrules'];
  if (simple.includes(cmd.name)) return group(syntax, cmd.end, '[')?.end ?? cmd.end;
  if (['label', 'caption', 'cline', 'rowcolor'].includes(cmd.name)) return argumentsAfter(syntax, cmd).arg?.end ?? cmd.end;
  if (cmd.name === 'cmidrule') {
    let pos = group(syntax, cmd.end, '[')?.end ?? cmd.end;
    const trim = /^\s*\([lr{}.\d\s\\a-z]*\)/i.exec(syntax.slice(pos));
    if (trim) pos += trim[0].length;
    return group(syntax, pos)?.end ?? pos;
  }
  return null;
}

function tableRows(body) {
  const syntax = mask(body), rows = [];
  let row = [], chunks = [], start = 0, depth = 0;
  function endCell(i) {
    chunks.push(body.slice(start, i));
    const value = chunks.join('').trim();
    row.push(mask(value).trim() ? value : ''); chunks = [];
  }
  function endRow() { if (row.some(Boolean)) rows.push(row); row = []; }
  for (let i = 0; i < syntax.length;) {
    const char = syntax[i];
    if (char === '{') depth++;
    if (char === '}') depth = Math.max(0, depth - 1);
    if (char === '&' && !depth) { endCell(i); start = ++i; continue; }
    if (char === '$') {
      const delim = syntax[i + 1] === '$' ? '$$' : '$';
      const end = closeMath(syntax, i + delim.length, delim, syntax.length);
      if (end > 0) { i = end; continue; }
    }
    if (char !== '\\') { i++; continue; }
    const cmd = command(syntax, i);
    if (!depth && cmd.name === 'begin') {
      const arg = group(syntax, cmd.end);
      const closing = arg && findEnvironmentEnd(syntax, arg);
      if (closing) { i = closing.end; continue; }
    }
    if (!depth && (cmd.name === '\\' || cmd.name === 'tabularnewline')) {
      endCell(i); endRow();
      const end = cmd.end + (syntax[cmd.end] === '*' ? 1 : 0);
      i = group(syntax, end, '[')?.end ?? end; start = i; continue;
    }
    const ignore = !depth && ruleEnd(syntax, cmd);
    if (typeof ignore === 'number') {
      chunks.push(body.slice(start, i)); start = i = ignore; continue;
    }
    i = cmd.end;
  }
  endCell(body.length); endRow();
  return rows;
}

function caption(parent, entry, context) {
  const arg = findCommand(mask(entry.raw), 'caption')?.arg;
  if (arg) {
    const c=child(parent,'figcaption'),raw=entry.raw.slice(arg.start+1,arg.end-1);
    paragraphSources.set(c,raw);inline(c,raw,context,0,0);
  }
}

function sourceDetails(parent, raw, name) {
  const details = child(parent, 'details', 'tex-source-details');
  child(details, 'summary').textContent = name;
  sourceNode(details, raw, true);
}

function renderTable(parent, entry, context) {
  const figure = child(parent, 'figure');
  caption(figure, entry, context);
  const body = tableBody(entry.raw), rows = body && tableRows(body);
  if (!rows?.length) { sourceNode(figure, entry.raw, true); return; }
  const wrap = child(figure, 'div', 'tex-table-scroll'), table = child(wrap, 'table');
  rows.forEach((row, rowIndex) => {
    const tr = child(table, 'tr');
    for (const raw of row) {
      const cell = child(tr, rowIndex === 0 && rows.length > 1 ? 'th' : 'td');
      if (cell.tagName === 'TH') cell.scope = 'col';
      let value = raw;
      if (raw.startsWith('\\multicolumn')) {
        const span = group(raw, '\\multicolumn'.length);
        const align = span && group(raw, span.end);
        const arg = align && group(raw, align.end);
        if (arg?.end === raw.length && /^\d+$/.test(span.value) && Number(span.value) > 0) {
          cell.colSpan = Number(span.value); value = arg.value;
        }
      } else if (raw.startsWith('\\multirow')) {
        const span = group(raw, '\\multirow'.length);
        const width = span && group(raw, span.end);
        const arg = width && group(raw, width.end);
        if (arg && /^\d+$/.test(span.value.trim()) && Number(span.value.trim()) > 0) {
          cell.rowSpan = Number(span.value.trim()); value = arg.value;
        }
      }
      inline(cell, value, context);
    }
  });
  sourceDetails(figure, entry.raw, '查看表格源码');
}

function renderFigure(parent, entry, context) {
  const figure = child(parent, 'figure', 'tex-figure');
  const syntax = mask(entry.raw);
  for (let i = 0; i < syntax.length;) {
    const include = findCommand(syntax, 'includegraphics', i);
    if (!include) break;
    const path = entry.raw.slice(include.arg.start + 1, include.arg.end - 1);
    let imageUrl;
    if (typeof context.figureUrl === 'function') {
      const resolved = context.figureUrl(path, entry.file);
      if (resolved) {
        try {
          const url = new URL(resolved, parent.ownerDocument.baseURI);
          if (url.origin === parent.ownerDocument.location.origin && ['https:', 'http:'].includes(url.protocol)) imageUrl = url.href;
        } catch { /* A figure can always be identified by its manuscript path. */ }
      }
    }
    if (imageUrl) {
      const image = child(figure, 'img');
      image.loading = 'lazy'; image.alt = entry.title || path; image.src = imageUrl;
      image.addEventListener('error', () => { image.replaceWith(parent.ownerDocument.createTextNode(path)); }, { once: true });
    } else child(figure, 'code').textContent = path;
    i = include.arg.end;
  }
  caption(figure, entry, context);
  sourceDetails(figure, entry.raw, '查看插图源码');
}

const proseEnvs = new Set(['abstract', 'quote', 'quotation', 'center', 'proof', 'theorem', 'lemma', 'proposition', 'corollary', 'remark', 'definition', 'example']);

function listItems(raw) {
  const syntax = mask(raw), items = [];
  let depth = 0;
  for (let i = 0; i < syntax.length;) {
    if (syntax[i] === '{') depth++;
    if (syntax[i] === '}') depth = Math.max(0, depth - 1);
    if (syntax[i] !== '\\') { i++; continue; }
    const cmd = command(syntax, i);
    i = cmd.end;
    if (depth) continue;
    if (cmd.name === 'begin') {
      const arg = group(syntax, i), closing = arg && findEnvironmentEnd(syntax, arg);
      if (closing) i = closing.end;
    } else if (cmd.name === 'item') {
      const label = group(syntax, i, '[');
      items.push({ start: cmd.start, content: label?.end ?? i, label: label ? raw.slice(label.start + 1, label.end - 1) : '' });
      if (label) i = label.end;
    }
  }
  return items;
}

function renderContents(parent, text, file, context, depth) {
  for (const nested of parseFile(text, file)) renderEntry(nested, context, parent, depth + 1);
}

function renderOtherBlock(parent, entry, context, depth) {
  const env = environmentBody(entry.raw);
  if (!env || depth > 32) { sourceNode(parent, entry.raw, true); return; }
  const body = entry.raw.slice(env.start, env.end);
  if (['itemize', 'enumerate', 'description'].includes(env.name)) {
    const items = listItems(body);
    if (!items.length) { sourceNode(parent, entry.raw, true); return; }
    renderContents(parent, body.slice(0, items[0].start), entry.file, context, depth);
    const list = child(parent, env.name === 'enumerate' ? 'ol' : env.name === 'description' ? 'dl' : 'ul');
    items.forEach((item, i) => {
      if (env.name === 'description') inline(child(list, 'dt'), item.label, context);
      const container = child(list, env.name === 'description' ? 'dd' : 'li');
      if (item.label && env.name !== 'description') inline(child(container, 'strong'), item.label, context);
      renderContents(container, body.slice(item.content, items[i + 1]?.start ?? body.length), entry.file, context, depth);
    });
    return;
  }
  if (!proseEnvs.has(withoutStar(env.name))) { sourceNode(parent, entry.raw, true); return; }
  const wrap = child(parent, ['quote', 'quotation'].includes(env.name) ? 'blockquote' : 'section');
  if (!['quote', 'quotation', 'center'].includes(env.name)) child(wrap, 'strong').textContent = env.name[0].toUpperCase() + env.name.slice(1);
  renderContents(wrap, body, entry.file, context, depth);
}

export const paragraphSources = new WeakMap();
export const sourceTextNodes = new WeakMap();

function renderFrontMatter(entry, context, parent) {
  if(!/\\(?:title|author)\s*(?:\[|\{)/.test(entry.raw))return false;
  const syntax=mask(entry.raw),fields=[];
  for(const u of proseUnits(entry.raw)){
    const raw=entry.raw.slice(u.start,u.end);
    if(!raw.trim() || raw.startsWith('%'))continue;
    if(u.kind!=='atom' || !raw.startsWith('\\'))return false;
    const c=command(syntax,u.start);
    if(['newcommand','renewcommand','providecommand','maketitle'].includes(c.name))continue;
    if(!['title','author','date'].includes(c.name))return false;
    const arg=argumentsAfter(syntax,c).arg;if(!arg)return false;
    fields.push([c.name,entry.raw.slice(arg.start+1,arg.end-1)]);
  }
  if(!fields.some(([name])=>name==='title' || name==='author'))return false;
  for(const [field,value] of fields){
    if(!value.trim())continue;
    if(field==='title'){
      const header=child(parent,'div','paper-title');header.setAttribute('role','heading');header.setAttribute('aria-level','1');
      const p=child(header,'p');paragraphSources.set(p,value);inline(p,value,context,0,0);
    }else if(field==='date')inline(child(parent,'small'),value,context);
    else {
      const details=child(parent,'details','paper-byline');child(details,'summary').textContent='作者与单位';
      const body=child(details,'div'), masked=mask(value);
      if(!/\\IEEEauthorblock[NA]\s*\{/.test(value)){inline(body,value,context);continue;}
      for(const u of proseUnits(value)){
        const part=value.slice(u.start,u.end);if(!part.trim())continue;
        const cmd=part.startsWith('\\')?command(masked,u.start):null;
        if(cmd?.name==='and')continue;
        if(cmd && ['IEEEauthorblockN','IEEEauthorblockA'].includes(cmd.name)){
          const arg=argumentsAfter(masked,cmd).arg;
          if(arg){const p=child(body,cmd.name==='IEEEauthorblockN'?'strong':'div');inline(p,value.slice(arg.start+1,arg.end-1),context);continue;}
        }
        inline(body,part,context);
      }
    }
  }
  return true;
}

function renderEntry(entry, context, parent, depth) {
  if (entry.kind === 'heading') {
    const tag = 'h' + Math.max(2, Math.min(5, (entry.level ?? 1) + 1));
    const heading = child(parent, tag);
    const arg = argumentsAfter(mask(entry.raw), command(entry.raw, 0)).arg;
    if (arg) inline(heading, entry.raw.slice(arg.start + 1, arg.end - 1), context);
    else heading.textContent = entry.title ?? entry.raw;
  } else if (entry.kind === 'paragraph') {
    if(renderFrontMatter(entry,context,parent))return;
    const p=child(parent,'p');paragraphSources.set(p,entry.raw);inline(p,entry.raw,context,0,0);
  }
  else if (entry.kind === 'equation') displayEquation(parent, entry.raw, context);
  else if (entry.kind === 'table') renderTable(parent, entry, context);
  else if (entry.kind === 'figure') renderFigure(parent, entry, context);
  else if (entry.kind === 'block') renderOtherBlock(parent, entry, context, depth);
  else sourceNode(parent, entry.raw, true);
}

/** Renders with text nodes. Bibliography, labels, citationNumbers, figureUrl and katex are optional. */
export function renderBlock(entry, context, host) {
  host.replaceChildren();
  renderEntry(entry, context ?? {}, host, 0);
  return host;
}

export function* proseUnits(text){
    const syntax=mask(text);
    for(let i=0;i<text.length;){
      const start=i,char=text[i];
      if(!'\\$%~{}&#_^'.includes(char)){
        while(i<text.length && !'\\$%~{}&#_^'.includes(text[i]))i++;
        yield {kind:'text',start,end:i};continue;
      }
      let end=i+1,format=null,arg=null;
      if(char==='%'){
        while(end<text.length && !isNewline(text[end]))end++;
        if(end<text.length)end=nextBreak(text,end);
      }else if(char==='$' || text.startsWith('\\(',i) || text.startsWith('\\[',i)){
        const open=char==='$'?(text[i+1]==='$'?'$$':'$'):text.slice(i,i+2);
        const close=open==='\\('? '\\)' : open==='\\['? '\\]' : open;
        const finish=closeMath(syntax,i+open.length,close,text.length);end=finish<0?text.length:finish;
      }else if(char==='{'){
        arg=group(syntax,i);if(arg){format='span';end=arg.end;}
      }else if(char==='\\'){
        const cmd=command(text,i), args=argumentsAfter(syntax,cmd);
        const accentEnd=accent(text,cmd);
        if(cmd.name==='verb')end=verbEnd(text,cmd);
        else if(accentEnd)end=accentEnd.end;
        else if(args.arg && Object.hasOwn(styles,cmd.name)){arg=args.arg;format=styles[cmd.name];end=arg.end;}
        else {
          end=args.arg?.end ?? args.end;
          let next;
          while((next=group(syntax,end)) || (next=group(syntax,end,'[')))end=next.end;
        }
      }
      yield {kind:format?'format':'atom',start,end,format,arg};
      i=end;
    }
}

export const escapeProse=text=>text.replace(/[\\%$&#_{}~^]/g,c=>({'\\':'\\textbackslash{}','~':'\\textasciitilde{}','^':'\\textasciicircum{}'}[c] || '\\'+c));

// Keep the original TeX of every rendered object. Only editable prose becomes new text.
export function proseEditor(host, raw, context) {
  const atoms=new WeakMap(), wrappers=new WeakMap(), originals=new WeakMap();
  const doc=host.ownerDocument;
  function atom(parent,value){
    const node=child(parent,'span','prose-token');
    node.contentEditable='false';atoms.set(node,value);
    inline(node,value,context);
    if(!node.textContent.trim() && !node.querySelector('br') && value!=='~')node.textContent=value.startsWith('%')?'注释':'标记';
    node.title=value;
    for(const el of node.querySelectorAll('button,a')){el.tabIndex=-1;el.setAttribute('inert','');}
  }
  function add(parent,text,depth=0){
    if(depth>48){atom(parent,text);return;}
    for(const u of proseUnits(text)){
      const value=text.slice(u.start,u.end);
      if(u.kind==='text'){
        const n=doc.createTextNode(value);originals.set(n,value);parent.append(n);
      }else if(u.kind==='format'){
        const n=child(parent,u.format);wrappers.set(n,text.slice(u.start,u.arg.start+1));
        add(n,text.slice(u.arg.start+1,u.arg.end-1),depth+1);
      }else atom(parent,value);
    }
  }

  function contents(node){
    if(atoms.has(node))return atoms.get(node);
    if(node.nodeType===3)return originals.get(node)===node.data?node.data:escapeProse(node.data.replace(/\u00a0/g,' '));
    if(node.nodeName==='BR')return '\n';
    let text='';
    for(const item of node.childNodes){
      if(['P','DIV'].includes(item.nodeName) && text && !text.endsWith('\n'))text+='\n';
      text+=contents(item);
    }
    return wrappers.has(node)?wrappers.get(node)+text+'}':text;
  }
  host.replaceChildren();add(host,raw);
  const read=()=>contents(host);
  function position(target,index){
    function visit(node,start){
      if(node===target && node.nodeType===3){
        const prefix=node.data.slice(0,index);
        return start+(originals.get(node)===node.data?prefix:escapeProse(prefix.replace(/\u00a0/g,' '))).length;
      }
      if(atoms.has(node))return node===target || node.contains(target)?start:null;
      let at=start+(wrappers.get(node)?.length||0),previous='';
      for(let i=0;i<node.childNodes.length;i++){
        if(node===target && i===index)return at;
        const c=node.childNodes[i];
        if(['P','DIV'].includes(c.nodeName) && previous && !previous.endsWith('\n'))at++;
        if(c===target || c.contains(target))return visit(c,at);
        const value=contents(c);at+=value.length;previous+=value;
      }
      return node===target?at:null;
    }
    return visit(host,0);
  }
  read.offsets=range=>{
    const a=position(range.startContainer,range.startOffset),b=position(range.endContainer,range.endOffset);
    return a===null || b===null?null:[a,b];
  };
  return read;
}
