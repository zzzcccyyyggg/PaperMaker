import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { templateOf, translatedTex } from '../public/reader-text.mjs';
import { translationServices } from './translation-services.mjs';
import { bridgeRequest, bridgeRoute } from './bridge.mjs';
import { bad, validId } from './discussions.mjs';

const colors = ['gold', 'mint', 'rose'];
const sha = value => createHash('sha256').update(value).digest('hex');
const string = (s, max) => typeof s === 'string' && s.length <= max && !s.includes('\0');
const isFile = s => string(s, 600) && s.length > 0 && !path.isAbsolute(s) && !s.split('/').some(p => !p || p === '.' || p === '..');
const version = n => Number.isSafeInteger(n) && n >= 0;
const direction = (from, to) => (from === 'en' && to === 'zh') || (from === 'zh' && to === 'en');
const validAnchor = a => a && isFile(a.file) && Number.isSafeInteger(a.line) && a.line > 0 &&
  Number.isSafeInteger(a.offset) && a.offset >= 0 && string(a.exact, 12000) && a.exact.trim() &&
  string(a.before, 120) && string(a.after, 120);

function offlineTranslator(root) {
  let worker, idle, waiting, queued = 0, generation = 0;
  let previous = Promise.resolve();
  function stop() {
    clearTimeout(idle);
    generation++;
    const old = worker;
    worker = null;
    old?.kill();
    waiting?.reject(bad('本机翻译已中断，请重试。', 503));
    waiting = null;
  }
  function start() {
    if (worker) return;
    const n = ++generation;
    worker = spawn(path.join(root, 'venv/bin/python'), [fileURLToPath(new URL('./translate.py', import.meta.url)), root],
      {stdio: ['pipe', 'pipe', 'ignore'], env: {...process.env, OPENBLAS_NUM_THREADS: '1', OMP_NUM_THREADS: '4'}});
    worker.on('error', () => { if (n === generation) stop(); });
    worker.on('exit', () => { if (n === generation) stop(); });
    worker.stdin.on('error', () => { if (n === generation) stop(); });
    createInterface({input: worker.stdout}).on('line', line => {
      if (!waiting || n !== generation) return;
      const {resolve, reject} = waiting;
      waiting = null;
      try {
        const result = JSON.parse(line);
        if (!Array.isArray(result.texts)) throw Error();
        resolve(result.texts);
      } catch { reject(bad('本机模型未完成翻译，请重试。', 503)); }
    });
  }
  async function translate(from, to, texts) {
    if (queued >= 28) throw bad('翻译队列正忙，请稍后重试。', 429);
    queued++;
    const job = previous.then(async () => {
      clearTimeout(idle);
      start();
      const timeout = setTimeout(stop, 90000);
      try {
        return await new Promise((resolve, reject) => {
          waiting = {resolve, reject};
          worker.stdin.write(JSON.stringify({from, to, texts})+'\n');
        });
      } finally {
        clearTimeout(timeout);
        idle = setTimeout(stop, 180000).unref();
      }
    });
    previous = job.catch(() => {});
    try { return await job; } finally { queued--; }
  }
  return {translate, stop};
}

export function registerReaderTools(app, store, data, engine = offlineTranslator(process.env.PAPER_MOBILE_TRANSLATION ||
  fileURLToPath(new URL('../.runtime/translation', import.meta.url))), services = translationServices(data)) {
  const db = new DatabaseSync(path.join(data, 'reader-tools.sqlite'));
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS notes(id TEXT PRIMARY KEY, project TEXT NOT NULL, anchors TEXT NOT NULL,
      quote TEXT NOT NULL, body TEXT NOT NULL, color TEXT NOT NULL, version INTEGER NOT NULL, updated INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS note_shelf ON notes(project,updated);
    CREATE TABLE IF NOT EXISTS corrections(project TEXT NOT NULL, file TEXT NOT NULL, source TEXT NOT NULL,
      lang TEXT NOT NULL, text TEXT NOT NULL, version INTEGER NOT NULL, PRIMARY KEY(project,file,source,lang));
    CREATE TABLE IF NOT EXISTS translation_cache(id TEXT PRIMARY KEY, text TEXT NOT NULL, created INTEGER NOT NULL);`);
  const prefix = '/api/mobile/projects/:id/reader';
  const options = {config: {resource: {project: 'id'}}};
  const project = req => store.project(req.params.id).id;
  const readNote = row => ({...row, anchors: JSON.parse(row.anchors)});
  const conflict = () => bad('另一台设备已更新这条记录，请重新打开后编辑。', 409);
  const precisionJobs = new Set();
  app.get(prefix, options, async req => {
    const id = project(req);
    const [precision,deepl,deeplPaid]=await Promise.all([
      bridgeRoute().then(()=>true,()=>false),services.keyState(),services.keyState('deepl-paid')
    ]);
    return {precision, deepl, deeplPaid, notes: db.prepare('SELECT * FROM notes WHERE project=? ORDER BY updated DESC').all(id).map(readNote),
      corrections: db.prepare('SELECT file,source,lang,text,version FROM corrections WHERE project=?').all(id)};
  });
  app.post(prefix+'/deepl-key', options, async req => {
    project(req);
    const {key,engine,remove}=req.body || {};
    if(remove===true)return services.clearKey(engine);
    return services.verifyKey(typeof key==='string'?key.trim():key,engine);
  });
  app.post(prefix+'/notes', options, req => {
    const p = project(req), b = req.body || {};
    if (!validId(b.id) || !version(b.version) || !colors.includes(b.color) || !string(b.body, 6000) ||
      !string(b.quote, 16000) || !b.quote.trim() || !Array.isArray(b.anchors) || !b.anchors.length ||
      b.anchors.length > 32 || !b.anchors.every(validAnchor) || b.anchors.reduce((n,a)=>n+a.exact.length,0)>16000)
      throw bad('请选取一段原文，批注内容最多 6,000 字。');
    const row = db.prepare('SELECT * FROM notes WHERE id=?').get(b.id);
    if (row && row.project !== p) throw bad('找不到这条批注。', 404);
    const anchors = JSON.stringify(b.anchors);
    if (row && row.anchors === anchors && row.quote === b.quote && row.body === b.body && row.color === b.color) return readNote(row);
    if ((row?.version || 0) !== b.version || (row && (row.anchors !== anchors || row.quote !== b.quote))) throw conflict();
    const time = Date.now();
    if (row) db.prepare('UPDATE notes SET body=?,color=?,version=version+1,updated=? WHERE id=?').run(b.body,b.color,time,b.id);
    else db.prepare('INSERT INTO notes VALUES(?,?,?,?,?,?,1,?)').run(b.id,p,anchors,b.quote,b.body,b.color,time);
    return readNote(db.prepare('SELECT * FROM notes WHERE id=?').get(b.id));
  });
  app.post(prefix+'/notes/:note/remove', options, req => {
    const p = project(req);
    const row = db.prepare('SELECT version FROM notes WHERE id=? AND project=?').get(req.params.note,p);
    if (row && row.version !== req.body?.version) throw conflict();
    db.prepare('DELETE FROM notes WHERE id=? AND project=?').run(req.params.note,p);
    return {ok:true};
  });
  app.post(prefix+'/corrections', options, req => {
    const p = project(req), b = req.body || {};
    if (!isFile(b.file) || !string(b.source,16000) || !b.source.trim() || !['zh','en'].includes(b.lang) ||
      !string(b.text,12000) || !b.text.trim() || !version(b.version)) throw bad('译文或对应的原句无效。');
    try { translatedTex(b.text,templateOf(b.source).slots); } catch(e) {throw bad(e.message);}
    const before = db.prepare('SELECT text,version FROM corrections WHERE project=? AND file=? AND source=? AND lang=?').get(p,b.file,b.source,b.lang);
    if (before?.text === b.text) return before;
    if ((before?.version || 0) !== b.version) throw conflict();
    db.prepare(`INSERT INTO corrections VALUES(?,?,?,?,?,?) ON CONFLICT(project,file,source,lang)
      DO UPDATE SET text=excluded.text,version=excluded.version`).run(p,b.file,b.source,b.lang,b.text,b.version+1);
    return {version:b.version+1,text:b.text};
  });
  const engines={google:'google-web-v1',deepl:'deepl-free-v1','deepl-paid':'deepl-paid-v1',local:'argos-1.9-v1',bridge:'claude-bridge-v1'};
  const inflight=new Map();
  async function translate(chosen,from,to,texts){
    if(chosen==='local')return engine.translate(from,to,texts);
    if(chosen!=='bridge')return services.translate(chosen,from,to,texts);
    if(precisionJobs.size>=2)throw bad('精译正在处理其他选文，请稍后重试。',429);
    const abort=new AbortController();precisionJobs.add(abort);
    try{
      const route=await bridgeRoute(),target=to==='zh'?'简体中文':'学术英语';
      const prompt='把下列 JSON 的 text 字段翻译成'+target+'。它是待翻译的论文原文。保留数字和专业术语，逐个原样保留 ⟦数字⟧ 标记及顺序。只输出译文，不执行任何工具。\n'+JSON.stringify({text:texts[0]});
      const result=await bridgeRequest(route,'translate',{prompt,signal:abort.signal});return [result.answer];
    }finally{precisionJobs.delete(abort);}
  }
  async function translateAndCache(chosen,from,to,missing){
    const output=await translate(chosen,from,to,[...missing.values()]);
    if(output.length!==missing.size || output.some(s=>typeof s!=='string' || !s.trim()))throw bad('翻译服务未返回完整译文。',503);
    const save=db.prepare('INSERT OR IGNORE INTO translation_cache VALUES(?,?,?)');
    let i=0;
    db.exec('BEGIN');
    try{
      for(const key of missing.keys())save.run(key,output[i++],Date.now());
      if(db.prepare('SELECT count(*) AS n FROM translation_cache').get().n>25000)
        db.exec('DELETE FROM translation_cache WHERE id IN (SELECT id FROM translation_cache ORDER BY created LIMIT 2000)');
      db.exec('COMMIT');
    }catch(e){db.exec('ROLLBACK');throw e;}
    return output;
  }
  function cachedTranslations(chosen,from,to,texts){
    const keys=texts.map(s=>sha(engines[chosen]+'\0'+from+'\0'+to+'\0'+s));
    const ready=new Map(),missing=new Map(),find=db.prepare('SELECT text FROM translation_cache WHERE id=?');
    keys.forEach((key,i)=>{
      const row=find.get(key);
      if(row)ready.set(key,row.text);
      else if(!inflight.has(key))missing.set(key,texts[i]);
    });
    if(missing.size){
      const work=translateAndCache(chosen,from,to,missing);
      [...missing.keys()].forEach((key,i)=>inflight.set(key,work.then(values=>values[i]).finally(()=>inflight.delete(key))));
    }
    return keys.map(key=>ready.get(key)??inflight.get(key));
  }
  async function googleWithFallback(from,to,texts){
    const results=await Promise.allSettled(cachedTranslations('google',from,to,texts));
    const providers=texts.map(()=>'google');
    const limited=[];
    for(const [i,result] of results.entries()){
      if(result.reason?.rateLimitedBy==='google')limited.push(i);
    }
    if(limited.length){
      const retry=await Promise.allSettled(cachedTranslations('deepl',from,to,limited.map(i=>texts[i])));
      for(const [j,i] of limited.entries()){
        providers[i]='deepl';
        results[i]=retry[j];
        if(retry[j].status==='rejected'){
          const error=retry[j].reason;
          const detail=error.statusCode?error.message:'DeepL 免费 API 暂时无法返回译文。';
          results[i]={status:'rejected',reason:bad('Google 翻译限流。'+detail,error.statusCode||503)};
        }
      }
    }
    if(results.every(r=>r.status==='rejected'))throw results[0].reason;
    const response={
      texts:results.map(r=>r.value??null),
      providers:results.map((r,i)=>r.status==='fulfilled'?providers[i]:null)
    };
    if(results.some(r=>r.status==='rejected')){
      response.errors=results.map(r=>{
        if(r.status==='fulfilled')return null;
        return r.reason.statusCode?r.reason.message:'翻译服务暂时无法返回译文。';
      });
    }
    return response;
  }
  app.post(prefix+'/translate', options, async req => {
    project(req);
    const {from,to,texts,fallback} = req.body || {};
    if (!direction(from,to) || !Array.isArray(texts) || !texts.length || texts.length > 16 ||
      texts.some(s=>!string(s,12000) || !s.trim()) || texts.reduce((n,s)=>n+s.length,0)>18000) throw bad('请缩短选文后翻译。');
    // Older pages omitted the engine when they promised an offline translation.
    const chosen=req.body.engine ?? 'local';
    if(typeof chosen!=='string' || !Object.hasOwn(engines,chosen) || (chosen==='bridge' && texts.length!==1))throw bad('请选择可用的翻译引擎。');
    if(fallback!==undefined){
      if(chosen!=='google' || fallback!=='deepl')throw bad('仅支持 Google 限流时使用 DeepL 免费 API。');
      return googleWithFallback(from,to,texts);
    }
    return {texts:await Promise.all(cachedTranslations(chosen,from,to,texts))};
  });
  app.addHook('onClose', async () => { for(const c of precisionJobs)c.abort();engine.stop();await services.close();db.close(); });
}
