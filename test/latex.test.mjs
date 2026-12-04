import assert from 'node:assert/strict';
import test from 'node:test';
import { parseBibliography, parseFile, parseMacros, plain } from '../public/latex.mjs';

test('document bounds, source offsets and line numbers survive CRLF, comments and Unicode', () => {
  const lines = [
    '% \\begin{document}', '\\documentclass{article}', '\\newcommand{\\example}{\\begin{document}}',
    '\\begin{document}', '\\section*[Short]{A \\emph{field test}}', '\\label{sec:test}',
    'A 🌿 sensor recorded 90\\% uptime. % \\section{Not a heading}', '% an intervening comment',
    'Its readings stayed stable.', '', '\\input{sections/method}', '\\end{document}', 'Ignored back matter.'
  ];
  const text = lines.join('\r\n');
  const blocks = parseFile(text, 'main.tex');
  assert.deepEqual(blocks.map(b => b.kind), ['heading', 'paragraph', 'include']);
  assert.equal(blocks[0].title, 'A field test');
  assert.equal(blocks[0].label, 'sec:test');
  assert.deepEqual([blocks[0].line, blocks[0].endLine, blocks[1].line, blocks[1].endLine], [5, 6, 7, 9]);
  assert.equal(blocks[2].path, 'sections/method');
  for (const b of blocks) assert.equal(b.raw, text.slice(b.start, b.end));
  assert.equal(text.slice(0, blocks[1].start) + 'Revised.' + text.slice(blocks[1].end),
    [...lines.slice(0, 6), 'Revised.', ...lines.slice(9)].join('\r\n'));
});

test('unresolved macros stay in prose; literal TeX cannot introduce headings or close the document', () => {
  const text = [
    '\\begin{document}', '\\begin{verbatim}', '\\end{document} %', '\\section{sample}', '\\end{verbatim}',
    '\\verb|%{}| and \\custom{unknown}.', '', '\\[ x = y \\]', '\\subimport{chapters/}{method.tex}', '\\end{document}'
  ].join('\n');
  const blocks = parseFile(text);
  assert.deepEqual(blocks.map(b => b.kind), ['block', 'paragraph', 'equation', 'include']);
  assert.equal(blocks[0].environment, 'verbatim');
  assert.equal(blocks[1].raw, '\\verb|%{}| and \\custom{unknown}.');
  assert.equal(blocks[3].path, 'chapters/method.tex');
  assert.equal(parseFile('\\input{\\variable}')[0].kind, 'paragraph');
});

test('tables, figures and equations retain captions, labels and nested environments', () => {
  const text = [
    '\\begin{table*}', '\\caption[Short]{Readings with {two} settings}\\label{tab:readings}',
    '\\begin{tabular}{lc}', 'Setting & Median \\\\', '\\hline', 'A & 20 \\\\', '\\end{tabular}', '\\end{table*}',
    '\\begin{figure}\\includegraphics{plots/reading}\\caption{Outdoor trial}\\label{fig:out}\\end{figure}',
    '\\begin{align*}x &= y \\label{eq:x}\\\\ z &= 2\\end{align*}', '\\paragraph{Interpretation} Useful.'
  ].join('\n');
  const blocks = parseFile(text);
  assert.deepEqual(blocks.map(b => b.kind), ['table', 'figure', 'equation', 'heading', 'paragraph']);
  assert.deepEqual(blocks.slice(0, 3).map(b => b.label), ['tab:readings', 'fig:out', 'eq:x']);
  assert.equal(blocks[0].title, 'Readings with two settings');
  assert.equal(blocks[4].raw, 'Useful.');
});

test('bibliography keeps protected title names, commas, accents and concatenation', () => {
  const input = [
    '@string{venue={Field}}', '% @book{hidden, title={Ignore}}',
    '@article{river,', ' title = venue # " notes, with {GPS}",',
    " author={Garc{\\'i}a, Ana and Doe, Sam},", ' year={2025}}',
    '@book(other, title="A {Nested} \\"o", date={2024-04-18})'
  ].join('\n');
  const bib = parseBibliography(input);
  assert.deepEqual([...bib.keys()], ['river', 'other']);
  assert.deepEqual(bib.get('river'), { title:'Field notes, with GPS', author:'García, Ana and Doe, Sam', year:'2025' });
  assert.deepEqual(bib.get('other'), { title:'A Nested ö', author:'', year:'2024' });
});

test('display labels survive source mapping and explicit comment environments are outside the reading flow', () => {
  const text = 'Before.\n\\begin{comment}\n\\section{Old draft}\n\\end{comment}\n\\[q=4\\]\\label{eq:q}\nAfter.';
  const blocks = parseFile(text);
  assert.deepEqual(blocks.map(b => b.kind), ['paragraph', 'equation', 'paragraph']);
  assert.equal(blocks[1].label, 'eq:q');
  assert.equal(blocks[1].raw, '\\[q=4\\]\\label{eq:q}');
  assert.equal(blocks[2].raw, 'After.');
});

test('custom macros expand in headings and plain text while preserving built-ins and if/else precedence', () => {
  const doc = [
    '\\documentclass{article}',
    '\\ifshowcomments',
    '  \\newcommand{\\CommentA}[2]{\\textit{\\textbf{\\textcolor{red}{#1}}: #2}}',
    '  \\newcommand{\\ZM}[1]{\\CommentA{JZM}{#1}}',
    '\\else',
    '  \\newcommand{\\ZM}[1]{}',
    '\\fi',
    '\\renewcommand{\\textbf}[1]{NOPE}',
    '\\begin{document}',
    '\\newcommand{\\sysname}{\\textsc{COLSO}\\xspace}',
    '\\section{\\sysname Overview in \\S 3}',
    'We present \\sysname, which beats baselines. \\sysname finds bugs. \\ZM{check wording}',
    '\\end{document}',
  ].join('\n');
  const macros = parseMacros(doc);
  assert.equal(macros.has('sysname'), true);
  assert.equal(macros.has('ZM'), true);
  assert.equal(macros.has('textbf'), false);
  const blocks = parseFile(doc, 'main.tex', macros);
  const heading = blocks.find(b => b.kind === 'heading');
  assert.equal(heading.title, 'COLSO Overview in § 3');
  const para = blocks.find(b => b.kind === 'paragraph' && b.raw.includes('We present'));
  assert.equal(plain(para.raw, macros), 'We present COLSO, which beats baselines. COLSO finds bugs. JZM: check wording');
});
