const test = require('node:test');
const assert = require('node:assert/strict');
const D = require('../public/js/sync-diff.js');

function freshState() {
  return {
    ideas: [{ id: 'a', title: 'one' }, { id: 'b', title: 'two' }], goals: [], context: 'hello',
    team: { members: [{ id: 'm1', name: 'jess' }], ooo: [], events: [], ui: { calMonth: null } },
    socialUI: { mode: 'status' }, currentUser: 'jess'
  };
}
const empty = () => ({ records: {}, settings: {} });

test('hashRecord is stable across key order and ignores _cloud keys', () => {
  assert.equal(D.hashRecord({ a: 1, b: [1, { c: 2 }] }), D.hashRecord({ b: [1, { c: 2 }], a: 1 }));
  assert.equal(D.hashRecord({ a: 1, _cloudId: 'x' }), D.hashRecord({ a: 1 }));
  assert.notEqual(D.hashRecord({ a: 1 }), D.hashRecord({ a: 2 }));
});

test('first diff upserts everything and every mapped singleton', () => {
  const d = D.diffState(freshState(), empty());
  const keys = d.upserts.map(u => u.slice + ':' + u.id).sort();
  assert.deepEqual(keys, ['ideas:a', 'ideas:b', 'teamMembers:m1']);
  assert.ok(d.settings.find(s => s.key === 'context' && s.value === 'hello'));
  assert.ok(d.settings.find(s => s.key === 'socialUI'));
  assert.equal(d.deletes.length, 0);
  assert.equal(d.upserts.find(u => u.id === 'a').data.title, 'one');
});

test('second diff after commit is a no-op; a change yields one upsert; removal yields one delete', () => {
  const s = freshState();
  const d1 = D.diffState(s, empty());
  const maps = D.commitMaps(empty(), d1.nextMaps, { records: d1.upserts, settings: d1.settings.map(x => x.key) });
  const d2 = D.diffState(s, maps);
  assert.equal(d2.upserts.length + d2.deletes.length + d2.settings.length, 0);
  s.ideas[0].title = 'changed';
  s.ideas = s.ideas.filter(i => i.id !== 'b');
  const d3 = D.diffState(s, maps);
  assert.deepEqual(d3.upserts.map(u => u.id), ['a']);
  assert.deepEqual(d3.deletes, [{ slice: 'ideas', id: 'b' }]);
});

test('commitMaps only advances applied ids so failed pushes retry', () => {
  const s = freshState();
  const d1 = D.diffState(s, empty());
  const maps = D.commitMaps(empty(), d1.nextMaps, { records: [{ slice: 'ideas', id: 'a' }], settings: [] });
  const d2 = D.diffState(s, maps);
  assert.deepEqual(d2.upserts.map(u => u.slice + ':' + u.id).sort(), ['ideas:b', 'teamMembers:m1']);
  assert.equal(d2.settings.length, 3); // context, socialUI, teamUi
});

test('commitMaps drops a deleted id from the map', () => {
  const s = freshState();
  const d1 = D.diffState(s, empty());
  let maps = D.commitMaps(empty(), d1.nextMaps, { records: d1.upserts, settings: d1.settings.map(x => x.key) });
  s.ideas = s.ideas.filter(i => i.id !== 'b');
  const d2 = D.diffState(s, maps);
  maps = D.commitMaps(maps, d2.nextMaps, { records: d2.deletes, settings: [] });
  assert.ok(!('b' in maps.records.ideas));
  assert.equal(D.diffState(s, maps).deletes.length, 0);
});

test('ensureIds assigns ids to records that lack one', () => {
  const s = freshState(); s.goals.push({ name: 'no id' });
  let n = 0; const count = D.ensureIds(s, () => 'gen' + (++n));
  assert.equal(count, 1); assert.equal(s.goals[0].id, 'gen1');
});

test('applyRemoteRecord inserts, replaces, removes, and skips dirty local records', () => {
  const s = freshState();
  const d1 = D.diffState(s, empty());
  const maps = D.commitMaps(empty(), d1.nextMaps, { records: d1.upserts, settings: d1.settings.map(x => x.key) });
  assert.equal(D.applyRemoteRecord(s, maps, 'ideas', 'c', { id: 'c', title: 'new' }, false), 'applied');
  assert.equal(s.ideas.length, 3);
  assert.equal(D.applyRemoteRecord(s, maps, 'ideas', 'a', { id: 'a', title: 'server' }, false), 'applied');
  assert.equal(s.ideas.find(i => i.id === 'a').title, 'server');
  assert.equal(D.applyRemoteRecord(s, maps, 'ideas', 'a', { id: 'a', title: 'server' }, false), 'noop');
  s.ideas.find(i => i.id === 'a').title = 'local edit';
  assert.equal(D.applyRemoteRecord(s, maps, 'ideas', 'a', { id: 'a', title: 'server2' }, false), 'skipped-dirty');
  assert.equal(D.applyRemoteRecord(s, maps, 'ideas', 'b', null, true), 'applied');
  assert.ok(!s.ideas.find(i => i.id === 'b'));
  assert.equal(D.applyRemoteRecord(s, maps, 'teamMembers', 'm2', { id: 'm2', name: 'addison' }, false), 'applied');
  assert.equal(s.team.members.length, 2);
  assert.equal(D.applyRemoteRecord(s, maps, 'notASlice', 'x', {}, false), 'noop');
});

test('applyRemoteSetting and replaceFromServer', () => {
  const s = freshState();
  const maps = D.mapsFromServer([], []);
  assert.equal(D.applyRemoteSetting(s, maps, 'context', 'from server'), 'applied');
  assert.equal(s.context, 'from server');
  assert.equal(D.applyRemoteSetting(s, maps, 'context', 'from server'), 'noop');
  s.context = 'local dirty';
  assert.equal(D.applyRemoteSetting(s, maps, 'context', 'server again'), 'skipped-dirty');
  D.replaceFromServer(s,
    [{ slice: 'ideas', id: 'z', data: { id: 'z', title: 'only' } }, { slice: 'teamOoo', id: 'o1', data: { id: 'o1' } }],
    [{ key: 'teamUi', value: { calMonth: '2026-08' } }]);
  assert.deepEqual(s.ideas.map(i => i.id), ['z']);
  assert.equal(s.team.ooo.length, 1);
  assert.equal(s.team.ui.calMonth, '2026-08');
  assert.equal(s.currentUser, 'jess');
});

test('mapsFromServer marks pulled rows clean so the next diff is empty', () => {
  const s = freshState();
  const rows = [{ slice: 'ideas', id: 'a', data: { id: 'a', title: 'one' } }, { slice: 'ideas', id: 'b', data: { id: 'b', title: 'two' } }, { slice: 'teamMembers', id: 'm1', data: { id: 'm1', name: 'jess' } }];
  const settings = [{ key: 'context', value: 'hello' }, { key: 'socialUI', value: { mode: 'status' } }, { key: 'teamUi', value: { calMonth: null } }];
  const maps = D.mapsFromServer(rows, settings);
  const d = D.diffState(s, maps);
  assert.equal(d.upserts.length + d.deletes.length + d.settings.length, 0);
});

test('collectAll returns every record and singleton', () => {
  const all = D.collectAll(freshState());
  assert.equal(all.records.length, 3);
  assert.ok(all.settings.find(x => x.key === 'context'));
});
