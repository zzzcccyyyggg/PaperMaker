import { parseFile, parseBibliography } from './latex.mjs';

function dirname(file) { return file.slice(0, Math.max(0, file.lastIndexOf('/'))); }
function normalized(dir, file) {
  const parts = [];
  for (const part of (dir + '/' + file).split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') { if (!parts.length) return null; parts.pop(); }
    else parts.push(part);
  }
  return parts.join('/');
}
export async function loadPaper(api, project) {
  const base = '/api/projects/' + encodeURIComponent(project.id);
  const listing = await api(base + '/files');
  const main = listing.document || listing.files.find(f => f.root)?.path;
  if (!main) throw new Error('找不到主 .tex 文件，请在工作台选择要编译的文档。');
  const paths = new Set(listing.files.map(f => f.path));
  const sources = new Map(), bibs = new Set(), entries = [], warnings = [], graphicDirs=new Set();
  function resolve(current, input, extension) {
    const file = input.trim().replace(/^["']|["']$/g, '');
    for (const dir of [dirname(main), dirname(current)]) {
      const candidate = normalized(dir, file);
      if (candidate && paths.has(candidate)) return candidate;
      if (candidate && paths.has(candidate + extension)) return candidate + extension;
    }
    return null;
  }
  async function read(file) {
    if (!sources.has(file)) sources.set(file, await api(base + '/manuscript/source?file=' + encodeURIComponent(file)));
    return sources.get(file);
  }
  async function visit(file, ancestors) {
    if (ancestors.has(file)) { warnings.push('循环引用 ' + file); return; }
    const {text} = await read(file);
    const visible = text.replace(/(?<!\\)%[^\n]*/g, '');
    for(const list of visible.matchAll(/\\graphicspath\s*\{((?:\s*\{[^}]*\})+)\s*\}/g)){
      for(const m of list[1].matchAll(/\{([^}]+)\}/g))graphicDirs.add(normalized(dirname(main),m[1]));
    }
    for (const m of visible.matchAll(/\\(?:bibliography|addbibresource)(?:\[[^\]]*\])?\s*\{([^}]+)}/g)) {
      for (const ref of m[1].split(',')) { const b = resolve(file, ref, '.bib'); if (b) bibs.add(b); }
    }
    const lineage = new Set(ancestors).add(file);
    for (const block of parseFile(text, file)) {
      if (block.kind === 'include') {
        const next = resolve(file, block.path, '.tex');
        if (next) await visit(next, lineage); else warnings.push('未找到 ' + block.path);
      } else if (!/^(?:\s*\\(?:maketitle|tableofcontents|bibliographystyle\s*\{[^}]*}|bibliography\s*\{[^}]*})\s*)+$/.test(block.raw)) entries.push(block);
    }
  }
  await visit(main,new Set());
  const bibliography = new Map();
  for (const bib of bibs) {
    for (const [key, info] of parseBibliography((await read(bib)).text)) bibliography.set(key,{...info,file:bib});
  }
  const sections=[], blocks=[], labels=new Map(), counters={figure:0,table:0,equation:0};
  let section;
  for (const entry of entries) {
    if (entry.kind === 'heading') {
      section={title:entry.title,heading:entry,first:blocks.length,blocks:[]};
      sections.push(section);
      if (entry.label) labels.set(entry.label,{entry,display:entry.title});
      continue;
    }
    if (!section) {
      section={title:'正文',first:blocks.length,blocks:[]};sections.push(section);
    }
    const i=blocks.length;
    entry.index=i;entry.section=section;section.blocks.push(entry);blocks.push(entry);
    if (Object.hasOwn(counters,entry.kind)) counters[entry.kind]++;
    if (entry.label) labels.set(entry.label,{entry,number:counters[entry.kind] || undefined});
  }
  if (!blocks.length) throw new Error('主文件没有可读的正文段落。可以在工作台打开完整源文件。');
  function figureUrl(file, origin) {
    for(const dir of [dirname(main),dirname(origin),...graphicDirs]) {
      const stem=normalized(dir || '',file);
      if(!stem)continue;
      for(const ext of ['', '.pdf','.png','.jpg','.jpeg','.webp','.gif']) {
        const name=stem+ext;
        if(paths.has(name) && /\.(?:pdf|png|jpe?g|webp|gif)$/i.test(name))return '/api/mobile/projects/'+encodeURIComponent(project.id)+'/figure?file='+encodeURIComponent(name);
      }
    }
    return null;
  }
  return {project,main,base,sources,blocks,sections:sections.filter(s=>s.first<blocks.length),labels,bibliography,warnings,figureUrl};
}

export function closestBlock(paper, old) {
  if (!old) return 0;
  const candidates=paper.blocks.filter(b=>b.file===old.file);
  const exact=candidates.filter(b=>b.raw===old.raw);
  return (exact.length?exact:candidates).sort((a,b)=>Math.abs(a.line-old.line)-Math.abs(b.line-old.line))[0]?.index ?? 0;
}

export function evidenceFor(paper, entry) {
  const evidence = [];
  for (const m of entry.raw.matchAll(/\\(cite\w*|(?:auto|eq|[cC])?ref)\*?(?:\[[^\]]*\])*\s*{([^{}]+)}/g)) {
    for (const part of m[2].split(',')) {
      const key=part.trim(), target=paper.labels.get(key)?.entry, bib=paper.bibliography.get(key);
      if (m[1].startsWith('cite') && bib) evidence.push(key+' ('+bib.file+'): '+[bib.author,bib.title,bib.year].filter(Boolean).join(', '));
      else if (target) evidence.push(key+' ('+target.file+' L'+target.line+'): '+target.raw);
    }
  }
  return [...new Set(evidence)].join('\n').slice(0,11000);
}
