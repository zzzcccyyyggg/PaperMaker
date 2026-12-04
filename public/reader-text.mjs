import { proseUnits, escapeProse, sourceTextNodes } from './latex.mjs';

const slotPattern = /⟦([1-9]\d*)⟧/gu;
export const other = lang => lang === 'en' ? 'zh' : 'en';
export function language(text) {
  const han = (text.match(/\p{Script=Han}/gu) || []).length;
  const latin = (text.match(/[a-z]/gi) || []).length;
  return han && (han * 3 >= latin || /[。！？；]/u.test(text)) ? 'zh' : 'en';
}

export function templateOf(raw) {
  const slots = [];
  const protect = value => {slots.push(value);return '⟦'+slots.length+'⟧';};
  function walk(text,depth) {
    if(depth>48)return protect(text);
    let out='';
    for(const u of proseUnits(text)) {
      const value=text.slice(u.start,u.end);
      if(u.kind==='text')out+=value.replace(slotPattern, token=>protect(token));
      else if(u.kind==='format')out+=protect(text.slice(u.start,u.arg.start+1))+walk(text.slice(u.arg.start+1,u.arg.end-1),depth+1)+protect('}');
      else out+=protect(value);
    }
    return out;
  }
  const text=walk(raw,0);
  return {text,slots,lang:language(text.replace(slotPattern,''))};
}
export function translatedTex(text,slots) {
  const parts=[];let last=0,i=0;
  for(const hit of text.matchAll(slotPattern)) {
    if(Number(hit[1])!==i+1 || i>=slots.length)throw Error('请按原顺序保留公式和引用的编号标记。');
    parts.push(escapeProse(text.slice(last,hit.index)),slots[i++]);last=hit.index+hit[0].length;
  }
  if(i!==slots.length)throw Error('请保留全部公式和引用标记，再应用译文。');
  parts.push(escapeProse(text.slice(last)));
  return parts.join('');
}
const abbreviation=/\b(?:figs?|eqs?|refs?|sec|e\.g|i\.e|et al|dr|prof|vs|no)\.$/i;
export function sentences(raw) {
  let shadow='', map=[0];
  for(const u of proseUnits(raw)) {
    if(u.kind==='text'){
      shadow+=raw.slice(u.start,u.end).replace(/\s/g,' ');
      for(let i=u.start+1;i<=u.end;i++)map.push(i);
    }else{shadow+='X';map.push(u.end);}
  }
  const breaks=[];
  if(typeof Intl.Segmenter==='function'){
    for(const x of new Intl.Segmenter(language(shadow),{granularity:'sentence'}).segment(shadow))
      if(!abbreviation.test(x.segment.trim()))breaks.push(x.index+x.segment.length);
  }else{
    for(const hit of shadow.matchAll(/[。！？]+|[.!?]+(?=\s|$)/gu))if(!abbreviation.test(shadow.slice(0,hit.index+hit[0].length)))breaks.push(hit.index+hit[0].length);
  }
  if(breaks.at(-1)!==shadow.length)breaks.push(shadow.length);
  let start=0;const result=[];
  for(const end of breaks){
    let a=map[start],b=map[end];start=end;
    while(a<b && /\s/.test(raw[a]))a++;
    while(b>a && /\s/.test(raw[b-1]))b--;
    if(a<b){const source=raw.slice(a,b);result.push({start:a,end:b,raw:source,...templateOf(source)});}
  }
  return result;
}

// Rebuild the source offset for typeset quotes and TeX dashes in a visible text node.
export function sourcePoint(node, position) {
  const item=sourceTextNodes.get(node);
  if(!item)return null;
  if(item.raw.length===node.data.length)return item.start+position;
  let source=0,visible=0;
  while(visible<position && source<item.raw.length){
    const token=/^(?:---|--|\x60\x60|'')/.exec(item.raw.slice(source));
    source+=token?token[0].length:1;visible++;
  }
  return item.start+source;
}
export function visibleText(root, includeTranslations=false) {
  const nodes=[],walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);
  let text='',n;
  while((n=walker.nextNode())){
    const owner=n.parentElement;
    if(owner?.closest('details:not([open])') && !owner.closest('summary'))continue;
    if(owner?.closest('.katex-mathml,[hidden],.reading-note-tag,.bi-status,.bi-source') || (!includeTranslations && owner?.closest('.bi-translated')))continue;
    nodes.push({node:n,start:text.length,end:text.length+n.length});text+=n.data;
  }
  return {text,nodes};
}
export function selectionSlice(model,range) {
  let start=null,end=0;
  for(const {node,start:at} of model.nodes){
    if(!range.intersectsNode(node))continue;
    const a=range.startContainer===node?range.startOffset:0,b=range.endContainer===node?range.endOffset:node.length;
    if(b<=a)continue;
    if(start===null)start=at+a;end=at+b;
  }
  if(start===null)return null;
  while(start<end && /\s/.test(model.text[start]))start++;
  while(end>start && /\s/.test(model.text[end-1]))end--;
  return start<end?{start,end}:null;
}
export function locateExcerpt(text,anchor) {
  const occurrences=[];
  for(let at=text.indexOf(anchor.exact);at>=0;at=text.indexOf(anchor.exact,at+1)){
    let score=0;
    for(let j=1;j<=anchor.before.length && text[at-j]===anchor.before.at(-j);j++)score++;
    const end=at+anchor.exact.length;
    for(let j=0;j<anchor.after.length && text[end+j]===anchor.after[j];j++)score++;
    occurrences.push({at,score});
  }
  occurrences.sort((a,b)=>b.score-a.score || Math.abs(a.at-anchor.offset)-Math.abs(b.at-anchor.offset));
  if(!occurrences.length || (occurrences.length>1 && occurrences[0].score===occurrences[1].score && occurrences[0].at!==anchor.offset))return null;
  return occurrences[0];
}
