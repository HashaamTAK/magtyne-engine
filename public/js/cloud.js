/* magtyne engine · cloud glue
 * auth gate · full pull on sign in · delta push after every save() · realtime per-record apply · team api
 * depends on: window.supabase (supabase-js v2 umd), window.MagtyneSyncDiff, window.MAGTYNE_CONFIG
 */
(function () {
  const D = window.MagtyneSyncDiff;
  const CFG = window.MAGTYNE_CONFIG || {};
  const STATE_KEY = 'magtyne-idea-engine-v2';
  const MAP_KEY = 'magtyne-sync-maps-v1';
  const LAST_KEY = 'magtyne-sync-last-v1';

  let sb = null, session = null, member = null, workspaceId = null;
  let maps = { records: {}, settings: {} };
  let membersCache = [], invitesCache = [];
  const hooks = {
    getState: () => window.state,
    afterRemoteApply: null,
    gid: () => 'id_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36)
  };
  let status = 'local', lastError = null, lastSyncAt = null;
  let timer = null, inFlight = false, dirty = false, channel = null, entered = false;
  const memberListeners = [];

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
  function loadMaps() {
    try { const r = localStorage.getItem(MAP_KEY); if (r) maps = JSON.parse(r); lastSyncAt = localStorage.getItem(LAST_KEY) || null; }
    catch (e) { maps = { records: {}, settings: {} }; }
    if (!maps || typeof maps !== 'object') maps = { records: {}, settings: {} };
    maps.records = maps.records || {}; maps.settings = maps.settings || {};
  }
  function saveMaps() { try { localStorage.setItem(MAP_KEY, JSON.stringify(maps)); if (lastSyncAt) localStorage.setItem(LAST_KEY, lastSyncAt); } catch (e) {} }
  function persistState() { try { localStorage.setItem(STATE_KEY, JSON.stringify(hooks.getState())); } catch (e) {} }
  function setStatus(s, err) { status = s; lastError = err || null; renderPill(); }
  function memberFromRow(r) {
    return r ? { id: r.user_id, name: r.name || r.email, email: r.email, role: r.role, isOwner: r.role === 'owner', permissions: r.permissions || [], must_reset: !!r.must_reset } : null;
  }
  function notifyMembers() { memberListeners.forEach(cb => { try { cb(); } catch (e) {} }); }

  function renderPill() {
    const el = document.getElementById('cloud-status-pill'); if (!el) return;
    const map = {
      local: ['', 'local only', 'cloud not configured'],
      syncing: ['online', 'syncing', 'pushing changes'],
      online: ['online', 'synced', 'live · ' + (member ? member.email : '')],
      offline: ['offline', 'offline', 'changes queue until you are back online'],
      error: ['offline', 'sync error', lastError || 'retrying']
    };
    const row = map[status] || map.local;
    el.className = 'cloud-status-pill ' + row[0];
    el.innerHTML = '<span class="dot"></span>' + esc(row[1]);
    el.title = row[2];
  }

  /* ---------- login gate (reuses the engine's cloud-wizard styles) ---------- */
  function showGate(kind, msg) {
    let el = document.getElementById('mt-login');
    if (!el) { el = document.createElement('div'); el.id = 'mt-login'; el.className = 'cloud-wizard-backdrop'; document.body.appendChild(el); }
    document.body.classList.add('mt-locked');
    let body;
    if (kind === 'reset') body = `
      <h2>set your password</h2>
      <p class="subtitle">you signed in with a temporary password · pick a real one to keep going.</p>
      <label>new password</label><input type="password" id="mt-pw1" autocomplete="new-password" placeholder="8+ characters"/>
      <label>again</label><input type="password" id="mt-pw2" autocomplete="new-password" placeholder="same password"/>
      <div id="mt-msg" class="helper" style="margin-top:10px; min-height:18px;">${esc(msg || '')}</div>
      <div class="cloud-wizard-actions"><button class="btn-primary" id="mt-reset-go">save password</button><button class="btn-ghost" id="mt-signout">sign out</button></div>`;
    else if (kind === 'noworkspace') body = `
      <h2>no workspace yet</h2>
      <p class="subtitle">${esc(msg || 'your account is not part of a magtyne workspace · ask your admin for an invite.')}</p>
      <div class="cloud-wizard-actions"><button class="btn-ghost" id="mt-signout">sign out</button></div>`;
    else body = `
      <h2>magtyne idea engine</h2>
      <p class="subtitle">sign in with your team account · invite-only.</p>
      <label>email</label><input type="email" id="mt-email" autocomplete="username" placeholder="you@magtyne.com"/>
      <label>password</label><input type="password" id="mt-pass" autocomplete="current-password" placeholder="your password"/>
      <div id="mt-msg" class="helper" style="margin-top:10px; min-height:18px;">${esc(msg || '')}</div>
      <div class="cloud-wizard-actions"><button class="btn-primary" id="mt-login-go">sign in</button></div>`;
    el.innerHTML = `<div class="cloud-wizard">${body}</div>`;
    const go = document.getElementById('mt-login-go'); if (go) go.onclick = doLogin;
    const rs = document.getElementById('mt-reset-go'); if (rs) rs.onclick = doReset;
    const so = document.getElementById('mt-signout'); if (so) so.onclick = signOut;
    const primary = go || rs;
    el.querySelectorAll('input').forEach(i => i.addEventListener('keydown', e => { if (e.key === 'Enter' && primary) primary.click(); }));
    const first = el.querySelector('input'); if (first) first.focus();
  }
  function hideGate() { const el = document.getElementById('mt-login'); if (el) el.remove(); document.body.classList.remove('mt-locked'); }
  function gateMsg(t) { const m = document.getElementById('mt-msg'); if (m) m.textContent = t; }
  async function doLogin() {
    const email = (document.getElementById('mt-email').value || '').trim();
    const password = document.getElementById('mt-pass').value || '';
    if (!email || !password) return gateMsg('email + password required');
    gateMsg('signing in...');
    const { data, error } = await sb.auth.signInWithPassword({ email, password });
    if (error) return gateMsg(String(error.message || 'sign in failed').toLowerCase());
    session = data.session;
    await afterSignIn();
  }
  async function doReset() {
    const a = document.getElementById('mt-pw1').value, b = document.getElementById('mt-pw2').value;
    if (a.length < 8) return gateMsg('8+ characters please');
    if (a !== b) return gateMsg('passwords do not match');
    gateMsg('saving...');
    const { error } = await sb.auth.updateUser({ password: a });
    if (error) return gateMsg(String(error.message).toLowerCase());
    const { error: mErr } = await sb.from('workspace_members').update({ must_reset: false }).eq('user_id', session.user.id);
    if (mErr) return gateMsg(String(mErr.message).toLowerCase());
    member.must_reset = false;
    hideGate();
    await enterWorkspace();
  }
  async function signOut() {
    try { if (sb) await sb.auth.signOut(); } catch (e) {}
    try { localStorage.removeItem(STATE_KEY); localStorage.removeItem(MAP_KEY); localStorage.removeItem(LAST_KEY); } catch (e) {}
    location.reload();
  }

  /* ---------- session → workspace ---------- */
  async function loadMe() {
    const { data, error } = await sb.from('workspace_members').select('*').eq('user_id', session.user.id).limit(1).maybeSingle();
    if (error) throw error;
    member = memberFromRow(data);
    workspaceId = data ? data.workspace_id : null;
  }
  async function afterSignIn() {
    try { await loadMe(); }
    catch (e) { return showGate('login', 'could not load your workspace · ' + String(e.message || e).toLowerCase()); }
    if (!member) return showGate('noworkspace');
    if (member.must_reset) return showGate('reset');
    hideGate();
    await enterWorkspace();
  }
  async function enterWorkspace() {
    if (entered) return; entered = true;
    const state = hooks.getState();
    if (state && !state.currentUser && member) state.currentUser = member.name;
    try {
      await refreshMembers();
      await fullPull();
      subscribe();
      setStatus(navigator.onLine ? 'online' : 'offline');
    } catch (e) {
      console.error('[cloud] enter failed', e);
      setStatus(navigator.onLine ? 'error' : 'offline', String(e.message || e));
    }
    window.addEventListener('online', () => { setStatus('online'); catchUp().catch(() => {}).then(scheduleSync); });
    window.addEventListener('offline', () => setStatus('offline'));
    if (hooks.afterRemoteApply) hooks.afterRemoteApply();
  }

  /* ---------- pull ---------- */
  async function pageAll(build) {
    const out = []; const size = 1000;
    for (let from = 0; ; from += size) {
      const { data, error } = await build().range(from, from + size - 1);
      if (error) throw error;
      out.push(...(data || []));
      if (!data || data.length < size) break;
    }
    return out;
  }
  async function fullPull() {
    const state = hooks.getState();
    const rows = await pageAll(() => sb.from('records').select('slice,id,data,updated_at').eq('workspace_id', workspaceId).is('deleted_at', null).order('updated_at', { ascending: true }));
    const settings = await pageAll(() => sb.from('workspace_settings').select('key,value,updated_at').eq('workspace_id', workspaceId).order('key'));
    if (rows.length === 0 && settings.length === 0) {
      // empty workspace · this browser's snapshot becomes the initial cloud state
      D.ensureIds(state, hooks.gid);
      maps = { records: {}, settings: {} }; saveMaps();
      await pushNow();
      return;
    }
    D.replaceFromServer(state, rows, settings);
    maps = D.mapsFromServer(rows, settings);
    lastSyncAt = new Date().toISOString(); saveMaps();
    persistState();
    if (hooks.afterRemoteApply) hooks.afterRemoteApply();
  }
  async function catchUp() {
    if (!isReady()) return;
    if (!lastSyncAt) return fullPull();
    const state = hooks.getState();
    const rows = await pageAll(() => sb.from('records').select('slice,id,data,deleted_at,updated_at').eq('workspace_id', workspaceId).gt('updated_at', lastSyncAt).order('updated_at', { ascending: true }));
    const settings = await pageAll(() => sb.from('workspace_settings').select('key,value,updated_at').eq('workspace_id', workspaceId).gt('updated_at', lastSyncAt));
    let changed = 0;
    rows.forEach(r => { if (D.applyRemoteRecord(state, maps, r.slice, r.id, r.data, !!r.deleted_at) === 'applied') changed++; });
    settings.forEach(s => { if (D.applyRemoteSetting(state, maps, s.key, s.value) === 'applied') changed++; });
    if (rows.length || settings.length) { lastSyncAt = new Date().toISOString(); saveMaps(); }
    if (changed) { persistState(); if (hooks.afterRemoteApply) hooks.afterRemoteApply(); }
  }

  /* ---------- push ---------- */
  function scheduleSync() {
    if (!isReady()) return;
    clearTimeout(timer); timer = setTimeout(pushNow, 600);
  }
  async function pushNow() {
    if (!isReady()) return;
    if (inFlight) { dirty = true; return; }
    inFlight = true; dirty = false;
    const state = hooks.getState();
    try {
      D.ensureIds(state, hooks.gid);
      const d = D.diffState(state, maps);
      if (d.upserts.length || d.deletes.length || d.settings.length) {
        setStatus('syncing');
        const applied = { records: [], settings: [] };
        const now = new Date().toISOString();
        const rows = d.upserts.map(u => ({ workspace_id: workspaceId, slice: u.slice, id: u.id, data: u.data, deleted_at: null }))
          .concat(d.deletes.map(x => ({ workspace_id: workspaceId, slice: x.slice, id: x.id, data: {}, deleted_at: now })));
        for (let i = 0; i < rows.length; i += 200) {
          const chunk = rows.slice(i, i + 200);
          const { error } = await sb.from('records').upsert(chunk, { onConflict: 'workspace_id,slice,id' });
          if (error) throw error;
          chunk.forEach(r => applied.records.push({ slice: r.slice, id: r.id }));
        }
        if (d.settings.length) {
          const { error } = await sb.from('workspace_settings').upsert(
            d.settings.map(s => ({ workspace_id: workspaceId, key: s.key, value: s.value })), { onConflict: 'workspace_id,key' });
          if (error) throw error;
          d.settings.forEach(s => applied.settings.push(s.key));
        }
        maps = D.commitMaps(maps, d.nextMaps, applied);
        lastSyncAt = new Date().toISOString(); saveMaps();
      }
      setStatus(navigator.onLine ? 'online' : 'offline');
    } catch (e) {
      console.error('[cloud] push failed', e);
      setStatus(navigator.onLine ? 'error' : 'offline', String(e.message || e));
      setTimeout(() => { if (isReady()) scheduleSync(); }, 15000);
    }
    inFlight = false;
    if (dirty) scheduleSync();
  }

  /* ---------- realtime ---------- */
  function subscribe() {
    if (channel) { try { sb.removeChannel(channel); } catch (e) {} }
    const state = hooks.getState();
    let flushTimer = null, touched = false;
    const flush = () => { if (!touched) return; touched = false; persistState(); if (hooks.afterRemoteApply) hooks.afterRemoteApply(); };
    const mark = () => { touched = true; clearTimeout(flushTimer); flushTimer = setTimeout(flush, 150); };
    channel = sb.channel('ws-' + workspaceId)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'records', filter: 'workspace_id=eq.' + workspaceId }, p => {
        const r = p.new; if (!r || !r.slice) return;
        if (D.applyRemoteRecord(state, maps, r.slice, r.id, r.data, !!r.deleted_at) === 'applied') mark();
        if (r.updated_at && (!lastSyncAt || r.updated_at > lastSyncAt)) { lastSyncAt = r.updated_at; }
        saveMaps();
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'workspace_settings', filter: 'workspace_id=eq.' + workspaceId }, p => {
        const r = p.new; if (!r || !r.key) return;
        if (D.applyRemoteSetting(state, maps, r.key, r.value) === 'applied') mark();
        saveMaps();
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'workspace_members', filter: 'workspace_id=eq.' + workspaceId }, () => refreshMembers().catch(() => {}))
      .on('postgres_changes', { event: '*', schema: 'public', table: 'workspace_invites', filter: 'workspace_id=eq.' + workspaceId }, () => refreshMembers().catch(() => {}))
      .subscribe(s => { if (s === 'SUBSCRIBED') catchUp().catch(() => {}); });
  }

  /* ---------- team ---------- */
  async function refreshMembers() {
    const { data: m, error } = await sb.from('workspace_members').select('*').eq('workspace_id', workspaceId).order('joined_at');
    if (error) throw error;
    const { data: inv } = await sb.from('workspace_invites').select('id,email,name,role,created_at').eq('workspace_id', workspaceId).is('accepted_at', null).order('created_at');
    membersCache = (m || []).map(memberFromRow);
    invitesCache = inv || [];
    const mine = (m || []).find(r => r.user_id === session.user.id);
    if (mine) member = memberFromRow(mine);
    notifyMembers();
  }
  async function invite(p) {
    const { data, error } = await sb.functions.invoke('team-invite', { body: { email: p.email, name: p.name, role: p.role, permissions: p.permissions || [] } });
    if (error) {
      let msg = error.message;
      try { const j = await error.context.json(); if (j && j.error) msg = j.error; } catch (e) {}
      throw new Error(msg);
    }
    if (data && data.error) throw new Error(data.error);
    await refreshMembers();
    return data;
  }
  async function updateMember(userId, patch) {
    const { error } = await sb.from('workspace_members').update(patch).eq('workspace_id', workspaceId).eq('user_id', userId);
    if (error) throw error; await refreshMembers();
  }
  async function removeMember(userId) {
    const { error } = await sb.from('workspace_members').delete().eq('workspace_id', workspaceId).eq('user_id', userId);
    if (error) throw error; await refreshMembers();
  }
  async function cancelInvite(id) {
    const { error } = await sb.from('workspace_invites').delete().eq('id', id);
    if (error) throw error; await refreshMembers();
  }
  async function setPassword(pw) { const { error } = await sb.auth.updateUser({ password: pw }); if (error) throw error; }

  /* ---------- boot ---------- */
  function isReady() { return !!(sb && session && workspaceId && member && !member.must_reset); }
  async function boot(h) {
    Object.assign(hooks, h || {});
    if (!CFG.supabaseUrl || !CFG.supabaseKey || !window.supabase || !D) { setStatus('local'); return; }
    sb = window.supabase.createClient(CFG.supabaseUrl, CFG.supabaseKey, { auth: { persistSession: true, autoRefreshToken: true } });
    loadMaps();
    sb.auth.onAuthStateChange((evt, s) => {
      if (evt === 'SIGNED_OUT') { session = null; showGate('login'); }
      else if (s) session = s;
    });
    const { data: { session: s } } = await sb.auth.getSession();
    if (!s) { showGate('login'); return; }
    session = s;
    await afterSignIn();
  }

  window.MagtyneCloud = {
    boot, scheduleSync, isReady, status: () => status, lastError: () => lastError, me: () => member,
    members: () => membersCache, invites: () => invitesCache, invite, updateMember, removeMember, cancelInvite,
    setPassword, signOut, renderPill, onMembersChanged: cb => memberListeners.push(cb), fullPull, catchUp
  };
})();
