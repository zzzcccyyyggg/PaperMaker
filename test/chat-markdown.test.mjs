import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatFileDisplay,
  isPreviewableMediaPath,
  parseBlocks,
  parseInline,
  parseLinkTarget,
  renderMarkdown,
  shortenFilePath,
} from '../public/chat-markdown.mjs';
import { wordDiff } from '../public/review.mjs';

function fakeDocument() {
  class Node {
    constructor(type) { this.nodeType = type; this.children = []; this.dataset = {}; this.style = {}; this.attrs = {}; }
    append(...items) {
      for (const item of items) {
        this.children.push(typeof item === 'string' ? { nodeType: 3, textContent: item } : item);
      }
    }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    get text() {
      if (this.nodeType === 3) return this.textContent;
      if (this.children.length) return this.children.map(c => (c.nodeType === 3 ? c.textContent : c.text)).join('');
      return this.textContent || '';
    }
    findAll(pred, out = []) {
      if (pred(this)) out.push(this);
      for (const c of this.children) if (c.nodeType === 1) c.findAll(pred, out);
      return out;
    }
  }
  return {
    createElement(tag) {
      const n = new Node(1);
      n.tagName = tag.toUpperCase();
      return n;
    },
    createTextNode(text) {
      return { nodeType: 3, textContent: String(text) };
    },
  };
}

test('parses headings, rules, nested lists, indented code blocks, blockquotes, tables and display math', () => {
  const md = [
    '### 一、各章节具体改动',
    '',
    '1. **§3 审查**（[lifecycle-bug-auditing.tex](file:///home/u/proj/paper/sections/lifecycle-bug-auditing.tex)）',
    '   - 明确分工',
    '     ```asm',
    '     mov (%r12), %eax',
    '     cmp %eax, 0x18(%r15)',
    '     ```',
    '2. **§4 验证**',
    '',
    '---',
    '',
    '| 子系统 | 论文 | 备注 |',
    '| :--- | :---: | ---: |',
    '| Bluetooth | `a|b` | [why.json](file:///home/u/proj/runs/why.json#L12-L20) |',
    '',
    '> 注意：',
    '> - 保持摘要不变',
    '',
    '$$',
    'x = y + 1',
    '$$',
  ].join('\n');

  const blocks = parseBlocks(md);
  assert.deepEqual(blocks.map(b => b.type), ['heading', 'list', 'hr', 'table', 'blockquote', 'math']);
  assert.equal(blocks[0].level, 3);
  assert.equal(blocks[1].ordered, true);
  assert.equal(blocks[1].items.length, 2);
  const sublist = blocks[1].items[0].blocks.find(b => b.type === 'list');
  assert.ok(sublist);
  const codeBlock = sublist.items[0].blocks.find(b => b.type === 'code');
  assert.equal(codeBlock.lang, 'asm');
  assert.equal(codeBlock.text, 'mov (%r12), %eax\ncmp %eax, 0x18(%r15)');
  assert.deepEqual(blocks[3].align, ['left', 'center', 'right']);
  assert.deepEqual(blocks[3].rows[0], ['Bluetooth', '`a|b`', '[why.json](file:///home/u/proj/runs/why.json#L12-L20)']);
  assert.equal(blocks[4].blocks[1].type, 'list');
  assert.equal(blocks[5].text, 'x = y + 1');
});

test('parses file://, relative, web and conversation links safely and formats clean labels', () => {
  const f1 = parseLinkTarget('file:///home/zzzccc/BASS/COLSO-Artifact/pmbdetector/workflow/info_task.py#L83-L96');
  assert.deepEqual(f1, {
    kind: 'file',
    path: '/home/zzzccc/BASS/COLSO-Artifact/pmbdetector/workflow/info_task.py',
    line: 83,
    endLine: 96,
    basename: 'info_task.py',
    loc: 'L83–96',
  });
  assert.deepEqual(formatFileDisplay('info_task.py', f1), { text: 'info_task.py', loc: 'L83–96', isCode: true });
  assert.deepEqual(formatFileDisplay('`info_task.py`', f1), { text: 'info_task.py', loc: 'L83–96', isCode: true });
  assert.deepEqual(formatFileDisplay('**info_task.py**', f1), { text: 'info_task.py', loc: 'L83–96', isCode: true });
  assert.deepEqual(formatFileDisplay('/home/zzzccc/BASS/COLSO-Artifact/pmbdetector/workflow/info_task.py', f1), {
    text: 'info_task.py',
    loc: 'L83–96',
    isCode: true,
  });

  const f2 = parseLinkTarget('file:///home/zzzccc/paper/sections/lifecycle-bug-auditing.tex#L58');
  assert.deepEqual(formatFileDisplay('第 58 行', f2), { text: '第 58 行', loc: '', isCode: false });

  const f3 = parseLinkTarget('file:///home/zzzccc/paper/pdf/paper-v39.pdf#L39');
  assert.deepEqual(formatFileDisplay('paper-v39.pdf', f3), { text: 'paper-v39.pdf', loc: 'L39', isCode: true });

  const spaced = parseInline('见 [Thread Interleaving Exploration.tex](file:///home/u/paper/sections/Thread Interleaving Exploration.tex#L7)');
  assert.equal(spaced[1].type, 'file');
  assert.equal(spaced[1].info.path, '/home/u/paper/sections/Thread Interleaving Exploration.tex');
  assert.equal(spaced[1].info.line, 7);

  assert.equal(parseLinkTarget('javascript:alert(1)'), null);
  assert.equal(parseLinkTarget('https://user:pass@example.com/a'), null);
  assert.equal(parseLinkTarget('https://example.com/docs')?.kind, 'web');
  assert.equal(parseLinkTarget('conversation://5abee616-1111-2222-3333-444444444444')?.kind, 'conversation');
  assert.equal(shortenFilePath('/home/zzzccc/BASS/COLSO-Artifact/paper/sections/intro.tex', '/home/zzzccc/BASS/COLSO-Artifact'), 'paper/sections/intro.tex');
  assert.equal(shortenFilePath('/home/zzzccc/other/file.py', '/home/zzzccc/BASS/COLSO-Artifact'), '~/other/file.py');
});

test('inline parser supports nested formatting while leaving C/kernel identifiers and currency intact', () => {
  const nested = parseInline('1. **消除 `memcmp`（如 [info_task.py](file:///a/info_task.py#L83-L96)）** 与 **foo *bar***');
  const strong1 = nested.find(n => n.type === 'strong');
  assert.ok(strong1.children.some(c => c.type === 'code' && c.value === 'memcmp'));
  assert.ok(strong1.children.some(c => c.type === 'file' && c.info.basename === 'info_task.py'));
  const strong2 = nested.filter(n => n.type === 'strong')[1];
  assert.ok(strong2.children.some(c => c.type === 'em' && c.children[0].value === 'bar'));

  const idents = parseInline('确认：__run_timers 和 __mutex_lock 在 hci_stop_discovery_sync 里读取 struct l2cap_chan *chan，费用 $5 到 $10，__init__。');
  assert.ok(idents.every(n => n.type === 'text'), 'identifiers and prices should stay plain text');

  const math = parseInline('保留 $A$/$B$/$C$ 示例，以及 *cognition mismatch*。');
  assert.deepEqual(math.filter(n => n.type === 'math').map(n => n.value), ['A', 'B', 'C']);
  assert.equal(math.find(n => n.type === 'em')?.children[0]?.value, 'cognition mismatch');
});

test('renders AGY Markdown cleanly without exposing raw file:/// paths and wires file clicks', () => {
  const doc = fakeDocument();
  const root = doc.createElement('div');
  const clicked = [];
  const sample = [
    '已修订并编译为 [paper-v39.pdf](file:///home/zzzccc/BASS/COLSO-Artifact/paper/pdf/paper-v39.pdf)。',
    '',
    '---',
    '',
    '### 一、各章节具体改动',
    '',
    '1. **§3 审查**（[evaluation.tex](file:///home/zzzccc/BASS/COLSO-Artifact/paper/sections/evaluation.tex#L283)）',
    '   - 按最新 [info_task.py](file:///home/zzzccc/BASS/COLSO-Artifact/pmbdetector/workflow/info_task.py#L83-L96) 收紧口径。',
    '   - 保留 $A$/$B$/$C$ 示例。',
  ].join('\n');

  renderMarkdown(root, sample, {
    doc,
    katex: null,
    workspaceCwd: '/home/zzzccc/BASS/COLSO-Artifact',
    onFileClick: (info, display) => clicked.push({ info, display }),
  });

  assert.ok(!root.text.includes('file:///'), 'rendered DOM text must not leak raw file:/// URIs');
  assert.equal(root.findAll(n => n.tagName === 'HR').length, 1);
  assert.equal(root.findAll(n => n.tagName === 'H4').length, 1);
  assert.equal(root.findAll(n => n.tagName === 'OL').length, 1);
  assert.equal(root.findAll(n => n.tagName === 'UL').length, 1);

  const refs = root.findAll(n => n.tagName === 'BUTTON' && n.className?.includes('md-file-ref'));
  assert.equal(refs.length, 3);
  assert.equal(refs[0].text, 'paper-v39.pdf');
  assert.equal(refs[1].text, 'evaluation.texL283');
  assert.equal(refs[2].text, 'info_task.pyL83–96');
  assert.equal(refs[2].title, 'pmbdetector/workflow/info_task.py (L83–96)');

  refs[2].onclick();
  assert.equal(clicked.length, 1);
  assert.equal(clicked[0].info.path, '/home/zzzccc/BASS/COLSO-Artifact/pmbdetector/workflow/info_task.py');
  assert.equal(clicked[0].info.line, 83);
  assert.equal(clicked[0].info.endLine, 96);

  const copied = [];
  const codeRoot = doc.createElement('div');
  renderMarkdown(codeRoot, '```bash\necho hello\n```', {
    doc,
    onCopy: (text) => copied.push(text),
  });
  const copyBtns = codeRoot.findAll(n => n.tagName === 'BUTTON' && n.className === 'md-copy-btn');
  assert.equal(copyBtns.length, 1);
  copyBtns[0].onclick();
  assert.deepEqual(copied, ['echo hello']);
});

test('wordDiff highlights LaTeX macro, English word and CJK character edits cleanly', () => {
  const ops = wordDiff('We evaluate \\sysname on 4 modules.', 'We systematically evaluate \\sysname on four Linux modules.');
  assert.equal(ops.filter(o => o.type !== 'ins').map(o => o.text).join(''), 'We evaluate \\sysname on 4 modules.');
  assert.equal(ops.filter(o => o.type !== 'del').map(o => o.text).join(''), 'We systematically evaluate \\sysname on four Linux modules.');
  assert.ok(ops.some(o => o.type === 'del' && o.text.includes('4')));
  assert.ok(ops.some(o => o.type === 'ins' && o.text.includes('four')));

  const cjk = wordDiff('正文控制在13页以内。', '正文严格控制在13页以内。');
  assert.deepEqual(cjk, [
    { type: 'same', text: '正文' },
    { type: 'ins', text: '严格' },
    { type: 'same', text: '控制在13页以内。' },
  ]);

  const same = wordDiff('unchanged', 'unchanged');
  assert.deepEqual(same, [{ type: 'same', text: 'unchanged' }]);
});

test('collects media references from file links, markdown images, inline code paths and bare relative paths', () => {
  assert.equal(isPreviewableMediaPath('paper/figures/rfcomm-intro-example.pdf'), true);
  assert.equal(isPreviewableMediaPath('/tmp/plot.PNG'), true);
  assert.equal(isPreviewableMediaPath('paper/sections/intro.tex'), false);

  const doc = fakeDocument();
  const root = doc.createElement('div');
  const media = [];
  const md = [
    '样图 PDF：[rfcomm-intro-example.pdf](file:///home/u/proj/paper/figures/rfcomm-intro-example.pdf)（原有 `bg-example.pdf` 暂未动）。',
    '也可以看 ![框架图](paper/figures/arch.png) 或 `paper/figures/plot.svg` 和 paper/figures/extra.webp。',
  ].join('\n\n');

  renderMarkdown(root, md, {
    doc,
    katex: null,
    workspaceCwd: '/home/u/proj',
    onMediaRef: (info, label) => media.push({ path: info.path, label }),
  });

  assert.deepEqual(
    media.map(m => m.path),
    [
      '/home/u/proj/paper/figures/rfcomm-intro-example.pdf',
      'paper/figures/arch.png',
      'paper/figures/plot.svg',
      'paper/figures/extra.webp',
    ],
  );
  assert.ok(!media.some(m => m.path.includes('bg-example.pdf')), 'bare filename without directory must not trigger media preview');

  const dirRoot = doc.createElement('div');
  const dirClicked = [];
  renderMarkdown(dirRoot, '新目录在 /home/zzzccc/BASS/COLSO-Artifact/paper-rewrite/ 和 `/home/zzzccc/BASS/COLSO-Artifact/paper/`。', {
    doc,
    katex: null,
    workspaceCwd: '/home/zzzccc/BASS/COLSO-Artifact',
    onFileClick: (info, display) => dirClicked.push({ path: info.path, text: display.text }),
  });
  const dirBtns = dirRoot.findAll(n => n.tagName === 'BUTTON' && n.className?.includes('md-file-ref'));
  assert.equal(dirBtns.length, 2);
  dirBtns.forEach(b => b.onclick());
  assert.deepEqual(dirClicked, [
    { path: '/home/zzzccc/BASS/COLSO-Artifact/paper-rewrite/', text: 'paper-rewrite/' },
    { path: '/home/zzzccc/BASS/COLSO-Artifact/paper/', text: 'paper/' },
  ]);
});

test('renders mermaid fenced code blocks with diagram toolbar and safe source fallback in non-DOM envs', () => {
  const doc = fakeDocument();
  const root = doc.createElement('div');
  let copied = '';
  const sample = [
    '```mermaid',
    'flowchart TD',
    '  A["Phase 2a"] --> B["Phase 2b"]',
    '```',
  ].join('\n');

  renderMarkdown(root, sample, {
    doc,
    katex: null,
    onCopy: text => { copied = text; },
  });

  const wraps = root.findAll(n => n.className === 'md-code md-mermaid');
  assert.equal(wraps.length, 1);
  const lang = wraps[0].findAll(n => n.className === 'md-code-lang')[0];
  assert.equal(lang.text, 'mermaid');
  const zoomBtn = wraps[0].findAll(n => n.className?.includes('md-mermaid-zoom-btn'))[0];
  const toggleBtn = wraps[0].findAll(n => n.className?.includes('md-mermaid-toggle-btn'))[0];
  const copyBtn = wraps[0].findAll(n => n.className === 'md-copy-btn')[0];
  assert.equal(zoomBtn.hidden, true);
  assert.equal(toggleBtn.hidden, true);
  copyBtn.onclick();
  assert.match(copied, /^flowchart TD/);
  const code = wraps[0].findAll(n => n.tagName === 'CODE')[0];
  assert.match(code.text, /Phase 2a.*Phase 2b/s);
});
