import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { findExecutable } from 'papilot/bin/agent-paths.mjs';

const home = path.dirname(fileURLToPath(import.meta.url));
try {
  process.loadEnvFile(path.join(home, '.runtime/relay/papilot.env'));
} catch (err) {
  if (err.code !== 'ENOENT') throw err;
}
const port = Number(process.env.PAPER_MOBILE_PORT || 8788);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PAPER_MOBILE_PORT must be a valid port.');
const data = path.resolve(process.env.PAPER_MOBILE_DATA || path.join(home, '.runtime/data'));
await fs.mkdir(data, { recursive: true, mode: 0o700 });
process.env.PATH = path.join(home, '.runtime/tex/usr/bin') + path.delimiter + process.env.PATH;
Object.assign(process.env, { PAPILOT_DATA: data, PAPILOT_PORT: String(port), PAPILOT_INSTALL_METHOD: 'managed' });
process.env.PAPILOT_TEX_POOL ||= path.join(data, 'tex-pool');
process.env.PAPILOT_WORKTREES ||= path.join(data, 'worktrees');
process.env.PAPILOT_CODEX_BIN ||= findExecutable('codex') || 'codex';
process.env.PAPILOT_CLAUDE_BIN ||= findExecutable('claude') || 'claude';

// Papilot resolves its data and engine paths when its modules first load.
const [{ createRuntime, resumeTasks }, { buildApp, gitQueue }, { ROOT, VERSION, OWNER, PUBLIC_ORIGIN }, projects, { registerReading }, { registerResearch }, { registerTerminals }, { registerReaderTools }, { registerWorkProxy }] =
  await Promise.all([import('papilot/src/server/runtime.ts'), import('papilot/src/server/app.ts'), import('papilot/src/server/paths.ts'),
    import('./lib/projects.mjs'), import('./lib/reading-jobs.mjs'), import('./lib/research.mjs'), import('./lib/terminal.mjs'), import('./lib/reader-tools.mjs'), import('./lib/work-proxy.mjs')]);
const runtime = await createRuntime(data);
const listener = { kind: 'local', port, publicOrigin: PUBLIC_ORIGIN, owner: OWNER };
const app = await buildApp({ ...runtime, version: VERSION, listener, serialGit: gitQueue(), csrf: randomBytes(32).toString('base64url'), dist: path.join(ROOT, 'dist') });
const publicDir = path.join(home, 'public');
app.get('/', (req, reply) => Object.keys(req.query).length
  ? reply.sendFile('index.html', path.join(ROOT,'dist')) : reply.redirect('/mobile/'));
app.get('/mobile', (_, reply) => reply.redirect('/mobile/'));
app.get('/mobile/', (_, reply) => reply.sendFile('index.html', publicDir));
const assets = ['app.mjs', 'review.mjs', 'latex.mjs', 'paper.mjs', 'chat.mjs', 'chat-markdown.mjs', 'git.mjs', 'host-picker.mjs', 'pdf.mjs', 'research.mjs', 'terminal.mjs', 'reader.mjs', 'reader-text.mjs', 'style.css', 'reader.css', 'manifest.webmanifest', 'icon.svg', 'icon-192.png', 'icon-512.png'];
for (const name of assets) app.get('/mobile/' + name, (_, reply) => reply.sendFile(name, publicDir));
for (const [name, dir] of [['xterm.mjs','@xterm/xterm/lib'], ['xterm.css','@xterm/xterm/css'], ['addon-fit.mjs','@xterm/addon-fit/lib']]) {
  app.get('/mobile/vendor/terminal/'+name, (_,reply)=>reply.sendFile(name,path.join(home,'node_modules',dir)));
}
const katexDir = path.join(home, 'node_modules/katex/dist');
for (const name of ['katex.min.css', 'katex.min.js']) app.get('/mobile/vendor/katex/' + name, (_, reply) => reply.sendFile(name, katexDir));
app.get('/mobile/vendor/katex/fonts/:file', (req, reply) => {
  const name = req.params.file;
  if (!/^KaTeX_[\w-]+\.(woff2?|ttf)$/.test(name)) return reply.code(404).send();
  return reply.sendFile(name, path.join(katexDir, 'fonts'));
});
const pdfjs = path.join(home, 'node_modules/pdfjs-dist');
for (const name of ['pdf.mjs', 'pdf.worker.mjs']) app.get('/mobile/vendor/pdf/' + name, (_, reply) => reply.sendFile(name, path.join(pdfjs, 'build')));
for (const dir of ['standard_fonts', 'cmaps', 'wasm']) app.get('/mobile/vendor/pdf/' + dir + '/:file', (req, reply) => {
  const name = req.params.file;
  if (!/^[\w-]+\.(pfb|ttf|bcmap|wasm|js)$/.test(name)) return reply.code(404).send();
  return reply.sendFile(name, path.join(pdfjs, dir));
});
const mermaidBundlePath = path.join(home, 'node_modules/mermaid/dist/mermaid.min.js');
let mermaidCache = null;
app.get('/mobile/vendor/mermaid/mermaid.min.js', async (req, reply) => {
  if (!mermaidCache) {
    const raw = await fs.readFile(mermaidBundlePath);
    const stat = await fs.stat(mermaidBundlePath);
    mermaidCache = { raw, gz: gzipSync(raw, { level: 6 }), tag: `"mermaid-${stat.size}-${Math.trunc(stat.mtimeMs)}"` };
  }
  reply.header('ETag', mermaidCache.tag)
    .header('Cache-Control', 'private, max-age=604800, immutable')
    .header('Vary', 'Accept-Encoding')
    .type('application/javascript; charset=utf-8');
  if (req.headers['if-none-match'] === mermaidCache.tag) return reply.code(304).send();
  if (/\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''))) {
    return reply.header('Content-Encoding', 'gzip').send(mermaidCache.gz);
  }
  return reply.send(mermaidCache.raw);
});
app.post('/api/mobile/open', req => projects.openPaper(runtime.workspace, req.body || {}));
app.post('/api/mobile/import', req => projects.copyPaper(runtime.workspace, data, req.body || {}));
const execute = promisify(execFile);
const figureTypes = {'.jpg':'image/jpeg','.jpeg':'image/jpeg','.png':'image/png','.gif':'image/gif','.webp':'image/webp','.pdf':'image/png'};
app.get('/api/mobile/projects/:id/figure', {config:{resource:{project:'id'}}}, async (req,reply) => {
  const root = await fs.realpath(runtime.store.project(req.params.id).path);
  const file = req.query.file, ext = typeof file === 'string' ? path.extname(file).toLowerCase() : '';
  if (!Object.hasOwn(figureTypes,ext) || path.isAbsolute(file) || file.split('/').some(p=>p.startsWith('.') || !p)) return reply.code(404).send();
  const target = path.resolve(root,file);
  if (!target.startsWith(root+path.sep) || (await fs.realpath(target).catch(()=>null))!==target) return reply.code(404).send();
  const stat = await fs.stat(target);
  if (!stat.isFile()) return reply.code(404).send();
  const tag='"'+stat.size+'-'+stat.mtimeMs+'"';
  reply.header('ETag',tag).header('Cache-Control','private, no-cache').type(figureTypes[ext]);
  if(req.headers['if-none-match']===tag)return reply.code(304).send();
  if(ext!=='.pdf')return reply.send(createReadStream(target));
  const {stdout}=await execute('pdftoppm',['-f','1','-l','1','-singlefile','-scale-to','1100','-png',target],{encoding:'buffer',timeout:18000,maxBuffer:16*1024*1024});
  return reply.send(stdout);
});
registerReaderTools(app, runtime.store, data);
const closeReading = registerReading(app, runtime.store, data);
registerTerminals(app, registerResearch(app,runtime.store,data));
registerWorkProxy(app);
await app.listen({ host: '127.0.0.1', port });
if (!runtime.store.projects().length) await projects.seedPaper(runtime.workspace, data, path.join(home, 'example'));
runtime.store.recover();
resumeTasks(runtime.store, runtime.workspace);
void Promise.allSettled(['codex', 'claude'].map(agent => runtime.workspace.refreshAgent(agent)));
console.log('论文工作台 http://127.0.0.1:' + port + '/mobile/');
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  const deadline = setTimeout(() => process.exit(0), 11000).unref();
  await Promise.allSettled([app.close(), closeReading(), runtime.workspace.close(), runtime.manuscripts.stop()]);
  runtime.store.close();
  clearTimeout(deadline);
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => void stop());
