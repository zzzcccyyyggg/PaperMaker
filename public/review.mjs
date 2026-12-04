const labels = { preparing:'准备工作区', idle:'等待助手', queued:'已排队', running:'正在改稿', waiting_input:'需要回复',
  building:'正在排版', reviewing:'等待审阅', interrupted:'已暂停', failed:'未完成', uncertain:'请查看会话状态' };

export function wordDiff(before, after) {
  const a = String(before ?? '').match(/\\[A-Za-z@]+|\p{Script=Han}|[A-Za-z0-9_]+|\s+|[^\s]/gu) || [];
  const b = String(after ?? '').match(/\\[A-Za-z@]+|\p{Script=Han}|[A-Za-z0-9_]+|\s+|[^\s]/gu) || [];
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const ma = a.slice(head, a.length - tail), mb = b.slice(head, b.length - tail);
  const ops = [];
  const push = (type, text) => {
    if (!text) return;
    if (ops.length && ops.at(-1).type === type) ops.at(-1).text += text;
    else ops.push({ type, text });
  };
  if (head) push('same', a.slice(0, head).join(''));
  if (!ma.length && !mb.length) {
    // identical
  } else if (!ma.length) {
    push('ins', mb.join(''));
  } else if (!mb.length) {
    push('del', ma.join(''));
  } else if (ma.length * mb.length > 250000) {
    push('del', ma.join(''));
    push('ins', mb.join(''));
  } else {
    const m = ma.length, n = mb.length, cols = n + 1;
    const dp = new Uint32Array((m + 1) * cols);
    for (let i = m - 1; i >= 0; i--) {
      const row = i * cols, nextRow = (i + 1) * cols;
      for (let j = n - 1; j >= 0; j--) {
        dp[row + j] = ma[i] === mb[j] ? dp[nextRow + j + 1] + 1 : Math.max(dp[nextRow + j], dp[row + j + 1]);
      }
    }
    let i = 0, j = 0;
    while (i < m && j < n) {
      if (ma[i] === mb[j]) { push('same', ma[i]); i++; j++; }
      else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) { push('del', ma[i]); i++; }
      else { push('ins', mb[j]); j++; }
    }
    while (i < m) push('del', ma[i++]);
    while (j < n) push('ins', mb[j++]);
  }
  if (tail) push('same', a.slice(a.length - tail).join(''));
  return ops;
}
const button = (text, fn) => {
  const el = document.createElement('button');
  el.type = 'button'; el.className = 'button button-outline'; el.textContent = text;
  el.onclick = fn; return el;
};
function text(parent, tag, value) {
  const el = document.createElement(tag); el.textContent = value; parent.append(el); return el;
}
export function reviewPanel({api, project, current, onApplied, onDraft, notice, report}) {
  const host = document.getElementById('tasks');
  const revisions = document.getElementById('agy-revision');
  let generation = 0, timer, tasks = [], chosen = null, agyRunning = false;
  const prefix = p => '/review/' + encodeURIComponent(p) + '/';
  const mobile = p => '/api/mobile/projects/'+encodeURIComponent(p);
  const taskUrl = t => prefix(t.projectId) + 'api/tasks/' + encodeURIComponent(t.name);
  function stop() { clearTimeout(timer); generation++; }
  function watch() {
    clearTimeout(timer);
    if (!document.getElementById('pane-edit').hidden && (agyRunning || tasks.some(t=>!t.delivery && ['preparing','running','queued','building','idle'].includes(t.status)))) {
      timer=setTimeout(()=>refresh().catch(report), 2500);
    }
  }
  async function refresh() {
    const seq=++generation, p=project();
    if (!p) return;
    const target=current(),query=new URLSearchParams({file:target.file,revision:target.revision,start:target.entry.start});
    const [snapshot,{proposal}]=await Promise.all([api('/api/state'),api(mobile(p)+'/agy-revision?'+query)]);
    if (seq!==generation || p!==project()) return;
    drawProposal(target,proposal);
    tasks=snapshot.tasks.filter(t=>t.projectId===p && !t.archived && !t.delivery)
      .sort((a,b)=>b.createdAt-a.createdAt).slice(0,12);
    await draw(seq);
    if (seq===generation) watch();
  }
  function drawProposal(target,job) {
    revisions.replaceChildren();agyRunning=job?.status==='running';
    if(!job)return;
    const card=document.createElement('section');revisions.append(card);
    text(card,'strong','AGY 段落改稿');text(card,'p',job.prompt);
    if(agyRunning){
      text(card,'p','正在生成，可返回阅读。');
      card.append(button('停止生成',()=>api(mobile(target.projectId)+'/turns/'+job.id+'/stop',{}).then(refresh).catch(report)));
    }else if(job.status==='done' && job.answer){
      const fenced=/^\s*\x60\x60\x60(?:latex|tex)?\s*\n([\s\S]*?)\n\x60\x60\x60\s*$/i.exec(job.answer);
      const proposal=fenced?fenced[1]:job.answer;
      const ops=wordDiff(target.entry.raw,proposal);
      const delCount=ops.filter(o=>o.type==='del' && o.text.trim()).length;
      const insCount=ops.filter(o=>o.type==='ins' && o.text.trim()).length;
      const diffBox=document.createElement('div');diffBox.className='revision-proposal revision-diff';diffBox.dir='auto';
      for(const op of ops){
        if(op.type==='same')diffBox.append(document.createTextNode(op.text));
        else text(diffBox,op.type,op.text);
      }
      const rawBox=document.createElement('p');rawBox.className='revision-proposal';rawBox.dir='auto';rawBox.textContent=proposal;rawBox.hidden=true;
      const summary=document.createElement('div');summary.className='revision-diff-bar';
      const meta=text(summary,'small',delCount || insCount ? '删 '+delCount+' 处 · 增 '+insCount+' 处' : '建议内容与原段相同');
      meta.className='shelf-meta';
      let showRaw=false;
      const modeBtn=button('查看完整源码',()=>{
        showRaw=!showRaw;
        diffBox.hidden=showRaw;rawBox.hidden=!showRaw;
        modeBtn.textContent=showRaw?'查看词级差异':'查看完整源码';
      });
      modeBtn.className='button button-quiet';
      summary.append(modeBtn);
      card.append(summary,diffBox,rawBox);
      const apply=button('放入本段草稿',()=>{
        try{onDraft(target,proposal);apply.disabled=true;apply.textContent='已放入草稿';notice('可继续编辑，或点「保存本段」写回论文。');}
        catch(e){report(e);}
      });
      card.append(apply);
    }else text(card,'p',job.error || '改稿已停止。');
  }
  async function draw(seq) {
    const result=document.createDocumentFragment();
    for (const t of tasks) {
      const card=document.createElement('section');
      text(card,'strong',t.title); text(card,'p',labels[t.status] || t.status);
      if (t.error) text(card,'p',t.error);
      const native=document.createElement('a');
      native.className='button button-quiet'; native.href=prefix(t.projectId)+'?task='+encodeURIComponent(t.name)+'&lang=zh-CN';
      native.textContent='打开完整 PDF 审阅'; card.append(native);
      if (t.review?.round && !t.delivery) {
        if (chosen===t.id || (!chosen && tasks[0]?.id===t.id)) {
          try { await details(t,card,seq); } catch(e){ text(card,'p',e.message); }
        } else card.append(button('查看差异',()=>{chosen=t.id;void refresh().catch(report);}));
      }
      if (seq!==generation) return;
      result.append(card);
    }
    host.replaceChildren(result);
  }
  async function details(t,card,seq) {
    const base=taskUrl(t);
    const state=await api(base+'/state');
    if (!state.round || seq!==generation) return;
    const round=await api(base+'/rounds/'+state.round);
    const decisions=state.decisions || {};
    for (const u of round.units || []) {
      const block=document.createElement('div'); block.className='review-unit';
      text(block,'strong',u.file);
      if (u.old_text) text(text(block,'p',''),'del',u.old_text);
      if (u.new_text) text(text(block,'p',''),'ins',u.new_text);
      const stateText={accepted:'已采纳',accept:'已采纳',rejected:'已保留原文',reject:'已保留原文',pending:'待决定'};
      text(block,'small',stateText[decisions[u.id]] || '待决定');
      const controls=document.createElement('div');controls.className='button-group';
      for (const [action,label] of [['accept','采纳'],['reject','保留原文']]) {
        const control=button(label,async()=>{
          for (const b of controls.children) b.disabled=true;
          try {
            await api(base+'/decide', {id:crypto.randomUUID(),round:state.round,action,changes:[u.id]}, {'X-Review-Token':state.csrf});
            await refresh();
          } catch(e) {report(e); for(const b of controls.children)b.disabled=false;}
        });
        controls.append(control);
      }
      block.append(controls);card.append(block);
    }
    const votes=(round.units || []).map(u=>decisions[u.id]);
    const apply=button('将已采纳的修改写回论文', async()=>{
      apply.disabled=true;
      try {
        const result=await api('/api/tasks/'+encodeURIComponent(t.id)+'/apply',{mode:'workspace'});
        if (!result.delivery || result.delivery.pending) throw new Error('需要处理合并差异，请打开完整 PDF 审阅。');
        await onApplied(); notice('已写回论文。'); await refresh();
      } catch(e) {report(e);apply.disabled=false;}
    });
    apply.className='button button-primary';
    apply.disabled=!votes.length || votes.some(v=>!v || v==='pending') || !votes.some(v=>v==='accepted'||v==='accept');
    card.append(apply);
  }
  async function submit() {
    const { projectId, document:main, file, entry, revision, evidence, selected }=current();
    const source=await api('/api/projects/'+encodeURIComponent(projectId)+'/manuscript/source?file='+encodeURIComponent(file));
    if (source.revision!==revision) throw new Error('原稿已更新，请刷新后再提交改稿。');
    const req=document.getElementById('instruction');
    const instruction=req.value.trim() || '精简这段的表达，保留术语、数字、公式和引用。';
    const taskId=crypto.randomUUID();
    if(document.getElementById('edit-agent').value==='agy'){
      const body={id:taskId,agent:'agy',purpose:'revision',file,revision,start:entry.start,end:entry.end,prompt:instruction,evidence:evidence || ''};
      try{await api(mobile(projectId)+'/turns',body);}catch(e){if(!(e instanceof TypeError))throw e;await api(mobile(projectId)+'/turns',body);}
      if(projectId===project()){if(req.value.trim()===instruction)req.value='';await refresh();notice('AGY 已收到改稿要求。');}
      return;
    }
    const input={id:taskId, projectId, document:main, agent:document.getElementById('edit-agent').value,
      permissions:'workspace', title:instruction.slice(0,80),
      instructions:['请在任务副本中编辑下列论文段落。只修改指定选段，保留其余原稿。作者将在 PDF 中逐处审阅后应用。',
        '目标文件 '+file+'，第 '+entry.line+'–'+entry.endLine+' 行。', '作者要求\n'+instruction,
        '原段落\n'+entry.raw,selected?'作者选中的句子\n'+selected:'',evidence?'参考材料\n'+evidence:''].filter(Boolean).join('\n\n')};
    let task;
    try { task=await api('/api/tasks',input); }
    catch(e) {
      // A lost response may follow an accepted task. Re-use the idempotent request ID.
      if (!(e instanceof TypeError)) throw e;
      task=await api('/api/tasks',input);
    }
    if (projectId!==project()) return;
    chosen=task.id; req.value='';notice('已提交改稿。你可以继续阅读，稍后回来审阅。');
    await refresh();
  }
  return {refresh,stop,submit,reset(){ stop();tasks=[];chosen=null;agyRunning=false;host.replaceChildren();revisions.replaceChildren(); }};
}
