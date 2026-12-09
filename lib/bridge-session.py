"""Discover and resume native conversations belonging to one Bridge device."""
import collections
import hashlib
import itertools
import json
import os
from pathlib import Path
import re
import select
import signal
import subprocess
import sys
import time
import uuid

def answer(body):
    print(json.dumps(body, ensure_ascii=False), flush=True)

def rows(lines):
    for line in lines:
        try:
            row = json.loads(line)
            if isinstance(row,dict):
                yield row
        except (ValueError, UnicodeDecodeError):
            continue

def text_of(row):
    if row.get('isMeta') or row.get('isSidechain') or row.get('type') not in ('user','assistant'):
        return ''
    content = row.get('message',{}).get('content',[])
    if isinstance(content,list):
        content='\n'.join(i['text'] for i in content if isinstance(i,dict) and i.get('type')=='text' and isinstance(i.get('text'),str))
    if not isinstance(content,str) or content.lstrip().startswith(('<local-command','<command-name>','<system-reminder>')):
        return ''
    return content.strip()

def sample(file):
    with file.open('rb') as f:
        head=f.read(163840)
        f.seek(max(0,file.stat().st_size-131072))
        tail=f.read()
    return head,tail

def preview(head, tail, ident):
    first=''
    for row in rows(head.splitlines()):
        if row.get('type')=='user' and (first:=text_of(row)):
            break
    for row in reversed(list(rows(tail.splitlines()))):
        if row.get('type')=='custom-title' and row.get('customTitle'):
            return str(row['customTitle'])[:90]
    if '作者的问题\n' in first and '\n\n论文摘录\n' in first:first=first.partition('作者的问题\n')[2].partition('\n\n论文摘录\n')[0]
    return first.replace('\n',' ')[:80] or 'Claude Workspace · '+ident[:8]

def workspace_id(root):
    return hashlib.sha256(root.encode()).hexdigest()[:16]

def shelf_for(group):
    return Path.home()/'.claude/projects'/re.sub(r'[^A-Za-z0-9]','-',str(group))

def belongs(file, group, head, tail):
    # Claude encodes both punctuation and directory separators as dashes in
    # its shelf name. The recorded controller cwd disambiguates those shelves.
    def matches(lines):
        return any(r.get('cwd')==str(group) and r.get('sessionId')==file.stem for r in rows(lines))
    if matches(head.splitlines()) or matches(tail.splitlines()):return True
    with file.open('rb') as f:return matches(f)

path_tokens = re.compile(r'''"(/[^"\\\r\n]{1,4095})"|(/[^\s"'\\`<>:,;{}\[\]()]{1,4095})''')

def original_root(key, head, tail):
    # Older launchers recorded just the root hash in the folder name. A path
    # from a transcript is a label only when it reproduces that exact hash.
    seen=set()
    for part in (head,tail):
        for match in path_tokens.finditer(part.decode('utf-8','replace')):
            candidate=(match[1] or match[2]).rstrip('/') or '/'
            while candidate and candidate not in seen:
                seen.add(candidate)
                if workspace_id(candidate)==key:return candidate
                if candidate=='/':break
                candidate=candidate.rpartition('/')[0] or '/'
    return None

def workspace_groups(base, key, all_groups):
    if base.is_symlink():raise ValueError('Bridge 会话目录无效。')
    if not all_groups:return [base/key]
    if not base.is_dir():return []
    return [p for p in base.iterdir() if re.fullmatch(r'[0-9a-f]{16}',p.name) and not p.is_symlink() and p.is_dir()]

uuid_pattern = r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'

def transcript_files(groups, ident=None):
    for group in groups:
        shelf=shelf_for(group)
        if group.is_symlink() or shelf.is_symlink():continue
        files=[shelf/(ident+'.jsonl')] if ident else shelf.glob('*.jsonl')
        for f in files:
            if not re.fullmatch(uuid_pattern,f.stem,re.I) or f.is_symlink():continue
            try:
                if f.is_file():yield f.stat().st_mtime_ns,group,f
            except FileNotFoundError:continue

def verified_files(files, roots, titles=False):
    for updated,group,file in files:
        try:
            if titles or not roots.get(group.name):
                head,tail=sample(file)
            else:
                with file.open('rb') as stream:head,tail=stream.read(32768),b''
            if not belongs(file,group,head,tail):continue
        except FileNotFoundError:continue
        if not roots.get(group.name):roots[group.name]=original_root(group.name,head,tail)
        yield updated,group,file,preview(head,tail,file.stem) if titles else None

def terminal_pane(pid):
    try:
        tty=os.readlink('/proc/'+str(pid)+'/fd/0')
        if not tty.startswith('/dev/pts/'):return None
        result=subprocess.run(['tmux','list-panes','-a','-F','#{pane_tty} #{session_id}:#{window_id}.#{pane_id}'],capture_output=True,text=True,timeout=3)
        for line in result.stdout.splitlines():
            source,_,target=line.partition(' ')
            if source==tty and re.fullmatch(r'\$\d+:@\d+\.%\d+',target):return target
    except (OSError,subprocess.TimeoutExpired):pass
    return None

def running(ident,cwd):
    registry=Path.home()/'.claude/sessions'
    for file in registry.glob('*.json'):
        try:
            row=json.loads(file.read_bytes());pid=int(row['pid'])
            if row.get('sessionId')!=ident or row.get('cwd')!=str(cwd) or pid<=1:continue
            if Path('/proc',str(pid)).stat().st_uid!=os.getuid():continue
            name=Path('/proc',str(pid),'comm').read_text().strip()
            if 'claude' in name.lower() or name in ('node','bun'):return {'live':True,'terminal':terminal_pane(pid)}
        except (KeyError, ValueError, OSError, TypeError):pass
    return {'live':False,'terminal':None}

def tail_messages(file, ident, limit=32):
    cap=min(257,max(1,int(limit or 32)))
    out=collections.deque(maxlen=cap)
    with file.open('rb') as f:
        f.seek(max(0,file.stat().st_size-6*1024*1024))
        records=[row for row in rows(f) if row.get('sessionId') in (ident,None) and not row.get('isSidechain')]
        by_id={row['uuid']:row for row in records if row.get('uuid')}
        leaf=next((row for row in reversed(records) if text_of(row)),None)
        if leaf and leaf.get('uuid'):
            chain=[];seen=set()
            while leaf and leaf.get('uuid') not in seen:
                seen.add(leaf['uuid']);chain.append(leaf);leaf=by_id.get(leaf.get('parentUuid'))
            records=reversed(chain)
        for row in records:
            text=text_of(row)
            if text:
                entry={'role':row['type'],'text':text[:20000]}
                if len(text)>20000:entry['truncated']=True
                out.append(entry)
    return list(out)

def bridge_models():
    claude_dir=Path.home()/'.claude'
    settings={}
    stats={}
    try:settings=json.loads((claude_dir/'settings.json').read_bytes())
    except (OSError,ValueError):pass
    try:stats=json.loads((claude_dir/'stats-cache.json').read_bytes())
    except (OSError,ValueError):pass
    default_model=settings.get('model') if isinstance(settings.get('model'),str) else None
    items=[
        {'id':'opus','label':'Opus（最新别名）'},
        {'id':'sonnet','label':'Sonnet（最新别名）'},
        {'id':'haiku','label':'Haiku（快速别名）'},
        {'id':'fable','label':'Fable（别名）'},
        {'id':'mythos','label':'Mythos（别名）'},
    ]
    if default_model and not any(m['id']==default_model for m in items):
        items.insert(0,{'id':default_model,'label':default_model+'（默认）'})
    seen={m['id'] for m in items}
    for source in (settings.get('modelSettings'),stats.get('modelUsage')):
        if isinstance(source,dict):
            for key in source.keys():
                if isinstance(key,str) and key and key not in seen:
                    seen.add(key)
                    items.append({'id':key,'label':key})
    return {'defaultModel':default_model,'defaultEffort':None,'models':items,'efforts':['low','medium','high','xhigh','max']}

def run_cli(route,ident,prompt,history_dir=None,writable=False,model=None,effort=None,slash=False):
    env=os.environ.copy()
    if history_dir is None:
        tool_args=['--allowedTools','mcp__bridge__*'] if (writable and not slash) else ['--disallowedTools','mcp__bridge__*']
        args=[str(Path.home()/'.local/bin/claude-workspace'),'--controller','connect','--profile',route['profile'],
              '--expected-device',route['device'],'--expected-root',route['cwd'],'--',*tool_args]
    else:
        # Use the original controller cwd and UUID for conversation-only turns.
        # The execution host may be serving a different project at this point.
        if history_dir.is_symlink() or not history_dir.is_dir():raise ValueError('控制端上的原会话目录已移走。')
        for key in ('WORKSPACE_BRIDGE_TOKEN','WORKSPACE_BRIDGE_BINDING'):env.pop(key,None)
        args=[str(Path.home()/'.local/bin/claude'),'--safe-mode','--tools','','--strict-mcp-config',
              '--mcp-config','{"mcpServers":{}}','--setting-sources','']
        if not slash:
            args.extend(['--disable-slash-commands',
                         '--append-system-prompt','Use this native conversation and the submitted paper excerpts to answer. Project tools are offline for this turn.'])
    if model:
        if not isinstance(model,str) or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._:/@\[\]-]{0,119}',model):
            raise ValueError('模型名称无效。')
        args.extend(['--model',model])
    if effort:
        if not isinstance(effort,str) or effort not in ('low','medium','high','xhigh','max'):
            raise ValueError('推理深度无效。')
        args.extend(['--effort',effort])
    args.extend(['--resume',ident] if ident else ['--no-session-persistence'])
    if slash:
        args.extend(['-p',prompt,'--output-format','json','--permission-mode','dontAsk'])
    else:
        args.extend(['-p','--output-format','json','--permission-mode','dontAsk'])
    child=subprocess.Popen(args,cwd=history_dir,env=env,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,start_new_session=True)
    deadline=time.monotonic()+(900 if writable else 120 if slash else 240)
    try:
        payload=b'' if slash else prompt.encode()
        while True:
            try:
                output,error=child.communicate(payload,timeout=.5)
                break
            except subprocess.TimeoutExpired:
                payload=None
                if time.monotonic()>deadline:raise ValueError('等待控制端回复超时。')
                if select.select([sys.stdin],[],[],0)[0] and not sys.stdin.buffer.read(1):
                    raise ValueError('网页已停止这次提问。')
        if child.returncode:
            details=(output+error).lower()
            if b'401' in details or b'authentication' in details:raise ValueError('控制端 Claude 登录未通过。')
            raise ValueError('控制端未完成命令，请在原终端查看会话状态。' if slash else '控制端未完成回答，请在原终端查看会话状态。')
        result=json.loads(output)
        if result.get('is_error'):
            raise ValueError(str(result.get('result') or '控制端命令执行失败。')[:220])
        if not slash and ((ident and result.get('session_id')!=ident) or not isinstance(result.get('result'),str)):
            raise ValueError('控制端未返回指定会话的回答。')
        text=result.get('result')
        return text if isinstance(text,str) else ''
    finally:
        if child.poll() is None:
            try:os.killpg(child.pid,signal.SIGTERM);child.wait(timeout=2)
            except (ProcessLookupError,subprocess.TimeoutExpired):
                try:os.killpg(child.pid,signal.SIGKILL)
                except ProcessLookupError:pass

def main():
    req=json.loads(sys.stdin.buffer.readline(600000))
    profile=req['profile'];root=req.get('cwd');action=req['action']
    if not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}',profile):raise ValueError('Bridge 配置无效。')
    manifest=json.loads((Path.home()/'.config/claude-workspace-bridge/profiles'/profile/'device.json').read_bytes())
    if manifest.get('device_id')!=req['device']:raise ValueError('Bridge 设备标识已变更。')
    active_root=req.get('activeRoot',root)
    if not isinstance(active_root,str) or not Path(active_root).is_absolute():raise ValueError('Bridge 当前工作区无效。')
    key=req.get('workspace') or (workspace_id(root) if root else '')
    if not re.fullmatch(r'[0-9a-f]{16}',key) or (root is not None and
            (not Path(root).is_absolute() or workspace_id(root)!=key)):raise ValueError('Bridge 工作区标识与原目录不一致。')
    current=workspace_id(active_root)
    if action=='models':return bridge_models()
    if action=='translate':
        if root!=active_root:raise ValueError('Bridge 当前工作区已变化。')
        return {'answer':run_cli(req,None,req['prompt'])}
    if action not in ('workspaces','list','check','history','run','slash'):raise ValueError('无效的会话操作。')
    all_groups=action=='workspaces' or (req.get('all') is True and action in ('list','check'))
    base=Path.home()/'.local/share/claude-workspace-bridge/sessions'/profile
    groups=workspace_groups(base,key,all_groups)
    ident=None if action in ('workspaces','list') else str(uuid.UUID(req['thread']))
    files=sorted(transcript_files(groups,ident),key=lambda item:(item[0],item[2].stem),reverse=True)
    roots={current:active_root}
    if root:roots[key]=root
    def route_for(group):
        return {'profile':profile,'device':req['device'],'workspace':group.name,'cwd':roots.get(group.name)}
    if action=='workspaces':
        counts=collections.Counter()
        latest={}
        for updated,group,_,_ in verified_files(files,roots):
            counts[group]+=1
            latest.setdefault(group,updated)
        ordered=sorted(counts,key=lambda group:(group.name!=current,-latest[group],group.name))
        return {'workspaces':[{'route':route_for(group),'current':group.name==current,
                               'count':counts[group],'updated':latest[group]//1_000_000} for group in ordered]}
    if action=='list':
        cursor=req.get('cursor')
        if cursor is not None:
            if all_groups or not isinstance(cursor,str):raise ValueError('请选择一个工作区后再翻页。')
            if cursor:
                mark=re.fullmatch(r'(-?\d{1,20}):('+uuid_pattern+r')',cursor,re.I)
                if not mark:raise ValueError('无效的会话分页位置。')
                before=(int(mark[1]),mark[2])
                files=(item for item in files if (item[0],item[2].stem)<before)
        records=verified_files(files,roots,titles=True)
        page_size=20 if cursor is not None else 60
        matches=list(itertools.islice(records,page_size))
        result={'sessions':[{'id':f.stem,'title':title,'updated':ts//1_000_000,'route':route_for(group),
                             'current':group.name==current} for ts,group,f,title in matches]}
        if cursor is not None:
            result['nextCursor']=f'{matches[-1][0]}:{matches[-1][2].stem}' if next(records,None) else None
        return result
    matches=list(itertools.islice(verified_files(files,roots),2))
    if len(matches)>1:raise ValueError('这个会话 ID 出现在多个工作区，请选择列表中的记录或指定原目录。')
    if not matches:raise ValueError('这个会话 ID 不在所选设备或工作区的历史记录中。')
    _,group,f,_=matches[0]
    route=route_for(group)
    state={**running(ident,group),'route':route,'current':group.name==current}
    if action=='check':return state
    if action=='history':return {'messages':tail_messages(f,ident,req.get('limit',32)),**state}
    if state['live']:raise ValueError('原终端正在使用这条会话。可复制问题到原终端，或退出原终端后在这里续聊。')
    if action=='slash':
        cmd=str(req.get('prompt') or '').strip()
        if not cmd.startswith('/') or '\n' in cmd or len(cmd)>300:raise ValueError('无效的斜杠命令。')
        return {'output':run_cli(route,ident,cmd,None if state['current'] else group,model=req.get('model') or None,effort=req.get('effort') or None,slash=True)}
    writable=bool(req.get('writable'))
    if writable and not state['current']:
        raise ValueError('当前主机 Bridge 工作区已切到别的目录，无法在「可改文件」模式下操作文件。请先在主机运行 claude-workspace switch 切回原目录，或切回「只读讨论」。')
    return {'answer':run_cli(route,ident,req['prompt'],None if state['current'] else group,writable=writable,model=req.get('model') or None,effort=req.get('effort') or None)}

try:
    answer(main())
except (OSError, ValueError, KeyError, TypeError) as err:
    answer({'error':str(err)[:220] if isinstance(err,ValueError) else '无法读取绑定的控制端会话。'})
