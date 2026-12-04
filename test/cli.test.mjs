import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Assistants } from '../lib/assistants.mjs';

test('the Claude print adapter sends selected context over stdin and returns the native session id', async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'paper-mobile-cli-'));
  const cli=path.join(dir,'fixture.cjs'), old=process.env.PAPILOT_CLAUDE_BIN;
  await fs.writeFile(cli,[
    '#!/usr/bin/env node', "const fs=require('node:fs');", 'const args=process.argv.slice(2);',
    "if(!args.includes('-p') || args[args.indexOf('--tools')+1]!=='' || args[args.indexOf('--permission-mode')+1]!=='dontAsk') process.exit(2);",
    "const result=fs.readFileSync(0,'utf8');",
    "console.log(JSON.stringify({result,session_id:args[args.indexOf('--session-id')+1]}));",
  ].join('\n'),{mode:0o700});
  process.env.PAPILOT_CLAUDE_BIN=cli;
  const assistants=new Assistants();let thread;
  t.after(async()=>{assistants.close();if(old===undefined)delete process.env.PAPILOT_CLAUDE_BIN;else process.env.PAPILOT_CLAUDE_BIN=old;await fs.rm(dir,{recursive:true,force:true});});
  const result=await assistants.run({path:dir},{agent:'claude'},'Read the neutral sample.',new AbortController().signal,id=>{thread=id;});
  assert.equal(result,'Read the neutral sample.');assert.match(thread,/^[a-f0-9-]{36}$/);
});
