const el = id => document.getElementById(id);
export const workspaceLocation = route => route?.cwd || (route?.workspace ? '历史工作区 ' + route.workspace : '');

export function hostPicker(discover) {
  const picker = el('discussion-picker'), section = el('connect-host'), provider = el('host-provider');
  const folders = el('host-workspaces'), sessions = el('host-sessions'), step = el('host-step');
  const pathOptions = el('host-path-options'), dir = el('host-dir'), back = el('back-workspaces');
  const note = el('host-status'), retry = el('host-retry'), more = el('host-more');
  const thread = el('host-thread'), alias = el('host-alias');
  let revision = 0, busy = false, catalogLoaded = false;
  let scope = null, cursor = null, selected = null;
  const listed = new Set();
  const hasWorkspacePicker = () => ['bridge','agy'].includes(provider.value);

  function updateBinding() {
    el('bind-host').hidden = !thread.value.trim();
    el('host-bind-summary').textContent = selected ? '修改会话 ID 或显示名称' : '直接输入会话 ID';
  }
  function clearResults() {
    ++revision;
    busy = false;
    scope = cursor = selected = null;
    listed.clear();
    sessions.replaceChildren();
    sessions.scrollTop = 0;
    note.textContent = '';
    el('picker-status').textContent = '';
    retry.hidden = more.hidden = true;
    thread.value = alias.value = '';
    el('host-bind-options').open = false;
    updateBinding();
  }
  function showRoot() {
    clearResults();
    dir.value = '';
    dir.placeholder = hasWorkspacePicker() ? '~/项目目录' : '默认使用论文原目录';
    pathOptions.hidden = false;
    pathOptions.open = !hasWorkspacePicker();
    el('host-workspace-bar').hidden = folders.hidden = !hasWorkspacePicker();
    el('host-workspace-path').hidden = back.hidden = true;
    step.textContent = '选择工作区';
    if (hasWorkspacePicker() && catalogLoaded && !folders.childElementCount) note.textContent = '这台设备还没有包含对话的工作区。';
  }
  function reset() {
    catalogLoaded = false;
    folders.replaceChildren();
    folders.scrollTop = 0;
    showRoot();
  }
  async function read(body, message, again) {
    const id = ++revision;
    busy = true;
    retry.hidden = true;
    more.disabled = true;
    note.textContent = message;
    try {
      const result = await discover(body);
      if (id === revision && picker.open) {
        note.textContent = '';
        return result;
      }
    } catch (error) {
      if (id === revision && picker.open) {
        note.textContent = error.message;
        more.hidden = true;
        retry.hidden = false;
        retry.onclick = again;
      }
    } finally {
      if (id === revision) {
        busy = false;
        more.disabled = false;
      }
    }
  }
  async function loadWorkspaces() {
    const result = await read({agent:provider.value, view:'workspaces'}, '正在读取工作区…', loadWorkspaces);
    if (!result) return;
    catalogLoaded = true;
    for (const workspace of result.workspaces) {
      const row = document.createElement('button'), name = document.createElement('strong');
      const count = document.createElement('span'), path = document.createElement('small');
      row.type = 'button';
      row.className = 'shelf-row workspace-row';
      name.textContent = workspace.route.cwd?.split('/').filter(Boolean).at(-1) || (workspace.route.cwd ? '/' : '历史工作区');
      count.className = 'workspace-count';
      const current = provider.value==='agy' ? '当前论文目录' : '当前工作区';
      count.textContent = (workspace.current ? current+' · ' : '') + workspace.count + ' 条对话';
      path.textContent = workspaceLocation(workspace.route);
      row.append(name, count, path);
      row.onclick = () => chooseScope({...workspace, button:row});
      folders.append(row);
    }
    if (!result.workspaces.length) note.textContent = '这台设备还没有包含对话的工作区。';
  }
  function open() {
    if (picker.open && section.open && hasWorkspacePicker() && !scope && !busy && !catalogLoaded) void loadWorkspaces();
  }
  function chooseScope(workspace) {
    clearResults();
    scope = workspace;
    if (hasWorkspacePicker()) {
      if (workspace.route) dir.value = '';
      folders.hidden = pathOptions.hidden = true;
      const path = el('host-workspace-path');
      path.hidden = back.hidden = false;
      path.textContent = workspaceLocation(workspace.route) || workspace.cwd;
      step.textContent = '选择对话' + (workspace.count == null ? '' : '（' + workspace.count + ' 条）');
      step.focus();
    }
    void loadSessions();
  }
  function sessionRow(session) {
    const row = document.createElement('button'), meta = document.createElement('small');
    row.type = 'button';
    row.className = 'shelf-row';
    row.setAttribute('aria-pressed','false');
    meta.textContent = new Date(session.updated).toLocaleDateString() + ' · ' + session.id.slice(0,8);
    row.append(session.title || session.id, meta);
    row.onclick = () => {
      selected?.row.setAttribute('aria-pressed','false');
      selected = {row, route:session.route, title:(session.title || '').slice(0,100)};
      row.setAttribute('aria-pressed','true');
      thread.value = session.id;
      alias.value = selected.title;
      el('picker-status').textContent = '';
      updateBinding();
    };
    return row;
  }
  async function loadSessions(after = '') {
    const target = scope.route ? {route:scope.route} : {cwd:scope.cwd};
    const body = {agent:provider.value, ...target};
    if (hasWorkspacePicker()) body.cursor = after;
    const page = await read(body, '正在读取对话…', () => loadSessions(after));
    if (!page) return;
    scope.route = page.route;
    let firstNew;
    for (const session of page.sessions) {
      if (listed.has(session.id)) continue;
      listed.add(session.id);
      const row = sessionRow(session);
      firstNew ??= row;
      sessions.append(row);
    }
    cursor = page.nextCursor;
    more.hidden = !cursor;
    if (!listed.size) note.textContent = '这个工作目录还没有可连接的对话。';
    if (after && firstNew) firstNew.focus();
  }
  function source() {
    const route = selected?.route || scope?.route;
    return route ? {route} : {cwd:dir.value.trim()};
  }

  back.onclick = () => {
    const origin = scope?.button;
    showRoot();
    (origin || step).focus();
    open();
  };
  more.onclick = () => { if (cursor && !busy) void loadSessions(cursor); };
  el('find-host').onclick = () => {
    const cwd = dir.value.trim();
    if (hasWorkspacePicker() && !cwd) { dir.focus(); return; }
    chooseScope({cwd});
  };
  provider.onchange = () => { reset(); open(); };
  dir.oninput = () => { if (scope) clearResults(); };
  thread.oninput = () => {
    if (selected) {
      selected.row.setAttribute('aria-pressed','false');
      if (alias.value === selected.title) alias.value = '';
      selected = null;
    }
    updateBinding();
  };
  section.addEventListener('toggle', open);
  picker.addEventListener('close', () => { if (!picker.open) reset(); });
  reset();
  return {open, reset, source};
}
