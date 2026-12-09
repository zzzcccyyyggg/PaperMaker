import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { copyPaper, openPaper, sessionProject } from '../lib/projects.mjs';
const exec = promisify(execFile);
import { loadPaper, evidenceFor, closestBlock, searchPaperBlocks } from '../public/paper.mjs';

test('an imported copy owns its edits and keeps the original CLI working directory', async t => {
  const base=await fs.mkdtemp(path.join(os.tmpdir(),'paper-mobile-copy-'));
  t.after(()=>fs.rm(base,{recursive:true,force:true}));
  const src=path.join(base,'original'), data=path.join(base,'data');
  await fs.mkdir(src);await fs.mkdir(data);
  const original='\\documentclass{article}\n\\begin{document}Hello.\\end{document}';
  await fs.writeFile(path.join(src,'main.tex'),original);
  await fs.symlink('/etc',path.join(src,'outside'));
  const workspace={projectByPath:()=>undefined,addProject:async(p,n)=>({id:'test-paper',path:p,name:n})};
  const {project}=await copyPaper(workspace,data,{path:src});
  assert.notEqual(project.path,src);
  assert.equal((await sessionProject(project,data)).path,src);
  await fs.writeFile(path.join(project.path,'main.tex'),'Changed in the copy.');
  assert.equal(await fs.readFile(path.join(src,'main.tex'),'utf8'),original);
  await assert.rejects(fs.stat(path.join(src,'.git')),{code:'ENOENT'});
  await assert.rejects(fs.stat(path.join(project.path,'outside')),{code:'ENOENT'});
});

test('the reader follows the selected document, resolves references, and recovers an anchor', async()=>{
  const files={
    'paper/main.tex':'\\documentclass{article}\n\\begin{document}\n\\input{s/first}\n\\input{s/second}\n\\bibliography{refs}\n\\end{document}',
    'paper/s/first.tex':'\\section{First}\n\n见表~\\ref{tab:t}，也见~\\cite{note}。',
    'paper/s/second.tex':'\\section{Second}\n\n\\begin{table}\\caption{Unit test}\\label{tab:t}\\begin{tabular}{ll}a&b\\\\\\end{tabular}\\end{table}',
    'paper/refs.bib':'@misc{note, title={Sample note}, author={Example}, year={2025}}',
    'unrelated.tex':'\\section{Different document}\n\nExcluded.',
  };
  const api=async path=>{
    if(path.endsWith('/files'))return {document:'paper/main.tex',files:Object.keys(files).map(path=>({path}))};
    const file=new URL(path,'http://localhost').searchParams.get('file');
    assert.ok(Object.hasOwn(files,file));return {file,text:files[file],revision:'rev'};
  };
  const paper=await loadPaper(api,{id:'sample',path:'/tmp/sample'});
  assert.deepEqual(paper.sections.map(s=>s.title),['First','Second']);
  const [first,table]=paper.blocks;
  assert.equal(table.kind,'table');
  assert.match(evidenceFor(paper,first),/Unit test/);
  assert.match(evidenceFor(paper,first),/Sample note/);
  assert.equal(closestBlock(paper,{file:table.file,raw:table.raw,line:12}),1);
  assert.equal(paper.sources.has('unrelated.tex'),false);
  const found = searchPaperBlocks(paper, 'Unit test');
  assert.equal(found.total, 1);
  assert.equal(found.hits[0].index, 1);
  assert.equal(searchPaperBlocks(paper, 's/first.tex tab:t').total, 1);
  assert.equal(searchPaperBlocks(paper, 'nonexistent-token').total, 0);
});

test('openPaper resolves a non-ignored subfolder of a parent Git repo directly to its repo root and main file', async t => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'paper-mobile-sub-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const repo = path.join(base, 'COLSO-Artifact');
  const sub = path.join(repo, 'paper-rewrite');
  const ignoredSub = path.join(repo, 'ignored-paper');
  await fs.mkdir(sub, { recursive: true });
  await fs.mkdir(ignoredSub, { recursive: true });
  await fs.writeFile(path.join(repo, '.gitignore'), '/ignored-paper\n');
  await fs.writeFile(path.join(sub, 'main.tex'), '\\documentclass{article}\n\\begin{document}Hello rewrite.\\end{document}\n');
  await fs.writeFile(path.join(ignoredSub, 'main.tex'), '\\documentclass{article}\n\\begin{document}Ignored.\\end{document}\n');
  await exec('git', ['init', '-q', repo]);
  await exec('git', ['-C', repo, 'add', '.gitignore', 'paper-rewrite/main.tex']);
  await exec('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'init']);

  let registered = null;
  const workspace = {
    projectByPath: p => (registered && registered.path === p ? registered : undefined),
    addProject: async (p, name) => (registered = { id: 'colso-live', path: p, name }),
  };

  const res = await openPaper(workspace, { path: sub });
  assert.equal(res.project.path, await fs.realpath(repo));
  await assert.rejects(openPaper(workspace, { path: ignoredSub }), /\.gitignore/);
});
