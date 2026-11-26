// Overdrive Scout's database on the phone (IndexedDB) and the loop that uploads what was filed offline.
// A classic script, not a module: scout.html loads it for the app and sw.js loads the same file with importScripts,
// so a Background Sync with the app closed runs exactly the code the app runs.
//
//   kv      what this account may see, as last read from the server: 'ev.<event id>' = { reports, pits, at },
//           'events.<team id>', 'picks.<event id>', 'pool.<event id>' (team 009), membership, and 'auth' for the worker
//   outbox  one row per unsynced create, edit or delete, keyed by account + kind + record id
//
// Conflict rule (see README, "Offline"): an edit is compared field by field with the copy it started from and the
// copy now on the server. Fields only one side changed are merged. A field both sides changed to different values
// is never overwritten: the entry is parked as a conflict with both versions until a person chooses.
(() => {
  let opening = null;
  const open = () => opening || (opening = new Promise((ok, no) => {
    const r = indexedDB.open('od-scout', 1);
    r.onupgradeneeded = () => { r.result.createObjectStore('kv'); r.result.createObjectStore('outbox', { keyPath: 'key' }); };
    r.onsuccess = () => ok(r.result);
    r.onerror = () => { opening = null; no(r.error); };
  }));
  const run = async (store, mode, fn) => {
    const db = await open();
    return new Promise((ok, no) => {
      const t = db.transaction(store, mode), req = fn(t.objectStore(store));
      t.oncomplete = () => ok(req && req.result);
      t.onerror = t.onabort = () => no(t.error || new Error('This device could not save the entry. Its storage is full or blocked.'));
    });
  };
  const get = (store, key) => run(store, 'readonly', (s) => s.get(key));
  const all = (store) => run(store, 'readonly', (s) => s.getAll());
  const keys = (store) => run(store, 'readonly', (s) => s.getAllKeys());
  const put = (store, value, key) => run(store, 'readwrite', (s) => s.put(value, key));
  const del = (store, key) => run(store, 'readwrite', (s) => s.delete(key));
  const clear = (store) => run(store, 'readwrite', (s) => s.clear());
  // read-modify-write of one outbox item in a single transaction, so an edit the scout saves while an upload is
  // running is never overwritten by the upload's older copy. fn(stored) returns the new value, null to delete it, or
  // undefined to leave it alone; resolves to what fn returned.
  const swap = async (key, fn) => {
    const db = await open();
    return new Promise((ok, no) => {
      const t = db.transaction('outbox', 'readwrite'), s = t.objectStore('outbox'), r = s.get(key); let out;
      r.onsuccess = () => { out = fn(r.result); if (out === null) s.delete(key); else if (out !== undefined) s.put(out); };
      t.oncomplete = () => ok(out);
      t.onerror = t.onabort = () => no(t.error || new Error('This device could not save the entry. Its storage is full or blocked.'));
    });
  };
  // only if it is still the version this upload sent (undefined: it was edited or discarded meanwhile)
  const ifCurrent = (item, next) => swap(item.key, (v) => (v && v.mid === item.mid ? next && { ...next, attempted: !!(next.attempted || v.attempted) } : undefined));
  // the server was reached but could not answer (overloaded, restarting, pool exhausted, deadlock): nothing was
  // refused, so the entry waits and is tried again later instead of being parked as an error for the scout
  const busy = (e) => !!e && (!!e.busy || [408, 425, 429, 502, 503, 504].includes(e.status) || (e.status >= 520 && e.status <= 530)
    || /^(PGRST00[0-3]|08\d{3}|40001|40P01|53\d{3}|55P03|57014|57P0[1-3])$/.test(e.code || ''));

  const uuid = () => (crypto.randomUUID ? crypto.randomUUID()
    : '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, (c) => (c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (c / 4)))).toString(16)));
  const robotKey = (n) => String(n || '').replace(/^0+/, '') || '0';

  // the server function and arguments that replay one outbox item
  function rpcOf(item) {
    const { kind, row, base, mid } = item;
    if (kind === 'event') return ['scout_push_event', { e: row }];
    if (kind === 'report') return ['scout_push_report', { r: row, base, rev: mid }];
    if (kind === 'pit') return ['scout_push_pit', { p: row, base, rev: mid }];
    if (kind === 'picks') return ['scout_push_picks', { p: row, base, rev: mid }];
    return ['scout_push_delete', { rid: row.id, base }];
  }

  // what a record is made of, one entry per field that can be edited on its own
  const ROW_FIELDS = ['event_id', 'match_type', 'match_number', 'robot_number', 'alliance', 'station'];
  function fieldsOf(kind, row) {
    const out = {};
    if (!row) return out;
    if (kind === 'picks') { out.data = row.data; return out; }
    if (kind === 'report') for (const k of ROW_FIELDS) out[k] = row[k];
    for (const [k, v] of Object.entries(row.data || {})) if (k !== 'v') out[`data.${k}`] = v;
    return out;
  }
  const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  // three-way merge of an edited row against the server's newer copy: { row } when nothing collides, else { fields }.
  // prefer 'mine' settles every collision in this phone's favour (the scout chose "Keep mine").
  function merge(kind, mine, snap, server, prefer) {
    const m = fieldsOf(kind, mine), b = fieldsOf(kind, snap), s = fieldsOf(kind, server);
    const row = { ...server, data: kind === 'picks' ? server.data : { ...(server.data || {}) } }, clash = [];
    for (const k of new Set([...Object.keys(m), ...Object.keys(b), ...Object.keys(s)])) {
      const mineChanged = !same(m[k], b[k]), theirsChanged = !same(s[k], b[k]);
      if (!mineChanged) continue;
      if (theirsChanged && !same(m[k], s[k]) && prefer !== 'mine') { clash.push(k); continue; }
      if (k === 'data') row.data = m[k];
      else if (k.startsWith('data.')) { if (m[k] === undefined) delete row.data[k.slice(5)]; else row.data[k.slice(5)] = m[k]; }
      else row[k] = m[k];
    }
    if (clash.length) return { fields: clash };
    const keep = kind === 'report' ? ['id', 'team_id', ...ROW_FIELDS, 'data'] : kind === 'pit' ? ['id', 'team_id', 'event_id', 'robot_number', 'data'] : ['id', 'team_id', 'event_id', 'data'];
    return { row: Object.fromEntries(keep.map((k) => [k, k === 'id' && kind === 'picks' ? server.event_id : row[k]])) };
  }

  // keep the phone's copy of the server in step with what a push just changed there
  async function applyRow(item, row) {
    const { kind } = item, touched = [];
    const edit = async (key, fallback, fn) => { const v = (await get('kv', key)) || fallback; fn(v); await put('kv', v, key); touched.push(key); };
    if (kind === 'event' && row) {
      await edit(`events.${row.team_id}`, [], (list) => { const i = list.findIndex((e) => e.id === row.id); if (i >= 0) list[i] = row; else list.unshift(row); });
    } else if (kind === 'picks' && row) {
      await put('kv', { data: row.data, updated_at: row.updated_at }, `picks.${row.event_id}`); touched.push(`picks.${row.event_id}`);
    } else if (kind === 'report' || kind === 'pit' || kind === 'del') {
      const eventId = (row || item.row).event_id, list = kind === 'pit' ? 'pits' : 'reports', id = (row || item.row).id;
      if (eventId) await edit(`ev.${eventId}`, { reports: [], pits: [], at: null }, (c) => {
        c[list] = (c[list] || []).filter((x) => x.id !== id && !(kind === 'pit' && robotKey(x.robot_number) === robotKey(row.robot_number)));
        if (row) c[list].push(row);
      });
    }
    return touched;
  }

  // Upload one account's waiting items: events first (reports are filed to them), then oldest first.
  // send(item) resolves to the server's reply, or throws with .offline / .auth set when nothing can be sent now
  // (an error carrying a 5xx .status or a transient Postgres .code also stops the run: see busy()).
  // Items parked with an error are skipped unless retry is set; conflicts always wait for a person.
  async function push(send, { uid, team, retry = false } = {}) {
    const out = { sent: 0, stop: null, touched: new Set() };
    const items = (await all('outbox')).filter((x) => x.uid === uid).sort((a, b) => (b.kind === 'event') - (a.kind === 'event') || a.at - b.at);
    for (let item of items) {
      if (item.conflict || (item.error && !retry)) continue;
      if (item.team !== team) { await ifCurrent(item, { ...item, error: 'You are no longer on the team this was filed for.' }); continue; }
      for (let attempt = 0; attempt < 3; attempt++) {
        let res;
        // from here on this record may exist on the server (the app must send a delete for it, not just forget it)
        if (!item.attempted) { item.attempted = true; await swap(item.key, (v) => (v && !v.attempted ? { ...v, attempted: true } : undefined)); }
        try { res = await send(item); } catch (e) {
          if (e.offline || e.auth) { out.stop = e.offline ? 'offline' : 'auth'; return out; }
          if (busy(e)) { out.stop = 'busy'; return out; }
          await ifCurrent(item, { ...item, error: e.message || 'The server refused this entry.', tries: (item.tries || 0) + 1 });
          break;
        }
        if (res.status === 'ok') {
          const current = (await ifCurrent(item, null)) !== undefined;       // false: edited or discarded while in flight
          if (current || !(await get('outbox', item.key))) for (const k of await applyRow(item, res.row)) out.touched.add(k);
          out.sent++;
          break;
        }
        const now = await get('outbox', item.key);
        if (!now || now.mid !== item.mid) break;
        const server = res.server;
        // the server copy is this phone's own earlier attempt (its reply was lost): carry on from it
        const own = server && [...(item.revs || []), item.mid].includes(server.client_rev);
        const merged = !server || item.kind === 'del' || own ? null : merge(item.kind, item.row, item.snap, server);
        if (own || (merged && merged.row)) {
          const next = { ...item, row: merged ? merged.row : item.row, base: server.updated_at, snap: server, revs: [...(item.revs || []), item.mid], mid: uuid(), error: null };
          if ((await ifCurrent(item, next)) === undefined) break;
          item = next;
          continue;
        }
        await ifCurrent(item, { ...item, conflict: { server, fields: merged ? merged.fields : [] }, error: null });
        break;
      }
    }
    return out;
  }

  self.OdOutbox = { get, all, keys, put, del, clear, swap, busy, uuid, rpcOf, merge, applyRow, push };
})();
