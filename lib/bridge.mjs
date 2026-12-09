import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';

const config=path.join(os.homedir(),'.config/claude-workspace-bridge/agent');
const helper=await fs.readFile(new URL('./bridge-session.py',import.meta.url),'utf8');
const quote=s=>"'"+s.replaceAll("'","'\"'\"'")+"'";
export function bridgeWorkspace(route){
  return route.workspace || createHash('sha256').update(route.cwd).digest('hex').slice(0,16);
}
export async function bridgeRoute(){
  const [settings,workspace]=await Promise.all(['bridge.json','workspace.json'].map(async f=>JSON.parse(await fs.readFile(path.join(config,f),'utf8'))));
  if(!/^[\w-]+$/.test(settings.profile) || !settings.device_id || !path.isAbsolute(workspace.root))throw new Error('无法确定 Bridge 的设备和项目。');
  return {profile:settings.profile,device:settings.device_id,cwd:workspace.root};
}
export async function bridgeRequest(route,action,{thread,prompt,signal,all=false,cursor,limit,writable=false,model=null,effort=null}={}){
  const active=await bridgeRoute();
  if(active.profile!==route.profile || active.device!==route.device)throw new Error('当前 Bridge 设备与保存的对话不一致。');
  const invoking=action==='run' || action==='translate' || action==='slash';
  if(action==='translate' && active.cwd!==route.cwd)throw new Error('Bridge 当前工作区已变化，请再试一次。');
  const body=JSON.stringify({...route,action,thread,prompt,all,cursor,...(limit!==undefined?{limit}:{}),...(writable?{writable:true}:{}),...(model?{model}:{}),...(effort?{effort}:{}),activeRoot:active.cwd})+'\n';
  return new Promise((resolve,reject)=>{
    const child=execFile('/usr/bin/ssh',['-F',path.join(config,'ssh_config'),'-T','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ClearAllForwardings=yes','-o','ForwardAgent=no','-o','ConnectTimeout=7','claude-vps','python3 -c '+quote(helper)],
      {timeout:invoking?(writable?915000:action==='slash'?130000:255000):18000,maxBuffer:8*1024*1024,signal},(error,output)=>{
        if(error)return reject(new Error(signal?.aborted?'已停止这次提问。':'连接 Claude Workspace 控制端失败。'));
        try{const result=JSON.parse(output);if(result.error)throw new Error(result.error);resolve(result);}
        catch(e){reject(e);}
      });
    child.stdin.on('error',()=>{});
    if(invoking)child.stdin.write(body);else child.stdin.end(body);
  });
}
