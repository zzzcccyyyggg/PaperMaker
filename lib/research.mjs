import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { library, libraryInputs } from 'papilot/src/server/references.ts';
import { localPath } from './projects.mjs';

const execute = promisify(execFile);
const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const phases = new Set(['计划中', '进行中', '已完成']);
const clean = (value, max) => typeof value === 'string' && value.length <= max ? value.trim() : '';
const field = (value, max, label) => {
  const result = clean(value, max);
  if (!result) throw fail('请填写有效的' + label + '。');
  return result;
};
const strings = values => {
  if (!Array.isArray(values) || values.length > 500 || values.some(v => typeof v !== 'string' || v.length > 1000)) throw fail('关联列表无效。');
  return [...new Set(values)];
};
const git = async (cwd, args) => (await execute('/usr/bin/git', ['-C', cwd, ...args], { timeout: 5000, maxBuffer: 65536 })).stdout.trim();
function repositoryUrl(input) {
  if(!input)return '';
  let url;
  try { url=new URL(input); } catch { throw fail('请填写完整的 HTTPS 仓库地址。'); }
  if(url.protocol!=='https:' || url.username || url.password || url.search || url.hash || url.href.length>2048)throw fail('仓库地址应为无凭据的 HTTPS 页面链接。');
  return url.href.replace(/\/$/,'');
}

export async function repositoryRoot(input) {
  const selected = await fs.realpath(localPath(input));
  let root;
  try { root = await fs.realpath(await git(selected, ['rev-parse', '--show-toplevel'])); }
  catch { throw fail('请选择服务器上已有的 Git 工作区。'); }
  if (root === '/' || root === os.homedir() || process.cwd() === root || process.cwd().startsWith(root + '/')) throw fail('请选择具体的代码仓库。');
  return root;
}

export async function worktreeLayout(root) {
  if (await repositoryRoot(root) !== root) throw fail('仓库路径有变动，请重新登记。');
  const paths = (await git(root, ['rev-parse','--path-format=absolute','--git-dir','--git-common-dir'])).split('\n');
  const [dir, common] = await Promise.all(paths.map(p => fs.realpath(p)));
  // A normal checkout needs only its own mount. A linked worktree also needs its Git metadata.
  if (common === path.join(root, '.git') && dir === common) return [root];
  if (path.basename(common) !== '.git' || !(dir === common || dir.startsWith(path.join(common,'worktrees') + '/'))) {
    throw fail('这个仓库使用了外置 Git 目录，终端支持普通仓库和标准 Git worktree。');
  }
  if (dir !== common) {
    const linked=await fs.readFile(path.join(dir,'gitdir'),'utf8');
    if(await fs.realpath(path.resolve(dir,linked.trim()))!==path.join(root,'.git'))throw fail('Git worktree 路径不一致。');
  }
  return [root, common];
}

async function referencesFor(root) {
  const { result, entries } = await libraryInputs(root, false);
  const shelf=library(), pdfs=new Map(entries.map(e=>[e.id,shelf.pdfOf(e)?.hash || null]));
  return result.entries.map(e => ({ id: e.id, key: e.key, file: e.file, title: e.fields.title || e.key,
    author: e.fields.author || '', year: e.fields.year || '', doi: e.fields.doi || '', pdf:pdfs.get(e.id) }));
}

export function registerResearch(app, store, data, references = referencesFor) {
  const db = new DatabaseSync(path.join(data, 'research.sqlite'));
  db.exec(`PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, project TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL,
      path TEXT, notes TEXT NOT NULL, phase TEXT NOT NULL, updated INTEGER NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS repository_path ON items(project,path) WHERE kind='repo';
    CREATE INDEX IF NOT EXISTS items_project ON items(project);
    CREATE TABLE IF NOT EXISTS citations (item TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE, ref TEXT NOT NULL,
      label TEXT NOT NULL, PRIMARY KEY(item,ref));
    CREATE TABLE IF NOT EXISTS versions (experiment TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      repo TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE, revision TEXT NOT NULL, PRIMARY KEY(experiment,repo));`);
  if(!db.prepare('PRAGMA table_info(items)').all().some(col=>col.name==='url'))db.exec("ALTER TABLE items ADD COLUMN url TEXT NOT NULL DEFAULT ''");
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS remote_repository ON items(project,url) WHERE kind='repo' AND path IS NULL AND url<>''");
  app.addHook('onClose', async () => db.close());
  const sql = query => db.prepare(query);
  const items = project => sql('SELECT * FROM items WHERE project=? ORDER BY name,id').all(project);
  function item(project, id, kind) {
    const row = sql('SELECT * FROM items WHERE id=? AND project=?').get(id, project);
    if (!row || (kind && row.kind !== kind)) throw fail('资料已移除或不属于当前论文。', 404);
    return row;
  }
  const route = '/api/mobile/projects/:id/research';
  const opts = { config:{resource:{project:'id'}}, bodyLimit:131072 };
  const pref = 'mobile-default-project';
  app.get('/api/mobile/home', () => ({ project:store.preference(pref) || null }));
  app.post('/api/mobile/projects/:id/default', opts, req => {
    store.project(req.params.id);
    store.savePreference(pref, req.params.id);
    return {project:req.params.id};
  });
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try { const value=fn(); db.exec('COMMIT'); return value; }
    catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  function snapshot(project, refs) {
    const records=items(project);
    const citations=sql('SELECT c.* FROM citations c JOIN items i ON i.id=c.item WHERE i.project=? ORDER BY c.ref').all(project);
    const versions=sql('SELECT v.* FROM versions v JOIN items i ON i.id=v.experiment WHERE i.project=? ORDER BY v.repo').all(project);
    return { references:refs, items:records, citations, versions };
  }
  app.get(route, opts, async req => {
    const p=store.project(req.params.id);
    return snapshot(p.id,await references(p.path));
  });
  app.post(route+'/save', opts, async req => {
    const p=store.project(req.params.id), b=req.body || {}, kind=b.kind;
    if (!['repo','experiment'].includes(kind)) throw fail('资料类型无效。');
    const prior=b.id ? item(p.id,b.id,kind) : null;
    if(b.requestId!==undefined && (typeof b.requestId!=='string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(b.requestId)))throw fail('保存编号无效。');
    const location=kind==='repo' && b.path?.trim() ? await repositoryRoot(b.path) : null;
    const url=kind==='repo' ? repositoryUrl(b.url) : '';
    if(kind==='repo' && !location && !url)throw fail('请提供本地 Git 路径或 HTTPS 仓库地址。');
    const name=field(b.name || (location && path.basename(location)) || (url && (new URL(url).pathname.split('/').filter(Boolean).pop() || new URL(url).hostname)),160,'名称');
    const notes=typeof b.notes==='string' && b.notes.length <= 20000 ? b.notes : null;
    if (notes===null) throw fail('说明最多 20000 字。');
    const phase=kind==='experiment' ? b.phase : '';
    if (kind==='experiment' && !phases.has(phase)) throw fail('请选择实验状态。');
    const refs=await references(p.path), catalog=new Map(refs.map(r=>[r.id,r.title]));
    if(prior) for(const c of sql('SELECT ref,label FROM citations WHERE item=?').all(prior.id)) {
      if(!catalog.has(c.ref))catalog.set(c.ref,c.label);
    }
    const selected=strings(b.references ?? []);
    if(selected.some(id=>!catalog.has(id)))throw fail('文献库已更新，请刷新后重新选择。',409);
    const links=b.versions ?? [];
    if(!Array.isArray(links) || links.length>100 || (kind==='repo' && links.length))throw fail('仓库关联无效。');
    const versions=new Map();
    for(const link of links){
      const repo=item(p.id,field(link?.repo,64,'仓库'), 'repo');
      if(versions.has(repo.id))throw fail('仓库关联重复。');
      let revision=clean(link.revision,64);
      if (!revision) {
        if(!repo.path)throw fail('请填写 '+repo.name+' 的完整 Git 提交号。');
        try { revision=await git(repo.path,['rev-parse','--verify','HEAD']); }
        catch { throw fail('无法读取 '+repo.name+' 的当前提交。'); }
      } else {
        if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision)) throw fail('Git 版本需使用完整提交号。');
        const saved=prior && sql('SELECT revision FROM versions WHERE experiment=? AND repo=?').get(prior.id,repo.id);
        if(repo.path && saved?.revision!==revision){
          const commit=await git(repo.path,['rev-parse','--verify',revision+'^{commit}']).catch(()=>null);
          if(commit!==revision)throw fail('这个提交不在 '+repo.name+' 中。');
        }
      }
      versions.set(repo.id,revision);
    }
    const id=prior?.id || b.requestId || randomUUID();
    return transaction(()=>{
      if(!prior && sql('SELECT id FROM items WHERE id=?').get(id))return {id:item(p.id,id,kind).id};
      if(prior && item(p.id,id,kind).updated!==b.updated)throw fail('这条资料已被更新，请刷新后再保存。',409);
      if(location && sql("SELECT id FROM items WHERE project=? AND path=? AND id<>?").get(p.id,location,id))throw fail('这个仓库已经登记。',409);
      if(!location && url && sql("SELECT id FROM items WHERE project=? AND url=? AND path IS NULL AND id<>?").get(p.id,url,id))throw fail('这个仓库已经登记。',409);
      for(const repo of versions.keys()) item(p.id,repo,'repo');
      const updated=Math.max(Date.now(),(prior?.updated || 0)+1);
      sql('INSERT INTO items(id,project,kind,name,path,notes,phase,updated,url) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,path=excluded.path,notes=excluded.notes,phase=excluded.phase,updated=excluded.updated,url=excluded.url')
        .run(id,p.id,kind,name,location,notes,phase,updated,url);
      sql('DELETE FROM citations WHERE item=?').run(id);
      for(const ref of selected)sql('INSERT INTO citations VALUES(?,?,?)').run(id,ref,catalog.get(ref));
      sql('DELETE FROM versions WHERE experiment=?').run(id);
      for(const [repo,revision] of versions)sql('INSERT INTO versions VALUES(?,?,?)').run(id,repo,revision);
      return {id};
    });
  });
  app.post(route+'/remove',opts,req=>{
    const row=item(req.params.id,req.body?.id || '');
    if(row.updated!==req.body.updated)throw fail('这条资料已被更新，请刷新。',409);
    sql('DELETE FROM items WHERE id=?').run(row.id);
    return {ok:true};
  });
  app.post(route+'/reference',opts,async req=>{
    const p=store.project(req.params.id), b=req.body || {};
    const ref=(await references(p.path)).find(r=>r.id===b.ref);
    if(!ref)throw fail('文献条目已变更，请刷新。',409);
    const selected=strings(b.items),base=strings(b.base).sort();
    return transaction(()=>{
      const current=sql('SELECT c.item FROM citations c JOIN items i ON i.id=c.item WHERE i.project=? AND c.ref=? ORDER BY c.item').all(p.id,ref.id).map(r=>r.item);
      if(JSON.stringify(current)!==JSON.stringify(base))throw fail('文献关联已被更新，请刷新。',409);
      for(const id of new Set([...current,...selected])){
        const row=item(p.id,id);
        if(selected.includes(id)===current.includes(id))continue;
        if(selected.includes(id))sql('INSERT INTO citations VALUES(?,?,?)').run(id,ref.id,ref.title);
        else sql('DELETE FROM citations WHERE item=? AND ref=?').run(id,ref.id);
        sql('UPDATE items SET updated=? WHERE id=?').run(Math.max(Date.now(),row.updated+1),id);
      }
      return {ok:true};
    });
  });
  return (project,id) => {
    const p=store.project(project);
    if(!id)return p.path;
    const location=item(project,id,'repo').path;
    if(!location)throw fail('请先为这个仓库登记本地工作区。');
    return location;
  };
}
