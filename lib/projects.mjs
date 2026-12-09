import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { openFolder } from 'papilot/src/server/imports.ts';
import { chooseDocument } from 'papilot/src/server/repository-files.ts';

const execute = promisify(execFile);
const omitted = new Set(['node_modules', '__pycache__', '.git', '.papilot', '.runtime']);

export async function sessionProject(project, data) {
  if (path.dirname(project.path)!==path.join(data,'mobile-papers')) return project;
  const file = path.join(data, 'mobile-origins', path.basename(project.path) + '.json');
  let origin;
  try { origin = JSON.parse(await fs.readFile(file,'utf8')).path; }
  catch (error) { if(error.code==='ENOENT')return project; throw error; }
  if (!path.isAbsolute(origin) || (await fs.realpath(origin).catch(()=>null))!==origin) throw new Error('导入稿件的原目录已移动，原有 CLI 会话暂时无法继续。');
  return {...project,path:origin};
}

export function localPath(input) {
  if (typeof input !== 'string' || !input.trim()) throw new Error('请输入服务器上的论文目录。');
  const value = input.trim().replace(/^~(?=\/|$)/, os.homedir());
  if (!path.isAbsolute(value)) throw new Error('请输入以 / 或 ~/ 开头的论文路径。');
  return path.resolve(value);
}

function register(workspace, root, main) {
  return openFolder({ path: root, ...(main ? { main } : {}) }, p => workspace.projectByPath(p),
    (p, name) => workspace.addProject(p, name));
}

async function startRepository(dir) {
  await execute('git', ['init', '-q', dir]);
  await execute('git', ['-C', dir, 'add', '--all']);
  await execute('git', ['-C', dir, '-c', 'user.name=Paper Mobile', '-c', 'user.email=writer@localhost',
    '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Import manuscript']);
}

async function gitTopLevel(dir) {
  try {
    const { stdout } = await execute('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { timeout: 5000 });
    return stdout.trim() ? await fs.realpath(stdout.trim()) : null;
  } catch {
    return null;
  }
}

async function isGitIgnored(repoRoot, relPath) {
  try {
    await execute('git', ['-C', repoRoot, 'check-ignore', '-q', '--', relPath], { timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

export async function openPaper(workspace, input) {
  let root = await fs.realpath(localPath(input.path));
  let main = input.main?.trim();
  if ((await fs.stat(root)).isFile()) {
    main = path.basename(root);
    root = path.dirname(root);
  }
  const gitTop = await gitTopLevel(root);
  if (gitTop && gitTop !== root && root.startsWith(gitTop + path.sep)) {
    const subRel = path.relative(gitTop, root).split(path.sep).join('/');
    if (await isGitIgnored(gitTop, subRel)) {
      throw new Error(`目录 ${subRel} 被父 Git 仓库的 .gitignore 忽略了，请点击“导入副本”打开，或先取消忽略后再直接打开。`);
    }
    let localMain = main ? main.replace(/^\.\//, '') : '';
    if (localMain.startsWith(subRel + '/')) localMain = localMain.slice(subRel.length + 1);
    if (!localMain) {
      const candidates = (await fs.readdir(root, { withFileTypes: true }))
        .filter(i => i.isFile() && /\.tex$/i.test(i.name))
        .map(i => i.name)
        .sort();
      localMain = candidates.includes('main.tex') ? 'main.tex' : candidates.length === 1 ? candidates[0] : '';
      if (!localMain) return { candidates: candidates.map(f => `${subRel}/${f}`), name: path.basename(root) };
    }
    const resolvedMain = `${subRel}/${localMain}`;
    const result = await register(workspace, gitTop, resolvedMain);
    if (result.project) {
      await chooseDocument(gitTop, resolvedMain).catch(() => {});
    }
    return result;
  }
  try {
    const result = await register(workspace, root, main);
    if (result.project && main) {
      await chooseDocument(root, main).catch(() => {});
    }
    return result;
  } catch (error) {
    if (/root|top.level|subfolder|repository containing/i.test(error.message)) {
      throw new Error('这个目录位于另一个 Git 仓库内。请打开仓库根目录并指定主文件，或选择“导入副本”。');
    }
    throw error;
  }
}

export async function copyPaper(workspace, data, input) {
  let src = await fs.realpath(localPath(input.path));
  let main = input.main?.trim() || '';
  if ((await fs.stat(src)).isFile()) {
    main = path.basename(src);
    src = path.dirname(src);
  }
  const parent = path.join(data, 'mobile-papers');
  if (parent === src || parent.startsWith(src + path.sep)) throw new Error('请选一篇论文的目录。数据目录位于当前所选路径内。');
  if (!main) {
    const candidates = (await fs.readdir(src, { withFileTypes: true })).filter(i => i.isFile() && /\.tex$/i.test(i.name)).map(i => i.name);
    main = candidates.includes('main.tex') ? 'main.tex' : candidates.length === 1 ? candidates[0] : '';
    if (!main) return { candidates, name: path.basename(src) };
  }
  const chosen = path.resolve(src, main);
  if (!chosen.startsWith(src + path.sep) || !/\.tex$/i.test(main) || (await fs.realpath(chosen)) !== chosen) throw new Error('请选择论文目录内的 .tex 主文件。');
  await fs.mkdir(parent, { recursive: true, mode: 0o700 });
  const dest = await fs.mkdtemp(path.join(parent, path.basename(src) + '-'));
  const origins=path.join(data,'mobile-origins'), receipt=path.join(origins,path.basename(dest)+'.json');
  try {
    await fs.cp(src, dest, { recursive: true, filter: async p => {
      if (p === src) return true;
      const name = path.basename(p);
      if (omitted.has(name) || (name.startsWith('.') && name !== '.latexmkrc')) return false;
      const stat = await fs.lstat(p);
      return stat.isFile() || stat.isDirectory();
    } });
    await startRepository(dest);
    await fs.mkdir(origins,{recursive:true,mode:0o700});
    await fs.writeFile(receipt,JSON.stringify({path:src}),{mode:0o600,flag:'wx'});
    const result=await register(workspace, dest, main);
    if(!result.project)throw new Error('无法确定副本的主文件。');
    return result;
  } catch (error) {
    await fs.rm(dest, { recursive: true, force: true });
    await fs.rm(receipt,{force:true});
    throw error;
  }
}

export async function seedPaper(workspace, data, sample) {
  const root = path.join(data, 'example-paper');
  try {
    await fs.access(path.join(root, 'main.tex'));
  } catch {
    await fs.cp(sample, root, { recursive: true, force: false });
  }
  try { await fs.access(path.join(root, '.git')); } catch { await startRepository(root); }
  return register(workspace, root, 'main.tex');
}
