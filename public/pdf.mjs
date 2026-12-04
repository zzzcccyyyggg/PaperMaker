const el = id => document.getElementById(id);
const wait = ms => new Promise(r => setTimeout(r,ms));
export function pdfPanel({api, current, report, notice}) {
  let active=0, doc=null, loaded='', page=1, render=null, drawId=0;
  const scales=[.75,1,1.25,1.5,2,2.5,3];let zoom=Number(localStorage.getItem('paper-mobile:pdf-zoom'));
  if(!scales.includes(zoom))zoom=1;
  function setZoom(value){
    zoom=value;el('pdf-scale').value=Math.round(zoom*100)+'%';
    el('pdf-smaller').disabled=zoom===scales[0];el('pdf-larger').disabled=zoom===scales.at(-1);
    localStorage.setItem('paper-mobile:pdf-zoom',String(zoom));void draw().catch(report);
  }
  el('pdf-smaller').onclick=()=>setZoom(scales[Math.max(0,scales.indexOf(zoom)-1)]);
  el('pdf-larger').onclick=()=>setZoom(scales[Math.min(scales.length-1,scales.indexOf(zoom)+1)]);
  el('pdf-fit').onclick=()=>setZoom(1);setZoom(zoom);
  async function draw() {
    if(!doc)return;
    const seq=++drawId;
    if(render){render.cancel();await render.promise.catch(()=>{});}
    if(seq!==drawId || !doc)return;
    const total=doc.numPages;
    page=Math.max(1,Math.min(total,page));
    const p=await doc.getPage(page);
    if(seq!==drawId)return;
    const canvas=el('pdf-canvas'),width=Math.max(1,canvas.parentElement.clientWidth);
    const viewport=p.getViewport({scale:zoom*width/p.getViewport({scale:1}).width});
    const ratio=Math.min(2,window.devicePixelRatio||1,Math.sqrt(8000000/(viewport.width*viewport.height)));
    canvas.width=Math.ceil(viewport.width*ratio);canvas.height=Math.ceil(viewport.height*ratio);
    canvas.style.width=viewport.width+'px';canvas.style.height='auto';
    el('pdf-page').textContent=page+' / '+total;
    el('pdf-prev').disabled=page<=1;el('pdf-next').disabled=page>=total;
    render=p.render({canvasContext:canvas.getContext('2d'),viewport,transform:ratio===1?null:[ratio,0,0,ratio,0,0]});
    try {await render.promise;} catch(e){if(e.name!=='RenderingCancelledException')throw e;}
  }
  async function open(force=false) {
    const seq=++active,c=current(), base='/api/projects/'+encodeURIComponent(c.projectId);
    const qs='?document='+encodeURIComponent(c.document);
    el('pdf-build').disabled=true;
    try {
      let result=await api(base+'/manuscript'+qs,force?{}:undefined);
      const until=Date.now()+180000;
      while(['building','queued','pending','idle'].includes(result.build.status) && Date.now()<until && seq===active) {
        notice('正在服务器上排版…');await wait(900);result=await api(base+'/manuscript'+qs);
      }
      if(seq!==active)return;
      const build=result.build;
      if(!build.key)throw new Error(build.error || build.errors?.join?.('\n') || '编译尚未生成 PDF，请在工作台查看编译日志。');
      const url=base+'/manuscript.pdf?key='+encodeURIComponent(build.key);
      el('pdf-link').href=url;
      if(build.status==='failed')report(new Error(build.error || '最新编译失败，当前显示上一版 PDF。'));else notice('');
      if(url!==loaded) {
        const pdfjs=await import('/mobile/vendor/pdf/pdf.mjs');
        pdfjs.GlobalWorkerOptions.workerSrc='/mobile/vendor/pdf/pdf.worker.mjs';
        const resource='/mobile/vendor/pdf/';
        const next=await pdfjs.getDocument({url,cMapUrl:resource+'cmaps/',cMapPacked:true,standardFontDataUrl:resource+'standard_fonts/',wasmUrl:resource+'wasm/'}).promise;
        if(seq!==active){await next.loadingTask.destroy();return;}
        render?.cancel();const old=doc;doc=next;loaded=url;page=1;if(old)await old.loadingTask.destroy();
      }
      const spot=await api(base+'/manuscript/source/place?'+new URLSearchParams({
        key:build.key,file:c.file,start:String(c.entry.line-1),end:String(c.entry.endLine),near:String(page-1)
      })).catch(()=>null);
      if(seq!==active)return;
      if(spot?.place)page=spot.place.page+1;
      await draw();
    } finally {if(seq===active)el('pdf-build').disabled=false;}
  }
  el('pdf-prev').onclick=()=>{if(page>1){page--;void draw().catch(report);}};
  el('pdf-next').onclick=()=>{if(doc&&page<doc.numPages){page++;void draw().catch(report);}};
  el('pdf-build').onclick=()=>void open(true).catch(report);
  let resize;
  window.addEventListener('resize',()=>{clearTimeout(resize);resize=setTimeout(()=>{if(!el('pane-pdf').hidden)void draw().catch(report);},180);});
  return {open,stop(){active++;drawId++;render?.cancel();el('pdf-build').disabled=false;},reset(){
    this.stop();const old=doc;doc=null;loaded='';page=1;if(old)void old.loadingTask.destroy().catch(report);el('pdf-page').textContent='';el('pdf-link').removeAttribute('href');
    el('pdf-canvas').width=1;el('pdf-canvas').height=1;
  }};
}
