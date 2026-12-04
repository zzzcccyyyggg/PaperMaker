const el = id => document.getElementById(id);

export function parseUnifiedDiff(diffText) {
  const raw = String(diffText || '').replace(/\r\n?/g, '\n');
  if (!raw.trim()) return [];
  const rows = [];
  for (const line of raw.split('\n')) {
    if (line.startsWith('diff --git ') || line.startsWith('index ') || line.startsWith('new file mode ') || line.startsWith('deleted file mode ') || line.startsWith('--- ') || line.startsWith('+++ ')) {
      continue;
    }
    if (line.startsWith('@@')) rows.push({ kind: 'hunk', text: line });
    else if (line.startsWith('+')) rows.push({ kind: 'add', text: line });
    else if (line.startsWith('-')) rows.push({ kind: 'del', text: line });
    else if (line.startsWith('\\ No newline')) rows.push({ kind: 'meta', text: line });
    else rows.push({ kind: 'ctx', text: line });
  }
  while (rows.length && rows.at(-1).kind === 'ctx' && !rows.at(-1).text) rows.pop();
  return rows;
}

const statusLabels = { M: '修改', A: '新增', D: '删除', R: '重命名', '?': '未跟踪', U: '冲突' };

export function gitPanel({ api, project, onChanged, report, notice }) {
  const dialog = el('git-dialog'), list = el('git-files'), msgInput = el('git-commit-msg');
  let epoch = 0, state = null, expandedPath = '', diffCache = new Map();

  const base = () => '/api/projects/' + encodeURIComponent(project().id) + '/git';
  const setStatus = t => { el('git-status').textContent = t || ''; };
  const updateBadge = count => {
    const b = el('git-badge');
    if (b) b.textContent = count > 0 ? ' ' + count : '';
  };

  async function refreshBadge() {
    const p = project();
    if (!p) { updateBadge(0); return; }
    try {
      const s = await api('/api/projects/' + encodeURIComponent(p.id) + '/git');
      if (project()?.id === p.id) updateBadge(s?.files?.length || 0);
    } catch {
      updateBadge(0);
    }
  }

  function renderDiffBlock(host, diffText, truncated) {
    host.replaceChildren();
    const rows = parseUnifiedDiff(diffText);
    if (!rows.length) {
      const p = document.createElement('p'); p.className = 'shelf-meta'; p.textContent = '无文本差异（可能是二进制文件或空白变动）。';
      host.append(p); return;
    }
    const box = document.createElement('div'); box.className = 'git-diff-lines'; box.dir = 'ltr';
    for (const row of rows) {
      const div = document.createElement('div');
      div.className = 'git-diff-line is-' + row.kind;
      div.textContent = row.text;
      box.append(div);
    }
    host.append(box);
    if (truncated) {
      const note = document.createElement('p'); note.className = 'shelf-meta'; note.textContent = '差异较长，已截断显示。';
      host.append(note);
    }
  }

  async function loadDiff(file, host, seq) {
    if (diffCache.has(file)) {
      const cached = diffCache.get(file);
      renderDiffBlock(host, cached.diff, cached.truncated);
      return;
    }
    host.textContent = '正在加载差异…';
    try {
      const data = await api(base() + '/diff?' + new URLSearchParams({ path: file, scope: 'all' }));
      if (seq !== epoch || !dialog.open) return;
      diffCache.set(file, data);
      renderDiffBlock(host, data.diff, data.truncated);
    } catch (e) {
      if (seq === epoch) host.textContent = e.message || '加载差异失败。';
    }
  }

  function render() {
    list.replaceChildren();
    const files = state?.files || [];
    updateBadge(files.length);
    const metaParts = [];
    if (state?.branch) metaParts.push('分支 ' + state.branch);
    if (state?.head?.hash) metaParts.push(state.head.hash.slice(0, 7) + (state.head.subject ? ' · ' + state.head.subject : ''));
    el('git-meta').textContent = metaParts.join(' · ') || '论文 Git 状态';
    el('git-commit-box').hidden = !files.length || Boolean(state?.merging);

    if (!files.length) {
      const empty = document.createElement('p'); empty.className = 'shelf-meta'; empty.textContent = '工作区干净，暂无未提交改动。';
      list.append(empty);
      return;
    }

    const seq = epoch;
    for (const file of files) {
      const card = document.createElement('section'); card.className = 'git-file-card';
      const head = document.createElement('div'); head.className = 'git-file-head';

      const checkLabel = document.createElement('label'); checkLabel.className = 'git-file-pick';
      const box = document.createElement('input'); box.type = 'checkbox'; box.checked = true; box.value = file.path;
      const tag = document.createElement('span'); tag.className = 'git-tag is-' + (file.status === '?' ? 'new' : file.status.toLowerCase());
      tag.textContent = statusLabels[file.status] || file.status;
      const name = document.createElement('code'); name.className = 'git-file-name'; name.textContent = file.path;
      checkLabel.append(box, tag, name);

      const actions = document.createElement('div'); actions.className = 'git-file-actions';
      const diffWrap = document.createElement('div'); diffWrap.className = 'git-diff-wrap';
      const openNow = expandedPath === file.path || (files.length === 1 && !expandedPath);
      diffWrap.hidden = !openNow;
      if (openNow) expandedPath = file.path;

      const diffBtn = document.createElement('button'); diffBtn.type = 'button'; diffBtn.className = 'button button-quiet';
      diffBtn.textContent = openNow ? '收起差异' : '查看差异';
      diffBtn.onclick = () => {
        const opening = diffWrap.hidden;
        diffWrap.hidden = !opening;
        expandedPath = opening ? file.path : '';
        diffBtn.textContent = opening ? '收起差异' : '查看差异';
        if (opening) void loadDiff(file.path, diffWrap, seq);
      };
      actions.append(diffBtn);

      if (file.unstaged) {
        const discardBtn = document.createElement('button'); discardBtn.type = 'button'; discardBtn.className = 'button button-quiet';
        discardBtn.textContent = '撤回';
        discardBtn.onclick = async () => {
          if (discardBtn.textContent !== '确认撤回') {
            discardBtn.textContent = '确认撤回';
            setStatus('再点一次「确认撤回」将丢弃 ' + file.path + ' 的未暂存修改。');
            return;
          }
          discardBtn.disabled = true;
          try {
            await api(base() + '/discard', { paths: [file.path] });
            setStatus('已撤回 ' + file.path + ' 的修改。');
            await load(true);
            await onChanged?.();
          } catch (e) {
            discardBtn.disabled = false;
            discardBtn.textContent = '撤回';
            setStatus(e.message);
          }
        };
        actions.append(discardBtn);
      }

      head.append(checkLabel, actions);
      card.append(head, diffWrap);
      list.append(card);
      if (openNow) void loadDiff(file.path, diffWrap, seq);
    }
  }

  async function load(keepStatus = false) {
    const p = project();
    if (!p) return;
    const seq = ++epoch;
    diffCache.clear();
    if (!keepStatus) setStatus('正在读取 Git 状态…');
    try {
      const s = await api('/api/projects/' + encodeURIComponent(p.id) + '/git');
      if (seq !== epoch || project()?.id !== p.id) return;
      state = s;
      if (!keepStatus) setStatus('');
      render();
    } catch (e) {
      if (seq === epoch) setStatus(e.message || '无法读取 Git 状态。');
    }
  }

  async function open() {
    if (!project()) throw new Error('请先打开一篇论文。');
    expandedPath = '';
    if (!dialog.open) dialog.showModal();
    await load();
  }

  el('git-open').onclick = () => void open().catch(report);
  el('git-close').onclick = () => dialog.close();
  el('git-refresh').onclick = () => void load();
  el('git-commit-submit').onclick = async () => {
    const selected = Array.from(list.querySelectorAll('input[type="checkbox"]:checked'), i => i.value);
    const message = msgInput.value.trim();
    if (!selected.length) { setStatus('请至少勾选一个有改动的文件。'); return; }
    if (!message) { setStatus('请输入提交说明。'); msgInput.focus(); return; }
    const btn = el('git-commit-submit');
    btn.disabled = true;
    setStatus('正在提交…');
    try {
      const res = await api(base() + '/commit', { message, paths: selected });
      msgInput.value = '';
      setStatus('已提交 ' + (res?.commit || '') + '。');
      notice('论文改动已提交。');
      await load(true);
    } catch (e) {
      setStatus(e.message);
    } finally {
      btn.disabled = false;
    }
  };
  dialog.addEventListener('close', () => { epoch++; diffCache.clear(); });

  return { open, refreshBadge, reset() { epoch++; state = null; expandedPath = ''; diffCache.clear(); updateBadge(0); if (dialog.open) dialog.close(); } };
}
