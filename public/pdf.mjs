const el = id => document.getElementById(id);
const wait = ms => new Promise(r => setTimeout(r, ms));

export function extractLatexErrors(logText, maxLines = 60) {
  const lines = String(logText || '').replace(/\r\n?/g, '\n').split('\n');
  const picked = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^(?:!|LaTeX Error:|Package .+ Error:|.+:\d+: )/.test(line.trim())) {
      const slice = lines.slice(i, Math.min(lines.length, i + 4));
      picked.push(...slice, '');
      i += slice.length - 1;
      if (picked.length >= maxLines) break;
    }
  }
  if (picked.length) return picked.slice(0, maxLines).join('\n').trim();
  return lines.slice(-Math.min(40, lines.length)).join('\n').trim();
}

export function pdfPanel({ api, current, report, notice, onLocate, onAskError }) {
  let active = 0, doc = null, loaded = '', buildKey = '', page = 1, render = null, drawId = 0;
  let syncMode = false, lastLogSummary = '', lastTap = 0;
  const scales = [0.75, 1, 1.25, 1.5, 2, 2.5, 3];
  let zoom = Number(localStorage.getItem('paper-mobile:pdf-zoom'));
  if (!Number.isFinite(zoom) || zoom < 0.75 || zoom > 3) zoom = 1;

  function setSyncMode(on) {
    syncMode = Boolean(on);
    const btn = el('pdf-sync-mode');
    if (btn) btn.setAttribute('aria-pressed', String(syncMode));
    el('pdf-canvas').classList.toggle('is-sync-mode', syncMode);
    if (syncMode) notice('点击 PDF 正文任意位置可跳回对应 .tex 源码段落。');
  }

  function setZoom(value) {
    zoom = Math.round(Math.min(3, Math.max(0.75, value)) * 100) / 100;
    el('pdf-scale').value = Math.round(zoom * 100) + '%';
    el('pdf-smaller').disabled = zoom <= scales[0];
    el('pdf-larger').disabled = zoom >= scales.at(-1);
    localStorage.setItem('paper-mobile:pdf-zoom', String(zoom));
    void draw().catch(report);
  }

  function stepZoom(dir) {
    if (dir < 0) {
      const lower = [...scales].reverse().find(s => s < zoom - 0.01) ?? scales[0];
      setZoom(lower);
    } else {
      const higher = scales.find(s => s > zoom + 0.01) ?? scales.at(-1);
      setZoom(higher);
    }
  }

  el('pdf-smaller').onclick = () => stepZoom(-1);
  el('pdf-larger').onclick = () => stepZoom(1);
  el('pdf-fit').onclick = () => setZoom(1);
  setZoom(zoom);

  function updatePageControls(total) {
    el('pdf-page').textContent = page + ' / ' + total;
    el('pdf-prev').disabled = page <= 1;
    el('pdf-next').disabled = page >= total;
    const slider = el('pdf-slider'), input = el('pdf-jump-input');
    if (slider) { slider.max = String(total); slider.value = String(page); }
    if (input) { input.max = String(total); input.value = String(page); }
  }

  async function draw() {
    if (!doc) return;
    const seq = ++drawId;
    if (render) { render.cancel(); await render.promise.catch(() => {}); }
    if (seq !== drawId || !doc) return;
    const total = doc.numPages;
    page = Math.max(1, Math.min(total, page));
    const p = await doc.getPage(page);
    if (seq !== drawId) return;
    const canvas = el('pdf-canvas'), width = Math.max(1, canvas.parentElement.clientWidth);
    const viewport = p.getViewport({ scale: zoom * width / p.getViewport({ scale: 1 }).width });
    const ratio = Math.min(2, window.devicePixelRatio || 1, Math.sqrt(8000000 / (viewport.width * viewport.height)));
    canvas.width = Math.ceil(viewport.width * ratio);
    canvas.height = Math.ceil(viewport.height * ratio);
    canvas.style.width = viewport.width + 'px';
    canvas.style.height = 'auto';
    updatePageControls(total);
    render = p.render({ canvasContext: canvas.getContext('2d'), viewport, transform: ratio === 1 ? null : [ratio, 0, 0, ratio, 0, 0] });
    try { await render.promise; } catch (e) { if (e.name !== 'RenderingCancelledException') throw e; }
  }

  async function loadLog(autoOpen = false) {
    const c = current();
    const base = '/api/projects/' + encodeURIComponent(c.projectId);
    const qs = '?document=' + encodeURIComponent(c.document);
    const panel = el('pdf-log-panel');
    if (autoOpen) panel.hidden = false;
    el('pdf-log-title').textContent = '编译日志';
    el('pdf-log-problems').replaceChildren();
    el('pdf-log-text').textContent = '正在读取编译日志…';
    try {
      const [problemsRes, logResp] = await Promise.all([
        api(base + '/manuscript/problems' + qs).catch(() => null),
        fetch(base + '/manuscript/log' + qs, { cache: 'no-store' }),
      ]);
      const rawLog = logResp.ok ? await logResp.text() : '';
      const problems = Array.isArray(problemsRes?.problems) ? problemsRes.problems : [];
      const errCount = problems.filter(p => p.severity === 'error').length;
      el('pdf-log-title').textContent = errCount ? '编译日志 · ' + errCount + ' 处错误' : '编译日志';
      const probHost = el('pdf-log-problems');
      probHost.replaceChildren();
      for (const item of problems.slice(0, 12)) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'pdf-problem-row ' + (item.severity === 'error' ? 'is-error' : 'is-warn');
        const loc = [item.file, item.line ? 'L' + item.line : ''].filter(Boolean).join(' ');
        const text = (loc ? loc + ' · ' : '') + (item.message || item.raw || '');
        row.textContent = text;
        if (item.file && onLocate) {
          row.onclick = () => void Promise.resolve(onLocate(item.file, item.line || 1)).catch(report);
        }
        probHost.append(row);
      }
      const excerpt = extractLatexErrors(rawLog);
      el('pdf-log-text').textContent = excerpt || '暂无编译日志输出。';
      const probSummary = problems.filter(p => p.severity === 'error').slice(0, 8)
        .map(p => [p.file, p.line ? 'L' + p.line : '', p.message].filter(Boolean).join(' ')).join('\n');
      lastLogSummary = [probSummary, excerpt].filter(Boolean).join('\n\n').slice(0, 6000);
    } catch (e) {
      el('pdf-log-text').textContent = e.message || '读取编译日志失败。';
    }
  }

  async function locateAt(clientX, clientY) {
    if (!doc || !buildKey || !onLocate) return;
    const canvas = el('pdf-canvas'), rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const nx = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    const ny = Math.min(1, Math.max(0, (clientY - rect.top) / rect.height));
    const pad = 0.014;
    const box = [Math.max(0, nx - pad), Math.max(0, ny - pad), Math.min(1, nx + pad), Math.min(1, ny + pad)];
    if (box[2] <= box[0]) box[2] = Math.min(1, box[0] + 0.01);
    if (box[3] <= box[1]) box[3] = Math.min(1, box[1] + 0.01);
    const c = current();
    notice('正在定位源码位置…');
    try {
      const found = await api('/api/projects/' + encodeURIComponent(c.projectId) + '/manuscript/source/locate', {
        key: buildKey, page: page - 1, rect: box, rects: [], quote: '',
      });
      if (!found?.source?.file) {
        notice('这处版面未对应到正文源码，请点正文区域。');
        return;
      }
      const line = (found.source.focus?.[0] ?? found.source.passage?.[0] ?? 0) + 1;
      setSyncMode(false);
      await onLocate(found.source.file, line);
      notice('已从 PDF 定位到 ' + found.source.file + ' · L' + line);
    } catch (e) {
      report(e);
    }
  }

  async function open(force = false) {
    const seq = ++active, c = current(), base = '/api/projects/' + encodeURIComponent(c.projectId);
    const qs = '?document=' + encodeURIComponent(c.document);
    el('pdf-build').disabled = true;
    try {
      let result = await api(base + '/manuscript' + qs, force ? {} : undefined);
      const until = Date.now() + 180000;
      while (['building', 'queued', 'pending', 'idle'].includes(result.build.status) && Date.now() < until && seq === active) {
        notice('正在服务器上排版…');
        await wait(900);
        result = await api(base + '/manuscript' + qs);
      }
      if (seq !== active) return;
      const build = result.build;
      const logBtn = el('pdf-log-btn');
      if (logBtn) logBtn.classList.toggle('is-error', build.status === 'failed');
      if (!build.key) {
        await loadLog(true);
        throw new Error(build.error || build.errors?.join?.('\n') || '编译尚未生成 PDF，可查看下方编译日志。');
      }
      buildKey = build.key;
      const url = base + '/manuscript.pdf?key=' + encodeURIComponent(build.key);
      el('pdf-link').href = url;
      if (build.status === 'failed') {
        report(new Error(build.error || '最新编译失败，当前显示上一版 PDF。'));
        void loadLog(true);
      } else {
        notice('');
        el('pdf-log-panel').hidden = true;
      }
      if (url !== loaded) {
        const pdfjs = await import('/mobile/vendor/pdf/pdf.mjs');
        pdfjs.GlobalWorkerOptions.workerSrc = '/mobile/vendor/pdf/pdf.worker.mjs';
        const resource = '/mobile/vendor/pdf/';
        const next = await pdfjs.getDocument({
          url, cMapUrl: resource + 'cmaps/', cMapPacked: true,
          standardFontDataUrl: resource + 'standard_fonts/', wasmUrl: resource + 'wasm/',
        }).promise;
        if (seq !== active) { await next.loadingTask.destroy(); return; }
        render?.cancel();
        const old = doc;
        doc = next;
        loaded = url;
        page = 1;
        if (old) await old.loadingTask.destroy();
      }
      const spot = await api(base + '/manuscript/source/place?' + new URLSearchParams({
        key: build.key, file: c.file, start: String(c.entry.line - 1), end: String(c.entry.endLine), near: String(page - 1),
      })).catch(() => null);
      if (seq !== active) return;
      if (spot?.place) page = spot.place.page + 1;
      await draw();
    } finally {
      if (seq === active) el('pdf-build').disabled = false;
    }
  }

  function goToPage(target) {
    if (!doc) return;
    const clamped = Math.max(1, Math.min(doc.numPages, Math.round(Number(target) || 1)));
    if (clamped !== page) { page = clamped; void draw().catch(report); }
    else updatePageControls(doc.numPages);
  }

  el('pdf-prev').onclick = () => { if (page > 1) goToPage(page - 1); };
  el('pdf-next').onclick = () => { if (doc && page < doc.numPages) goToPage(page + 1); };
  el('pdf-page').onclick = () => {
    if (!doc) return;
    const bar = el('pdf-jump-bar');
    bar.hidden = !bar.hidden;
    if (!bar.hidden) { el('pdf-jump-input').focus(); el('pdf-jump-input').select(); }
  };
  el('pdf-slider').oninput = e => { if (doc) el('pdf-jump-input').value = e.target.value; };
  el('pdf-slider').onchange = e => goToPage(e.target.value);
  el('pdf-jump-go').onclick = () => { goToPage(el('pdf-jump-input').value); el('pdf-jump-bar').hidden = true; };
  el('pdf-jump-input').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); el('pdf-jump-go').click(); } };
  el('pdf-sync-mode').onclick = () => setSyncMode(!syncMode);
  el('pdf-log-btn').onclick = () => {
    const panel = el('pdf-log-panel');
    if (panel.hidden) void loadLog(true);
    else panel.hidden = true;
  };
  el('pdf-log-close').onclick = () => { el('pdf-log-panel').hidden = true; };
  el('pdf-log-copy').onclick = () => {
    const text = lastLogSummary || el('pdf-log-text').textContent;
    if (!text) return;
    void navigator.clipboard.writeText(text).then(() => notice('已复制编译日志。'), report);
  };
  el('pdf-log-ask').onclick = () => {
    if (!onAskError) return;
    const text = lastLogSummary || el('pdf-log-text').textContent;
    if (!text) return;
    onAskError(text);
  };
  el('pdf-build').onclick = () => void open(true).catch(report);

  const canvas = el('pdf-canvas'), sheet = el('pdf-sheet');
  canvas.addEventListener('click', e => {
    const now = Date.now();
    const isDouble = now - lastTap < 340;
    lastTap = now;
    if (syncMode || isDouble) void locateAt(e.clientX, e.clientY);
  });

  // Touch swipe page turn (at 100% width) and two-finger pinch zoom.
  let swipe = null, pinch = null;
  const dist = (a, b) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
  sheet.addEventListener('touchstart', e => {
    if (e.touches.length === 2) {
      swipe = null;
      pinch = { startDist: dist(e.touches[0], e.touches[1]), startZoom: zoom, scale: 1 };
    } else if (e.touches.length === 1 && zoom <= 1.05) {
      swipe = { x: e.touches[0].clientX, y: e.touches[0].clientY, t: Date.now() };
    } else {
      swipe = null;
    }
  }, { passive: true });
  sheet.addEventListener('touchmove', e => {
    if (pinch && e.touches.length === 2) {
      e.preventDefault();
      const ratio = dist(e.touches[0], e.touches[1]) / Math.max(10, pinch.startDist);
      pinch.scale = Math.min(3 / pinch.startZoom, Math.max(0.75 / pinch.startZoom, ratio));
      canvas.style.transformOrigin = 'top center';
      canvas.style.transform = `scale(${pinch.scale.toFixed(3)})`;
    }
  }, { passive: false });
  sheet.addEventListener('touchend', e => {
    if (pinch && e.touches.length < 2) {
      const target = pinch.startZoom * pinch.scale;
      pinch = null;
      canvas.style.transform = '';
      if (Math.abs(target - zoom) > 0.06) setZoom(target);
      return;
    }
    if (swipe && e.changedTouches.length === 1 && e.touches.length === 0) {
      const dx = e.changedTouches[0].clientX - swipe.x;
      const dy = e.changedTouches[0].clientY - swipe.y;
      const dt = Date.now() - swipe.t;
      swipe = null;
      if (dt < 450 && Math.abs(dx) > 55 && Math.abs(dx) > Math.abs(dy) * 1.5 && doc) {
        if (dx < 0 && page < doc.numPages) goToPage(page + 1);
        else if (dx > 0 && page > 1) goToPage(page - 1);
      }
    }
  }, { passive: true });

  let resize;
  window.addEventListener('resize', () => {
    clearTimeout(resize);
    resize = setTimeout(() => { if (!el('pane-pdf').hidden) void draw().catch(report); }, 180);
  });

  return {
    open,
    stop() { active++; drawId++; render?.cancel(); el('pdf-build').disabled = false; setSyncMode(false); },
    reset() {
      this.stop();
      const old = doc;
      doc = null; loaded = ''; buildKey = ''; page = 1; lastLogSummary = '';
      if (old) void old.loadingTask.destroy().catch(report);
      el('pdf-page').textContent = '';
      el('pdf-link').removeAttribute('href');
      el('pdf-jump-bar').hidden = true;
      el('pdf-log-panel').hidden = true;
      el('pdf-log-btn').classList.remove('is-error');
      el('pdf-canvas').width = 1; el('pdf-canvas').height = 1;
    },
  };
}
