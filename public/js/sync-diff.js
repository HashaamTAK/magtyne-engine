/* magtyne engine · sync diff engine · pure, no dom, no supabase
 *
 * turns "the whole state object changed" into per-record upserts + soft deletes by
 * hashing every record and comparing against the last synced hash map. also applies
 * incoming realtime rows without clobbering records that have unsynced local edits.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.MagtyneSyncDiff = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  // slice name (server) → path inside the engine's state object
  const ARRAY_SLICES = {
    ideas: 'ideas', goals: 'goals', customers: 'customers', prospects: 'prospects', offerings: 'offerings',
    systems: 'systems', library: 'library', testimonials: 'testimonials', credibility: 'credibility',
    caseStudies: 'caseStudies', swipeFile: 'swipeFile', workflows: 'workflows', workflowLog: 'workflowLog',
    notifications: 'notifications', templates: 'templates', customCategories: 'customCategories',
    socialPosts: 'socialPosts', bills: 'bills', customPlacements: 'customPlacements',
    teamMembers: 'team.members', teamOoo: 'team.ooo', teamEvents: 'team.events'
  };
  const SINGLETON_SLICES = {
    context: 'context', brand: 'brand', blacklist: 'blacklist', socialUI: 'socialUI',
    captureEntity: 'captureEntity', teamUi: 'team.ui'
  };

  function getPath(obj, path) {
    return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
  }
  function setPath(obj, path, value) {
    const parts = path.split('.');
    let o = obj;
    for (let i = 0; i < parts.length - 1; i++) {
      if (o[parts[i]] == null || typeof o[parts[i]] !== 'object') o[parts[i]] = {};
      o = o[parts[i]];
    }
    o[parts[parts.length - 1]] = value;
  }
  // deterministic json: sorted keys, `_cloud*` keys and undefined values dropped
  function stable(v) {
    if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
    if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']';
    return '{' + Object.keys(v).filter(k => !k.startsWith('_cloud') && v[k] !== undefined).sort()
      .map(k => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}';
  }
  function fnv(str, seed) {
    let h = seed >>> 0;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
    return h.toString(16).padStart(8, '0');
  }
  function hashString(s) { return fnv(s, 2166136261) + fnv(s, 84696351); }
  function hashRecord(rec) { return hashString(stable(rec)); }
  function clean(rec) {
    const c = {};
    Object.keys(rec).forEach(k => { if (!k.startsWith('_cloud') && rec[k] !== undefined) c[k] = rec[k]; });
    return c;
  }
  function sliceArray(state, slice) {
    const arr = getPath(state, ARRAY_SLICES[slice]);
    return Array.isArray(arr) ? arr : [];
  }
  function ensureIds(state, gen) {
    let n = 0;
    Object.keys(ARRAY_SLICES).forEach(slice => sliceArray(state, slice).forEach(r => {
      if (r && typeof r === 'object' && (r.id === undefined || r.id === null || r.id === '')) { r.id = gen(); n++; }
    }));
    return n;
  }
  function diffState(state, prevMaps) {
    prevMaps = prevMaps || { records: {}, settings: {} };
    const upserts = [], deletes = [], settings = [];
    const nextMaps = { records: {}, settings: {} };
    Object.keys(ARRAY_SLICES).forEach(slice => {
      const prev = (prevMaps.records && prevMaps.records[slice]) || {};
      const next = {};
      sliceArray(state, slice).forEach(r => {
        if (!r || typeof r !== 'object' || r.id == null) return;
        const id = String(r.id); const h = hashRecord(r); next[id] = h;
        if (prev[id] !== h) upserts.push({ slice, id, data: clean(r) });
      });
      Object.keys(prev).forEach(id => { if (!(id in next)) deletes.push({ slice, id }); });
      nextMaps.records[slice] = next;
    });
    Object.keys(SINGLETON_SLICES).forEach(key => {
      const value = getPath(state, SINGLETON_SLICES[key]);
      if (value === undefined) return;
      const h = hashString(stable(value)); nextMaps.settings[key] = h;
      if ((prevMaps.settings || {})[key] !== h) settings.push({ key, value });
    });
    return { upserts, deletes, settings, nextMaps };
  }
  function cloneMaps(m) {
    const out = { records: {}, settings: Object.assign({}, (m && m.settings) || {}) };
    Object.keys((m && m.records) || {}).forEach(s => { out.records[s] = Object.assign({}, m.records[s]); });
    return out;
  }
  // advance only the ids that actually reached the server · everything else retries next diff
  function commitMaps(prevMaps, nextMaps, applied) {
    const out = cloneMaps(prevMaps);
    (applied.records || []).forEach(({ slice, id }) => {
      if (!out.records[slice]) out.records[slice] = {};
      const h = nextMaps.records[slice] && nextMaps.records[slice][String(id)];
      if (h === undefined) delete out.records[slice][String(id)]; else out.records[slice][String(id)] = h;
    });
    (applied.settings || []).forEach(key => { out.settings[key] = nextMaps.settings[key]; });
    return out;
  }
  function mapsFromServer(rows, settings) {
    const maps = { records: {}, settings: {} };
    (rows || []).forEach(r => {
      if (!maps.records[r.slice]) maps.records[r.slice] = {};
      maps.records[r.slice][String(r.id)] = hashRecord(withId(r.data, r.id));
    });
    (settings || []).forEach(s => { maps.settings[s.key] = hashString(stable(s.value)); });
    return maps;
  }
  function withId(data, id) {
    const d = data && typeof data === 'object' ? data : {};
    return d.id == null ? Object.assign({}, d, { id }) : d;
  }
  function applyRemoteRecord(state, maps, slice, id, data, deleted) {
    if (!ARRAY_SLICES[slice]) return 'noop';
    id = String(id);
    let arr = getPath(state, ARRAY_SLICES[slice]);
    if (!Array.isArray(arr)) { arr = []; setPath(state, ARRAY_SLICES[slice], arr); }
    if (!maps.records[slice]) maps.records[slice] = {};
    const idx = arr.findIndex(r => r && String(r.id) === id);
    const localHash = idx >= 0 ? hashRecord(arr[idx]) : undefined;
    const synced = maps.records[slice][id];
    if (idx >= 0 && synced !== undefined && localHash !== synced) return 'skipped-dirty';
    if (deleted) {
      if (idx < 0) { delete maps.records[slice][id]; return 'noop'; }
      arr.splice(idx, 1); delete maps.records[slice][id]; return 'applied';
    }
    const rec = withId(data, id);
    const h = hashRecord(rec);
    if (idx >= 0 && localHash === h) { maps.records[slice][id] = h; return 'noop'; }
    if (idx >= 0) arr[idx] = rec; else arr.push(rec);
    maps.records[slice][id] = h;
    return 'applied';
  }
  function applyRemoteSetting(state, maps, key, value) {
    if (!SINGLETON_SLICES[key]) return 'noop';
    const h = hashString(stable(value));
    const local = getPath(state, SINGLETON_SLICES[key]);
    const localHash = local === undefined ? undefined : hashString(stable(local));
    const synced = maps.settings[key];
    if (localHash !== undefined && synced !== undefined && localHash !== synced) return 'skipped-dirty';
    if (localHash === h) { maps.settings[key] = h; return 'noop'; }
    setPath(state, SINGLETON_SLICES[key], value);
    maps.settings[key] = h;
    return 'applied';
  }
  function replaceFromServer(state, rows, settings) {
    const bySlice = {};
    (rows || []).forEach(r => {
      if (!ARRAY_SLICES[r.slice]) return;
      (bySlice[r.slice] = bySlice[r.slice] || []).push(withId(r.data, r.id));
    });
    Object.keys(ARRAY_SLICES).forEach(slice => setPath(state, ARRAY_SLICES[slice], bySlice[slice] || []));
    (settings || []).forEach(s => { if (SINGLETON_SLICES[s.key]) setPath(state, SINGLETON_SLICES[s.key], s.value); });
  }
  function collectAll(state) {
    const d = diffState(state, { records: {}, settings: {} });
    return { records: d.upserts, settings: d.settings };
  }
  return { ARRAY_SLICES, SINGLETON_SLICES, getPath, setPath, hashRecord, ensureIds, diffState, commitMaps,
    mapsFromServer, applyRemoteRecord, applyRemoteSetting, replaceFromServer, collectAll };
});
