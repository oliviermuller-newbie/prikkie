// Overlap demo: dezelfde API als de Worker, maar in de browser. Alleen voor de demo-build.
(function () {
  const KEY = 'prikkie-demo-v5';
  const rid = (n = 10) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => 'abcdefghijkmnpqrstuvwxyz23456789'[b % 32]).join('');
  const now = () => new Date().toISOString();
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  let db;
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(db)); } catch {} };
  const load = () => { try { return JSON.parse(localStorage.getItem(KEY) || 'null'); } catch { return null; } };
  const invOf = (pid) => db.invitees.filter((i) => i.pollId === pid);
  const pollOf = (id) => db.polls.find((p) => p.id === id);

  function mkPoll(o) {
    const p = { id: rid(8), openToken: rid(10), title: o.title, type: o.type || '', goal: o.goal || '', agenda: o.agenda || [], prep: o.prep || [], tip: o.tip || '',
      durationMin: o.durationMin || 60, location: o.location || '', meet: !!o.meet, slots: o.slots, status: 'open', bookedSlot: null, bookedReason: null,
      autoBook: o.autoBook ?? true, deadline: o.deadline || null, createdAt: now() };
    db.polls.unshift(p); return p;
  }
  function mkInv(p, name) { const i = { id: rid(8), pollId: p.id, token: rid(12), name, email: '', votes: {}, createdAt: now() }; db.invitees.push(i); return i; }
  function seed() {
    db = { settings: { ownerName: 'Alex', ownerEmail: '', about: '', dayStart: '10:00', dayEnd: '16:30', days: [1, 2, 3, 4, 5], autoBook: true, slotCount: 6 }, polls: [], invitees: [] };
    save();
  }
  function autoBook(p) {
    const d = decideAutoBook(p, invOf(p.id));
    if (d) { Object.assign(p, { status: 'booked', bookedSlot: d.slotId, bookedReason: d.reason }); return true; }
    return false;
  }
  function view(p, me) {
    const inv = invOf(p.id); const board = slotBoard(p.slots, inv);
    return { ...p, host: db.settings.ownerName, slots: board.map((b) => ({ id: b.id, start: b.start, end: b.end, out: b.out, past: b.past, yes: b.yes.map((x) => x.name), no: b.no.map((x) => x.name) })),
      people: inv.map((i) => ({ name: i.name, done: isDone(i, board), me: me && i.id === me.id })), me: me ? { name: me.name, email: me.email, votes: { ...me.votes } } : null };
  }
  const err = (m, s = 400) => { const e = new Error(m); e.status = s; throw e; };

  db = load(); if (!db) seed();
  window.demoReset = () => { try { localStorage.removeItem(KEY); } catch {} seed(); };

  window.demoApi = async function (method, path, body = {}) {
    await wait(100);
    let m;
    if (path === '/api/me') return { owner: true, features: { google: false, ai: false, mail: false }, settings: db.settings };
    if (path === '/api/settings') { Object.assign(db.settings, body); save(); return { ok: true }; }
    if (path === '/api/suggest') {
      const s = db.settings;
      const busy = (body.exclude || []).map((x) => ({ start: x.start, end: x.end }));
      return { source: 'werktijden', slots: suggestSlots({ from: body.from, to: body.to, durationMin: body.durationMin, daypart: body.daypart, dayStart: s.dayStart, dayEnd: s.dayEnd, days: s.days, busy, count: body.count || s.slotCount }) };
    }
    if (path === '/api/polls' && method === 'GET') return db.polls.filter((p) => p.status !== 'cancelled').map((p) => {
      const inv = invOf(p.id); const board = slotBoard(p.slots, inv);
      return { ...p, total: inv.length, done: inv.filter((i) => isDone(i, board)).length, left: board.filter((b) => !b.out).length, best: rankBoard(board).find((b) => !b.out) || null };
    });
    if (path === '/api/polls' && method === 'POST') { const p = mkPoll(body); for (const x of body.people || []) mkInv(p, x.name); save(); return { id: p.id }; }
    if ((m = path.match(/^\/api\/polls\/([\w-]+)(\/book|\/cancel|\/invitees|\/slots)?$/))) {
      const p = pollOf(m[1]); if (!p) err('Niet gevonden', 404);
      const inv = invOf(p.id);
      if (!m[2] && method === 'GET') { const board = slotBoard(p.slots, inv); return { ...p, invitees: inv.map((i) => ({ ...i, done: isDone(i, board) })), board: rankBoard(board), origin: '' }; }
      if (!m[2] && method === 'PATCH') { Object.assign(p, body); autoBook(p); save(); return { ok: true }; }
      if (m[2] === '/book') { Object.assign(p, { status: 'booked', bookedSlot: body.slotId, bookedReason: 'vastgelegd door ' + db.settings.ownerName }); save(); return { ok: true }; }
      if (m[2] === '/cancel') { p.status = 'cancelled'; save(); return { ok: true }; }
      if (m[2] === '/invitees') { const i = mkInv(p, body.name); save(); return { token: i.token }; }
      if (m[2] === '/slots') { p.slots.push(...body.slots.map((s, i) => ({ ...s, id: 'n' + Date.now().toString(36) + i }))); save(); return { added: body.slots.length }; }
    }
    if ((m = path.match(/^\/api\/j\/([\w-]+)$/))) {
      const p = db.polls.find((x) => x.openToken === m[1]); if (!p) err('Deze link bestaat niet (meer)', 404);
      if (method === 'GET') return { ...view(p, null), names: invOf(p.id).map((i) => i.name) };
      const n = String(body.name || '').trim(); if (!n) err('Vul je naam in');
      const ex = invOf(p.id).find((i) => i.name.toLowerCase() === n.toLowerCase() && !Object.keys(i.votes).length);
      const i = ex || mkInv(p, n); save(); return { token: i.token };
    }
    if ((m = path.match(/^\/api\/p\/([\w-]+)(\/vote)?$/))) {
      const me = db.invitees.find((i) => i.token === m[1]); if (!me) err('Deze uitnodiging bestaat niet (meer)', 404);
      const p = pollOf(me.pollId);
      if (m[2] && method === 'POST') {
        if (p.status !== 'open') err('Het moment ligt al vast', 409);
        if (body.vote) me.votes[body.slotId] = body.vote; else delete me.votes[body.slotId];
        autoBook(p); save();
      } else if (method === 'POST') { if ('email' in body) me.email = body.email; save(); }
      return view(p, me);
    }
    err('Niet gevonden', 404);
  };
})();
