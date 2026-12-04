const el=id=>document.getElementById(id);
function element(tag,text,className){
  const node=document.createElement(tag);
  if(text!==undefined)node.textContent=text;
  if(className)node.className=className;
  return node;
}
function button(label,fn,style='button button-outline'){
  const node=element('button',label,style);node.type='button';node.onclick=fn;return node;
}
const titles={reference:'文献',repo:'代码仓库',experiment:'实验'};
const searchHints={reference:'搜索文献、作者或引用键',repo:'搜索仓库名或路径',experiment:'搜索实验名、状态或结果'};
const simplify=text=>(text || '').replace(/[{}]/g,'');

export function researchPanel({api,project,terminal,report}){
  let data=null,kind='reference',selected=null,projectId=null,request=0,submit=null;
  const search=el('shelf-search'),detail=el('shelf-detail'),list=el('shelf-list'),dialog=el('shelf-dialog');
  const base=()=>'/api/mobile/projects/'+encodeURIComponent(project().id)+'/research';
  const getItem=id=>data.items.find(x=>x.id===id);
  const getRef=id=>data.references.find(x=>x.id===id);
  const refsFor=id=>data.citations.filter(x=>x.item===id);
  const forRef=id=>data.citations.filter(x=>x.ref===id).map(x=>getItem(x.item)).filter(Boolean);
  const versions=id=>data.versions.filter(x=>x.experiment===id);
  const run=fn=>()=>Promise.resolve().then(fn).catch(report);
  function jump(type,id){
    kind=type;selected=id;search.value='';render();el('pane-research').scrollIntoView({block:'start'});
  }
  function links(parent,label,entries){
    if(!entries.length)return;
    const section=element('section',undefined,'linked-items');section.append(element('h3',label));
    for(const [name,fn] of entries)section.append(fn?button(name,fn,'shelf-chip'):element('span',name,'shelf-chip'));
    parent.append(section);
  }
  function renderDetail(){
    const obj=kind==='reference'?getRef(selected):getItem(selected);
    if(!obj){selected=null;detail.hidden=true;return;}
    detail.hidden=false;detail.replaceChildren();
    detail.append(button('‹ 返回列表',()=>{selected=null;render();},'button button-quiet'),element('h2',simplify(obj.title || obj.name)));
    const actions=element('div',undefined,'button-group');
    if(kind==='reference'){
      detail.append(element('p',[simplify(obj.author),obj.year,obj.key].filter(Boolean).join(' · '),'shelf-meta'));
      if(obj.pdf){
        const a=element('a','打开文献 PDF','button button-outline');a.href='/api/projects/'+encodeURIComponent(projectId)+'/library/pdfs/'+encodeURIComponent(obj.pdf);
        a.target='_blank';a.rel='noopener';actions.append(a);
      }
      if(obj.doi && /^10\.\d{4,9}\/\S+$/i.test(obj.doi)){
        const a=element('a',obj.doi);a.href='https://doi.org/'+obj.doi;a.target='_blank';a.rel='noopener noreferrer';detail.append(a);
      }
      const related=forRef(obj.id);
      for(const type of ['repo','experiment'])links(detail,'关联'+titles[type],related.filter(x=>x.kind===type).map(x=>[x.name,()=>jump(type,x.id)]));
      actions.append(button('关联资料',()=>linkReference(obj)));
      if(!related.length)detail.append(element('p','这条文献还没有关联仓库或实验。','shelf-meta'));
    }else{
      detail.append(element('p',kind==='repo'?obj.path || obj.url:obj.phase,'shelf-meta'));
      if(obj.notes)detail.append(element('p',obj.notes,'shelf-notes'));
      links(detail,'关联文献',refsFor(obj.id).map(c=>{
        const r=getRef(c.ref);return [r?simplify(r.title):simplify(c.label)+'（引用已移除）',r?()=>jump('reference',r.id):null];
      }));
      if(kind==='repo'){
        links(detail,'关联实验',data.versions.filter(v=>v.repo===obj.id).map(v=>[getItem(v.experiment).name+' · '+v.revision.slice(0,10),()=>jump('experiment',v.experiment)]));
        if(obj.path)actions.append(button('打开终端',run(()=>terminal(obj.id)),'button button-primary'));
        if(obj.url){const a=element('a','仓库网页','button button-outline');a.href=obj.url;a.rel='noopener noreferrer';a.target='_blank';actions.append(a);}
      }else{
        links(detail,'仓库与提交',versions(obj.id).map(v=>[getItem(v.repo).name+' · '+v.revision,()=>jump('repo',v.repo)]));
      }
      actions.append(button('编辑',()=>editItem(kind,obj)),button('移除',run(async()=>{
        if(!confirm('从资料库移除“'+obj.name+'”及其关联？服务器上的文件会保留。'))return;
        await api(base()+'/remove',{id:obj.id,updated:obj.updated});selected=null;await refresh();
      }),'button button-quiet'));
    }
    detail.append(actions);
  }
  function render(){
    if(!data)return;
    for(const b of document.querySelectorAll('[data-shelf]'))b.setAttribute('aria-pressed',String(b.dataset.shelf===kind));
    const add=el('shelf-add');add.hidden=kind==='reference';add.textContent=kind==='repo'?'登记仓库':'记录实验';
    search.placeholder=searchHints[kind];renderDetail();
    list.hidden=Boolean(selected);el('shelf-search').parentNode.hidden=Boolean(selected);list.replaceChildren();
    if(selected)return;
    const q=search.value.trim().toLocaleLowerCase();
    const records=(kind==='reference'?data.references:data.items.filter(i=>i.kind===kind)).filter(obj=>
      [obj.name,obj.title,obj.key,obj.author,obj.year,obj.path,obj.url,obj.phase,obj.notes].filter(Boolean).join(' ').toLocaleLowerCase().includes(q));
    const rows=document.createDocumentFragment();
    for(const obj of records){
      const row=button('',()=>jump(kind,obj.id),'shelf-row');
      row.append(element('strong',simplify(obj.title || obj.name)));
      const summary=kind==='reference'?[obj.key,obj.year,forRef(obj.id).length+' 项关联']:kind==='repo'?[obj.path || obj.url]:[obj.phase,versions(obj.id).length+' 个仓库',refsFor(obj.id).length+' 篇文献'];
      row.append(element('small',summary.filter(Boolean).join(' · ')));rows.append(row);
    }
    if(!records.length)rows.append(element('p',q?'没有匹配的资料。':kind==='reference'?'这篇论文还没有 BibTeX 文献。':kind==='repo'?'登记服务器上的 Git 仓库，再关联文献和实验。':'记录实验结果，并选定对应的代码版本和文献。','shelf-meta'));
    list.append(rows);
  }
  async function refresh(){
    const id=project().id,version=++request;
    const result=await api(base());if(version!==request || project()?.id!==id)return;
    if(projectId!==id){selected=null;kind='reference';search.value='';}
    projectId=id;data=result;render();
  }
  function form(title){
    el('shelf-form-title').textContent=title;el('shelf-form-error').textContent='';el('shelf-fields').replaceChildren();dialog.showModal();
    return el('shelf-fields');
  }
  function field(parent,label,tag,value='',required=false){
    const wrapper=element('label',label,'field'),input=document.createElement(tag);input.value=value;input.required=required;
    if(tag==='textarea')input.rows=4;
    wrapper.append(input);parent.append(wrapper);return input;
  }
  function checklist(parent,title,options,checked,withCommit=false){
    const wrap=element('details',undefined,'relation-picker'),summary=element('summary'),box=element('div',undefined,'relation-options');
    wrap.append(summary);parent.append(wrap);
    const query=element('input');query.type='search';query.placeholder='筛选'+title;query.setAttribute('aria-label',query.placeholder);
    const rows=options.map(o=>{
      const row=element('div'),label=element('label'),input=document.createElement('input');input.type='checkbox';input.value=o.id;input.checked=checked.has(o.id);
      label.append(input,element('span',o.label));row.append(label);box.append(row);
      let commit;
      if(withCommit){
        commit=element('input');commit.type='text';commit.placeholder=o.local?'留空使用当前 HEAD':'填写完整 Git 提交号';commit.setAttribute('aria-label',o.label+' 的 Git 提交号');
        commit.value=checked.get(o.id)||'';commit.hidden=!input.checked;row.append(commit);
      }
      return {row,label:o.label.toLocaleLowerCase(),input,commit};
    });
    const count=()=>{summary.textContent=title+'（已选 '+rows.filter(x=>x.input.checked).length+'）';};
    for(const r of rows)r.input.onchange=()=>{if(r.commit)r.commit.hidden=!r.input.checked;count();};
    query.oninput=()=>{for(const r of rows)r.row.hidden=!r.label.includes(query.value.toLocaleLowerCase());};
    if(rows.length>5)wrap.append(query);
    wrap.append(box);if(!rows.length)box.append(element('p','暂无可选条目。','shelf-meta'));count();
    return ()=>rows.filter(r=>r.input.checked).map(r=>withCommit?{repo:r.input.value,revision:r.commit.value.trim()}:r.input.value);
  }
  function editItem(type,obj=null){
    const parent=form((obj?'编辑':'新增')+titles[type]);
    const name=field(parent,'名称','input',obj?.name || '',type!=='repo');name.maxLength=160;
    let location,url,phase,selectedVersions;
    if(type==='repo'){
      location=field(parent,'服务器上的 Git 仓库','input',obj?.path || '');location.placeholder='~/projects/my-repo';location.autocapitalize='off';
      url=field(parent,'仓库网页','input',obj?.url || '');url.type='url';url.placeholder='https://…';url.autocapitalize='off';
    }else{
      phase=field(parent,'实验状态','select');for(const s of ['计划中','进行中','已完成'])phase.add(new Option(s,s));phase.value=obj?.phase || '计划中';
      selectedVersions=checklist(parent,'关联仓库与版本',data.items.filter(i=>i.kind==='repo').map(i=>({id:i.id,label:i.name,local:!!i.path})),new Map(versions(obj?.id).map(l=>[l.repo,l.revision])),true);
    }
    const notes=field(parent,type==='repo'?'仓库说明':'实验方法、结果与记录位置','textarea',obj?.notes || '');notes.maxLength=20000;
    const previously=refsFor(obj?.id),choices=data.references.map(r=>({id:r.id,label:r.key+' · '+simplify(r.title)}));
    for(const c of previously)if(!getRef(c.ref))choices.push({id:c.ref,label:simplify(c.label)+'（引用已移除）'});
    const refs=checklist(parent,'关联文献',choices,new Set(previously.map(c=>c.ref)));
    const path=base(),requestId=crypto.randomUUID();
    submit=async()=>{
      const result=await api(path+'/save',{id:obj?.id,requestId,updated:obj?.updated,kind:type,name:name.value,path:location?.value,
        url:url?.value,notes:notes.value,phase:phase?.value,references:refs(),versions:selectedVersions?.() || []});
      kind=type;selected=result.id;
    };
  }
  function linkReference(ref){
    const parent=form('关联文献资料');parent.append(element('p',simplify(ref.title)));
    const old=forRef(ref.id).map(i=>i.id);
    const choices=['repo','experiment'].map(type=>checklist(parent,titles[type],data.items.filter(i=>i.kind===type).map(x=>({id:x.id,label:x.name})),new Set(old)));
    const path=base();submit=()=>api(path+'/reference',{ref:ref.id,base:old,items:choices.flatMap(get=>get())});
  }
  for(const b of document.querySelectorAll('[data-shelf]'))b.onclick=()=>{kind=b.dataset.shelf;selected=null;search.value='';render();};
  search.oninput=render;el('shelf-add').onclick=()=>editItem(kind);
  el('shelf-cancel').onclick=()=>dialog.close();
  el('shelf-form').onsubmit=async e=>{
    e.preventDefault();el('shelf-submit').disabled=true;
    try{await submit();dialog.close();await refresh();}
    catch(err){if(dialog.open)el('shelf-form-error').textContent=err.message;else report(err);}
    finally{el('shelf-submit').disabled=false;}
  };
  return {open:refresh,reference(key){const ref=data?.references.find(r=>r.key===key);if(ref)jump('reference',ref.id);},
    reset(){++request;data=null;projectId=null;selected=null;list.replaceChildren();detail.hidden=true;if(dialog.open)dialog.close();}};
}
