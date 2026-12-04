import assert from 'node:assert/strict';
import test from 'node:test';
import { parseUnifiedDiff } from '../public/git.mjs';
import { applyCtrlModifier } from '../public/terminal.mjs';

test('parseUnifiedDiff strips git headers and classifies hunk, add, del, meta and context rows', () => {
  const sample = [
    'diff --git a/sections/intro.tex b/sections/intro.tex',
    'index 1111111..2222222 100644',
    '--- a/sections/intro.tex',
    '+++ b/sections/intro.tex',
    '@@ -10,4 +10,5 @@ \\section{Introduction}',
    ' Context line.',
    '-Old phrasing.',
    '+New clearer phrasing.',
    '+Second added line.',
    '\\ No newline at end of file',
    '',
  ].join('\n');

  const rows = parseUnifiedDiff(sample);
  assert.deepEqual(rows, [
    { kind: 'hunk', text: '@@ -10,4 +10,5 @@ \\section{Introduction}' },
    { kind: 'ctx', text: ' Context line.' },
    { kind: 'del', text: '-Old phrasing.' },
    { kind: 'add', text: '+New clearer phrasing.' },
    { kind: 'add', text: '+Second added line.' },
    { kind: 'meta', text: '\\ No newline at end of file' },
  ]);

  assert.deepEqual(parseUnifiedDiff(''), []);
  assert.deepEqual(parseUnifiedDiff('   \n\n'), []);
});

test('applyCtrlModifier converts letters and special ASCII keys to control sequences', () => {
  assert.equal(applyCtrlModifier('a'), '\x01');
  assert.equal(applyCtrlModifier('b'), '\x02');
  assert.equal(applyCtrlModifier('B'), '\x02');
  assert.equal(applyCtrlModifier('c'), '\x03');
  assert.equal(applyCtrlModifier('d'), '\x04');
  assert.equal(applyCtrlModifier('l'), '\x0c');
  assert.equal(applyCtrlModifier('z'), '\x1a');
  assert.equal(applyCtrlModifier('['), '\x1b');
  assert.equal(applyCtrlModifier('\\'), '\x1c');
  assert.equal(applyCtrlModifier(']'), '\x1d');
  assert.equal(applyCtrlModifier('?'), '\x7f');
  assert.equal(applyCtrlModifier(' '), '\x00');
  assert.equal(applyCtrlModifier('bx'), '\x02x');
  assert.equal(applyCtrlModifier('1'), '1');
  assert.equal(applyCtrlModifier(''), '');
});
