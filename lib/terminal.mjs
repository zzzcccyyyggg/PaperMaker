import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { userInfo } from 'node:os';
import { spawn } from 'node-pty';
import { worktreeLayout } from './research.mjs';

const maxOutput = 128 * 1024;
const idleMs = 30 * 60 * 1000;
const fail = (message, statusCode) => Object.assign(new Error(message), { statusCode });
const dimension = (n, low, high) => Number.isInteger(n) && n >= low && n <= high;
const execute=promisify(execFile);
async function author() {
  const setting=key=>execute('/usr/bin/git',['config','--global','--get','user.'+key],{timeout:2000}).then(r=>r.stdout.trim()).catch(()=>null);
  const [name,email]=await Promise.all([setting('name'),setting('email')]);
  const login=userInfo().username;
  return {PAPER_COMMIT_NAME:name || login,PAPER_COMMIT_EMAIL:email || login+'@localhost'};
}

function launch(mounts, cols, rows, identity) {
  const args = ['--unshare-all','--unshare-user','--disable-userns','--cap-drop','ALL','--die-with-parent','--clearenv',
    '--ro-bind','/usr','/usr','--symlink','usr/bin','/bin','--symlink','usr/lib','/lib','--symlink','usr/lib64','/lib64',
    '--proc','/proc','--dev','/dev','--tmpfs','/tmp','--dir','/tmp/home'];
  const env = { HOME:'/tmp/home', PATH:'/usr/bin:/bin', TERM:'xterm-256color', LANG:'C.UTF-8', HISTFILE:'/dev/null',
    PS1:'\\W \\$ ', ...identity };
  for (const [key,value] of Object.entries(env)) args.push('--setenv',key,value);
  for (const directory of mounts) args.push('--bind',directory,directory);
  args.push('--chdir',mounts[0],'/bin/bash','-c',
    'git config --global user.name "$PAPER_COMMIT_NAME" && git config --global user.email "$PAPER_COMMIT_EMAIL" && unset PAPER_COMMIT_NAME PAPER_COMMIT_EMAIL && exec /bin/bash --noprofile --norc -i');
  return spawn('/usr/bin/bwrap',args,{ name:'xterm-256color', cols,rows,cwd:'/', env:{PATH:'/usr/bin:/bin',LANG:'C.UTF-8'} });
}

export function registerTerminals(app, repoPath) {
  const sessions=new Map();
  function end(s) {
    if (!s.exited) { try { s.pty.kill('SIGKILL'); } catch { /* Already gone. */ } }
    s.events.emit('output');
    sessions.delete(s.key);
  }
  const sweep=setInterval(()=>{
    for(const s of sessions.values()) if(Date.now()-s.touched>idleMs)end(s);
  },60000).unref();
  app.addHook('onClose',async()=>{clearInterval(sweep);for(const s of sessions.values())end(s);});
  const route='/api/mobile/projects/:id/terminal', options={ config:{resource:{project:'id'}},bodyLimit:32768 };
  const session=(req)=>{
    const s=sessions.get(req.params.session);
    if(!s || s.project!==req.params.id)throw fail('终端会话已结束，请重新连接。',410);
    let current;
    try { current=repoPath(s.project,s.repo); } catch { /* A removed workspace ends its session. */ }
    if(current!==s.path){end(s);throw fail('仓库登记已变更，请重新打开终端。',410);}
    s.touched=Date.now();return s;
  };
  app.post(route+'/open',options,async req=>{
    const {session:key, repo=null, cols,rows}=req.body || {};
    if(typeof key!=='string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(key) ||
      (repo!==null && typeof repo!=='string') || !dimension(cols,10,300) || !dimension(rows,3,140)) throw fail('终端参数无效。',400);
    const project=req.params.id;
    const [mounts,identity]=await Promise.all([worktreeLayout(repoPath(project,repo)),author()]);
    let s=sessions.get(key);
    if(s && (s.project!==project || s.repo!==repo || s.path!==mounts[0]))throw fail('终端与仓库不匹配。',409);
    if(!s){
      if(sessions.size>=8)throw fail('终端已达上限，请结束一个会话。',429);
      const pty=launch(mounts,cols,rows,identity);
      s={key,project,repo,path:mounts[0],pty,events:new EventEmitter(),buffer:'',start:0,sequence:0,exited:false};
      sessions.set(key,s);
      pty.onData(chunk=>{
        s.buffer+=chunk;
        if(s.buffer.length>maxOutput){
          let drop=s.buffer.length-maxOutput;
          if(s.buffer.charCodeAt(drop)>=0xdc00 && s.buffer.charCodeAt(drop)<=0xdfff)drop++;
          s.start+=drop;s.buffer=s.buffer.slice(drop);
        }
        s.events.emit('output');
      });
      pty.onExit(()=>{s.exited=true;s.events.emit('output');});
    }
    s.touched=Date.now();
    return {path:s.path,sequence:s.sequence,exited:s.exited};
  });
  app.post(route+'/:session/read',options,async(req,reply)=>{
    const s=session(req),after=req.body?.after;
    if(!Number.isSafeInteger(after) || after<0)throw fail('终端位置无效。',400);
    if(after===s.start+s.buffer.length && !s.exited) {
      if(s.events.listenerCount('output')>=4)throw fail('终端连接过多。',429);
      await new Promise(resolve=>{
        const finish=()=>{clearTimeout(timer);s.events.off('output',finish);reply.raw.off('close',finish);resolve();};
        const timer=setTimeout(finish,8000);
        s.events.once('output',finish);reply.raw.once('close',finish);
      });
    }
    const end=s.start+s.buffer.length,reset=after<s.start || after>end;
    return {text:s.buffer.slice(reset?0:after-s.start),after:end,reset,exited:s.exited};
  });
  app.post(route+'/:session/input',options,req=>{
    const s=session(req),{sequence,text}=req.body || {};
    if(s.exited)throw fail('终端已退出。',410);
    if(!Number.isSafeInteger(sequence) || sequence<0 || sequence>s.sequence || typeof text!=='string' || !text.length || text.length>8192)throw fail('终端输入不同步，请重新连接。',409);
    if(sequence===s.sequence){s.pty.write(text);s.sequence++;}
    return {sequence:s.sequence};
  });
  app.post(route+'/:session/resize',options,req=>{
    const s=session(req),{cols,rows}=req.body || {};
    if(!dimension(cols,10,300) || !dimension(rows,3,140))throw fail('终端尺寸无效。',400);
    if(!s.exited)s.pty.resize(cols,rows);
    return {ok:true};
  });
  app.post(route+'/:session/close',options,req=>{end(session(req));return {ok:true};});
}
