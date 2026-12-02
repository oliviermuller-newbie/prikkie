// Overlap — Cloudflare Worker (API, Google-koppeling, cron)

import { suggestSlots, slotBoard, isDone, rankBoard, decideAutoBook, todayLocal, addDays, utcToLocal } from './slots.js';
import {
  googleEnabled, googleAuthUrl, googleExchange, googleAccessToken, googleFreeBusy, googleCreateEvent,
  decodeIdToken, aiEnabled, aiStructure, mailEnabled, sendMail, mailHtml, buildIcs,
} from './integrations.js';

const DEFAULTS = {
  ownerName: '', ownerEmail: '', about: '', dayStart: '10:00', dayEnd: '16:30',
  days: [1, 2, 3, 4, 5], autoBook: true, slotCount: 6, meetDefault: true,
};

// Database wordt bij de eerste aanvraag zelf aangemaakt: geen losse migratiestap nodig.
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS polls (id TEXT PRIMARY KEY, open_token TEXT UNIQUE NOT NULL, title TEXT NOT NULL, type TEXT DEFAULT '', goal TEXT DEFAULT '', agenda_json TEXT DEFAULT '[]', prep_json TEXT DEFAULT '[]', tip TEXT DEFAULT '', duration_min INTEGER NOT NULL, note TEXT DEFAULT '', location TEXT DEFAULT '', meet INTEGER DEFAULT 0, slots_json TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', booked_slot TEXT, booked_reason TEXT, event_link TEXT, meet_link TEXT, auto_book INTEGER DEFAULT 1, deadline TEXT, owner_notified INTEGER DEFAULT 0, created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS invitees (id TEXT PRIMARY KEY, poll_id TEXT NOT NULL, token TEXT UNIQUE NOT NULL, name TEXT NOT NULL, email TEXT DEFAULT '', votes_json TEXT DEFAULT '{}', comment TEXT DEFAULT '', responded_at TEXT, reminded_count INTEGER DEFAULT 0, last_reminded_at TEXT, created_at TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_invitees_poll ON invitees(poll_id)`,
  `CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL, pass_hash TEXT, google_sub TEXT, created_at TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS user_settings (user_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (user_id, key))`,
  `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
];
const MIGRATIONS = [`ALTER TABLE polls ADD COLUMN user_id TEXT`, `CREATE INDEX IF NOT EXISTS idx_polls_user ON polls(user_id)`];
let schemaReady = false;
async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.batch(SCHEMA.map((q) => env.DB.prepare(q)));
  for (const q of MIGRATIONS) { try { await env.DB.prepare(q).run(); } catch {} }
  schemaReady = true;
}

/* ---------------- kleine helpers ---------------- */

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers } });
const fail = (msg, status = 400) => json({ error: msg }, status);
const nowIso = () => new Date().toISOString();

function rid(bytes = 12) {
  const a = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...a)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function body(req) { try { return await req.json(); } catch { return {}; } }
const clean = (s, max = 200) => String(s ?? '').trim().slice(0, max);
const cleanEmail = (s) => { const e = clean(s, 120).toLowerCase(); return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e) ? e : ''; };

function cookies(req) {
  const out = {};
  for (const part of (req.headers.get('cookie') || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
async function hmac(secret, msg) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg));
  return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
// Sessiegeheim: uit SESSION_SECRET, of eenmalig zelf gegenereerd en bewaard.
let cachedSecret = null;
async function secretOf(env) {
  if (env.SESSION_SECRET) return env.SESSION_SECRET;
  if (cachedSecret) return cachedSecret;
  let row = await env.DB.prepare("SELECT value FROM meta WHERE key = 'session_secret'").first();
  if (!row) { await env.DB.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('session_secret', ?)").bind(rid(32)).run(); row = await env.DB.prepare("SELECT value FROM meta WHERE key = 'session_secret'").first(); }
  return (cachedSecret = row.value);
}
async function currentUser(req, env) {
  const v = cookies(req).pk_s;
  if (!v) return null;
  const [uid, exp, sig] = v.split('.');
  if (!uid || !exp || !sig || Date.now() > +exp) return null;
  if (!safeEqual(sig, await hmac(await secretOf(env), uid + '.' + exp))) return null;
  return env.DB.prepare('SELECT id, email, name FROM users WHERE id = ?').bind(uid).first();
}
async function sessionCookie(env, uid) {
  const exp = Date.now() + 90 * 24 * 3600e3;
  return `pk_s=${uid}.${exp}.${await hmac(await secretOf(env), uid + '.' + exp)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${90 * 24 * 3600}`;
}
// Wachtwoorden: PBKDF2-SHA256 met zout.
async function hashPassword(pw, saltB64) {
  const salt = saltB64 ? Uint8Array.from(atob(saltB64), (c) => c.charCodeAt(0)) : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pw), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 100000 }, key, 256);
  const b64 = (u) => btoa(String.fromCharCode(...new Uint8Array(u)));
  return `pbkdf2$${b64(salt)}$${b64(bits)}`;
}
async function checkPassword(pw, stored) {
  if (!stored || !stored.startsWith('pbkdf2$')) return false;
  const [, salt] = stored.split('$');
  return safeEqual(await hashPassword(pw, salt), stored);
}
async function createUser(env, { email, name, passHash = null, googleSub = null }) {
  const id = rid(9);
  await env.DB.prepare('INSERT INTO users (id, email, name, pass_hash, google_sub, created_at) VALUES (?,?,?,?,?,?)').bind(id, email, name, passHash, googleSub, nowIso()).run();
  return { id, email, name };
}

/* ---------------- opslag ---------------- */

async function getSettings(env, uid) {
  const s = { ...DEFAULTS };
  if (!uid) return s;
  const u = await env.DB.prepare('SELECT email, name FROM users WHERE id = ?').bind(uid).first();
  if (u) { s.ownerName = u.name; s.ownerEmail = u.email; }
  const rows = (await env.DB.prepare('SELECT key, value FROM user_settings WHERE user_id = ?').bind(uid).all()).results || [];
  for (const r of rows) { try { s[r.key] = JSON.parse(r.value); } catch { s[r.key] = r.value; } }
  return s;
}
async function setSetting(env, uid, key, value) {
  await env.DB.prepare('INSERT INTO user_settings (user_id, key, value) VALUES (?, ?, ?) ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value').bind(uid, key, JSON.stringify(value)).run();
}
const parse = (s, d) => { try { return JSON.parse(s); } catch { return d; } };
function mapPoll(r) {
  return {
    id: r.id, openToken: r.open_token, title: r.title, type: r.type, goal: r.goal, agenda: parse(r.agenda_json, []), prep: parse(r.prep_json, []),
    tip: r.tip, durationMin: r.duration_min, note: r.note, location: r.location, meet: !!r.meet, slots: parse(r.slots_json, []),
    status: r.status, bookedSlot: r.booked_slot, bookedReason: r.booked_reason, eventLink: r.event_link, meetLink: r.meet_link,
    autoBook: !!r.auto_book, deadline: r.deadline, ownerNotified: !!r.owner_notified, createdAt: r.created_at, userId: r.user_id,
  };
}
function mapInvitee(r) {
  return { id: r.id, token: r.token, name: r.name, email: r.email, votes: parse(r.votes_json, {}), respondedAt: r.responded_at, remindedCount: r.reminded_count, createdAt: r.created_at };
}
async function loadPoll(env, id) { const r = await env.DB.prepare('SELECT * FROM polls WHERE id = ?').bind(id).first(); return r ? mapPoll(r) : null; }
async function loadInvitees(env, pollId) {
  return ((await env.DB.prepare('SELECT * FROM invitees WHERE poll_id = ? ORDER BY created_at').bind(pollId).all()).results || []).map(mapInvitee);
}
async function addInvitee(env, pollId, name, email = '') {
  const token = rid(12), id = rid(8);
  await env.DB.prepare('INSERT INTO invitees (id, poll_id, token, name, email, created_at) VALUES (?,?,?,?,?,?)').bind(id, pollId, token, name, email, nowIso()).run();
  return { id, token };
}

/* ---------------- domein ---------------- */

const fmtSlot = (slot) => {
  const a = utcToLocal(Date.parse(slot.start)), b = utcToLocal(Date.parse(slot.end));
  const d = new Date(a.date + 'T12:00:00Z').toLocaleDateString('nl-NL', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
  return `${d}, ${a.time}–${b.time}`;
};
async function ownerAccessToken(env, uid) {
  const s = await getSettings(env, uid);
  if (!googleEnabled(env) || !s.googleRefresh) return null;
  try { return await googleAccessToken(env, s.googleRefresh); } catch { return null; }
}
function eventDescription(poll, origin) {
  return [
    poll.goal && 'Doel: ' + poll.goal,
    poll.agenda?.length && 'Agenda:\n' + poll.agenda.map((a) => `• ${a.item} (${a.min} min)`).join('\n'),
    poll.prep?.length && 'Voorbereiding:\n' + poll.prep.map((x) => '• ' + x).join('\n'),
    poll.note, `Gepland met Overlap: ${origin}/`,
  ].filter(Boolean).join('\n\n');
}

async function bookPoll(env, origin, poll, invitees, slotId, reason) {
  const slot = poll.slots.find((s) => s.id === slotId);
  if (!slot) throw new Error('Onbekend moment');
  const s = await getSettings(env, poll.userId);
  let eventLink = '', meetLink = '', viaGoogle = false;
  const description = eventDescription(poll, origin);
  const token = await ownerAccessToken(env, poll.userId);
  if (token) {
    try {
      const ev = await googleCreateEvent(token, { title: poll.title, description, location: poll.location, start: slot.start, end: slot.end, attendees: invitees.map((i) => i.email).filter(Boolean), meet: poll.meet });
      eventLink = ev.htmlLink; meetLink = ev.meet; viaGoogle = true;
    } catch (e) { console.log('google event failed', e.message); }
  }
  await env.DB.prepare('UPDATE polls SET status = ?, booked_slot = ?, booked_reason = ?, event_link = ?, meet_link = ? WHERE id = ?')
    .bind('booked', slotId, reason || 'vastgelegd door ' + s.ownerName, eventLink, meetLink, poll.id).run();
  if (!viaGoogle) {
    const ics = buildIcs({ uid: poll.id, title: poll.title, description, location: poll.location, start: slot.start, end: slot.end, organizer: s.ownerEmail });
    for (const i of invitees.filter((x) => x.email)) {
      await sendMail(env, { to: i.email, subject: `Staat vast: ${poll.title}`, ics, html: mailHtml(`${poll.title} staat vast`, [fmtSlot(slot)], { label: 'Bekijk', url: `${origin}/p/${i.token}` }) });
    }
  }
  if (s.ownerEmail) await sendMail(env, { to: s.ownerEmail, subject: `Vastgelegd: ${poll.title}`, html: mailHtml('Je afspraak staat vast', [`${poll.title} — ${fmtSlot(slot)}`, `Reden: ${reason || 'zelf gekozen'}`], { label: 'Open Overlap', url: `${origin}/` }) });
  return { slot, eventLink, meetLink, viaGoogle };
}

async function afterVote(env, origin, pollId) {
  const poll = await loadPoll(env, pollId);
  if (!poll || poll.status !== 'open') return null;
  const invitees = await loadInvitees(env, pollId);
  const d = decideAutoBook(poll, invitees);
  if (d) return bookPoll(env, origin, poll, invitees, d.slotId, d.reason);
  // Alles afgevallen, of iedereen klaar zonder match: één seintje naar de organisator.
  const board = slotBoard(poll.slots, invitees);
  const allOut = board.every((b) => b.out);
  const allDone = invitees.length && invitees.every((i) => isDone(i, board));
  if ((allOut || allDone) && !poll.ownerNotified) {
    await env.DB.prepare('UPDATE polls SET owner_notified = 1 WHERE id = ?').bind(poll.id).run();
    const s = await getSettings(env, poll.userId);
    if (s.ownerEmail) await sendMail(env, { to: s.ownerEmail, subject: `${allOut ? 'Alle momenten vallen af' : 'Iedereen heeft gekozen'}: ${poll.title}`, html: mailHtml(allOut ? 'Tijd voor nieuwe momenten' : 'Tijd om te prikken', [allOut ? 'Op elk voorgesteld moment kan iemand niet. Voeg met één tik nieuwe momenten toe.' : 'Kies het moment dat het beste past.'], { label: 'Open Overlap', url: `${origin}/` }) });
  }
  return null;
}

// Wat een genodigde ziet: wie op welk moment kan of niet, zonder e-mailadressen.
function publicView(poll, invitees, me, settings) {
  const board = slotBoard(poll.slots, invitees);
  return {
    title: poll.title, type: poll.type, goal: poll.goal, agenda: poll.agenda, durationMin: poll.durationMin, note: poll.note,
    location: poll.location, meet: poll.meet, status: poll.status, bookedSlot: poll.bookedSlot, meetLink: poll.meetLink,
    deadline: poll.deadline, host: settings.ownerName,
    slots: board.map((b) => ({ id: b.id, start: b.start, end: b.end, out: b.out, past: b.past, yes: b.yes.map((x) => x.name), no: b.no.map((x) => x.name) })),
    people: invitees.map((i) => ({ name: i.name, done: isDone(i, board), me: me && i.id === me.id })),
    me: me ? { name: me.name, email: me.email, votes: me.votes } : null,
  };
}

/* ---------------- router ---------------- */

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const origin = env.APP_URL || url.origin;
    const path = url.pathname;
    const m = req.method;
    if (!path.startsWith('/api/') && !path.startsWith('/auth/')) return env.ASSETS.fetch(req);
    try {
      await ensureSchema(env);

      /* ----- account ----- */
      if (path === '/api/signup' && m === 'POST') {
        const b = await body(req);
        const email = cleanEmail(b.email), name = clean(b.name, 60), pw = String(b.password || '');
        if (!email) return fail('Vul een geldig e-mailadres in');
        if (!name) return fail('Vul je naam in');
        if (pw.length < 8) return fail('Kies een wachtwoord van minstens 8 tekens');
        const ex = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first();
        if (ex) return fail('Er is al een account met dit e-mailadres. Log in.', 409);
        const u = await createUser(env, { email, name, passHash: await hashPassword(pw) });
        return json({ ok: true }, 200, { 'set-cookie': await sessionCookie(env, u.id) });
      }
      if (path === '/api/login' && m === 'POST') {
        const b = await body(req);
        const u = await env.DB.prepare('SELECT id, pass_hash, google_sub FROM users WHERE email = ?').bind(cleanEmail(b.email)).first();
        if (u && !u.pass_hash && u.google_sub) return fail('Dit account gebruikt Google. Kies "Ga verder met Google".', 401);
        if (!u || !(await checkPassword(String(b.password || ''), u.pass_hash))) return fail('E-mail of wachtwoord klopt niet', 401);
        return json({ ok: true }, 200, { 'set-cookie': await sessionCookie(env, u.id) });
      }
      if (path === '/api/logout' && m === 'POST') return json({ ok: true }, 200, { 'set-cookie': 'pk_s=; Path=/; Max-Age=0' });
      if (path === '/api/me') {
        const user = await currentUser(req, env);
        const s = user ? await getSettings(env, user.id) : null;
        return json({ owner: !!user, user, features: { google: googleEnabled(env), ai: aiEnabled(env), mail: mailEnabled(env) }, settings: s && { ...s, googleRefresh: undefined, googleConnected: !!s.googleRefresh } });
      }

      /* ----- Google: inloggen of agenda koppelen ----- */
      if (path === '/auth/google/start') {
        if (!googleEnabled(env)) return fail('Google-login is nog niet ingesteld', 400);
        const mode = url.searchParams.get('mode') === 'calendar' ? 'calendar' : 'login';
        const user = await currentUser(req, env);
        if (mode === 'calendar' && !user) return Response.redirect(origin + '/', 302);
        const nonce = rid(9);
        return new Response(null, { status: 302, headers: { location: googleAuthUrl(env, origin, mode, (mode === 'calendar' ? 'c.' : 'l.') + nonce, user?.email || ''), 'set-cookie': `pk_n=${nonce}; Path=/auth; HttpOnly; Secure; SameSite=Lax; Max-Age=900` } });
      }
      if (path === '/auth/google/callback') {
        const [kind, nonce] = (url.searchParams.get('state') || '').split('.');
        if (!nonce || cookies(req).pk_n !== nonce) return Response.redirect(origin + '/?google=verlopen', 302);
        const code = url.searchParams.get('code');
        if (!code) return Response.redirect(origin + '/', 302);
        const tok = await googleExchange(env, origin, code);
        const idt = decodeIdToken(tok.id_token || '');
        if (kind === 'c') {
          const user = await currentUser(req, env);
          if (!user) return Response.redirect(origin + '/', 302);
          if (tok.refresh_token) await setSetting(env, user.id, 'googleRefresh', tok.refresh_token);
          if (idt.email) await setSetting(env, user.id, 'googleEmail', idt.email);
          return Response.redirect(origin + '/?google=ok', 302);
        }
        // Inloggen met Google: bestaand account (op Google-id of geverifieerd e-mailadres) of nieuw account.
        if (!idt.sub || !idt.email) return fail('Google gaf geen e-mailadres terug', 400);
        const email = String(idt.email).toLowerCase();
        let u = await env.DB.prepare('SELECT id FROM users WHERE google_sub = ?').bind(idt.sub).first();
        if (!u && idt.email_verified) {
          u = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first();
          if (u) await env.DB.prepare('UPDATE users SET google_sub = ? WHERE id = ?').bind(idt.sub, u.id).run();
        }
        if (!u) u = await createUser(env, { email, name: clean(idt.given_name || idt.name || email.split('@')[0], 60), googleSub: idt.sub });
        return new Response(null, { status: 302, headers: { location: origin + '/?welkom=1', 'set-cookie': await sessionCookie(env, u.id) } });
      }

      /* ----- genodigden: geen account nodig ----- */
      let mm;
      if ((mm = path.match(/^\/api\/j\/([\w-]{8,64})$/))) {
        const row = await env.DB.prepare('SELECT * FROM polls WHERE open_token = ?').bind(mm[1]).first();
        if (!row) return fail('Deze link bestaat niet (meer)', 404);
        const poll = mapPoll(row);
        const s = await getSettings(env, poll.userId);
        if (m === 'GET') {
          const invitees = await loadInvitees(env, poll.id);
          return json({ ...publicView(poll, invitees, null, s), names: invitees.map((i) => i.name) });
        }
        if (m === 'POST') {
          const n = clean((await body(req)).name, 60);
          if (!n) return fail('Vul je naam in');
          // Nog niet gestemd onder deze naam? Dan neem je die plek over (bv. als de organisator je al had toegevoegd).
          const ex = await env.DB.prepare("SELECT token FROM invitees WHERE poll_id = ? AND lower(name) = lower(?) AND votes_json = '{}'").bind(poll.id, n).first();
          if (ex) return json({ token: ex.token });
          return json({ token: (await addInvitee(env, poll.id, n)).token });
        }
      }
      if ((mm = path.match(/^\/api\/p\/([\w-]{8,64})(\/vote|\/ics)?$/))) {
        const row = await env.DB.prepare('SELECT * FROM invitees WHERE token = ?').bind(mm[1]).first();
        if (!row) return fail('Deze uitnodiging bestaat niet (meer)', 404);
        const me = mapInvitee(row);
        const poll = await loadPoll(env, row.poll_id);
        if (mm[2] === '/ics') {
          if (poll.status !== 'booked') return fail('Nog niet vastgelegd', 404);
          const slot = poll.slots.find((s) => s.id === poll.bookedSlot);
          const ics = buildIcs({ uid: poll.id, title: poll.title, description: eventDescription(poll, origin) + (poll.meetLink ? '\n\n' + poll.meetLink : ''), location: poll.meetLink || poll.location, start: slot.start, end: slot.end });
          return new Response(ics, { headers: { 'content-type': 'text/calendar; charset=utf-8', 'content-disposition': 'attachment; filename="overlap.ics"' } });
        }
        if (mm[2] === '/vote' && m === 'POST') {
          if (poll.status !== 'open') return fail('Het moment ligt al vast', 409);
          const { slotId, vote } = await body(req);
          if (!poll.slots.some((s) => s.id === slotId)) return fail('Onbekend moment');
          const votes = { ...me.votes };
          if (vote === 'yes' || vote === 'no') votes[slotId] = vote; else delete votes[slotId];
          await env.DB.prepare('UPDATE invitees SET votes_json = ?, responded_at = ? WHERE id = ?').bind(JSON.stringify(votes), nowIso(), me.id).run();
          await afterVote(env, origin, poll.id);
        }
        if (m === 'POST' && !mm[2]) {
          const b = await body(req);
          const name = clean(b.name, 60) || me.name;
          const email = 'email' in b ? cleanEmail(b.email) : me.email;
          await env.DB.prepare('UPDATE invitees SET name = ?, email = ? WHERE id = ?').bind(name, email, me.id).run();
        }
        const fresh = await loadPoll(env, poll.id);
        const invitees = await loadInvitees(env, poll.id);
        return json(publicView(fresh, invitees, invitees.find((i) => i.id === me.id), await getSettings(env, fresh.userId)));
      }

      /* ----- organisator ----- */
      const user = await currentUser(req, env);
      if (!user) return fail('Log eerst in', 401);

      if (path === '/api/settings' && m === 'PUT') {
        const b = await body(req);
        if (clean(b.ownerName, 60)) await env.DB.prepare('UPDATE users SET name = ? WHERE id = ?').bind(clean(b.ownerName, 60), user.id).run();
        for (const k of ['about', 'dayStart', 'dayEnd', 'days', 'autoBook', 'slotCount', 'meetDefault']) if (k in b) await setSetting(env, user.id, k, b[k]);
        return json({ ok: true });
      }
      if (path === '/api/google/disconnect' && m === 'POST') {
        await env.DB.prepare("DELETE FROM user_settings WHERE user_id = ? AND key IN ('googleRefresh','googleEmail')").bind(user.id).run();
        return json({ ok: true });
      }
      if (path === '/api/parse' && m === 'POST') {
        if (!aiEnabled(env)) return fail('AI staat uit', 400);
        const b = await body(req);
        const s = await getSettings(env, user.id);
        return json(await aiStructure(env, { text: clean(b.text, 800), about: s.about, current: b.current || null, change: clean(b.change, 300) }));
      }
      if (path === '/api/suggest' && m === 'POST') {
        const b = await body(req);
        const s = await getSettings(env, user.id);
        const from = b.from || addDays(todayLocal(), 1);
        const to = b.to || addDays(from, 13);
        let busy = [], source = 'werktijden';
        const token = await ownerAccessToken(env, user.id);
        if (token) {
          try { busy = await googleFreeBusy(token, new Date(Date.parse(from + 'T00:00:00Z') - 86400e3).toISOString(), new Date(Date.parse(to + 'T23:59:59Z') + 86400e3).toISOString()); source = 'google'; }
          catch (e) { console.log('freebusy failed', e.message); }
        }
        // Momenten die al in het verzoek zitten tellen als bezet, zodat "meer momenten" nieuwe oplevert.
        for (const x of b.exclude || []) if (x?.start && x?.end) busy.push({ start: x.start, end: x.end });
        const slots = suggestSlots({ from, to, durationMin: +b.durationMin || 60, daypart: b.daypart || 'any', dayStart: s.dayStart, dayEnd: s.dayEnd, days: s.days, busy, count: +b.count || s.slotCount });
        return json({ slots, source });
      }
      if (path === '/api/polls' && m === 'GET') {
        const rows = (await env.DB.prepare("SELECT * FROM polls WHERE user_id = ? AND status != 'cancelled' ORDER BY created_at DESC LIMIT 100").bind(user.id).all()).results || [];
        const all = ((await env.DB.prepare("SELECT i.* FROM invitees i JOIN polls p ON p.id = i.poll_id WHERE p.user_id = ? AND p.status != 'cancelled'").bind(user.id).all()).results || []).map((r) => ({ ...mapInvitee(r), pollId: r.poll_id }));
        return json(rows.map((r) => {
          const p = mapPoll(r);
          const inv = all.filter((i) => i.pollId === p.id);
          const board = slotBoard(p.slots, inv);
          return { ...p, total: inv.length, done: inv.filter((i) => isDone(i, board)).length, left: board.filter((b) => !b.out).length, best: rankBoard(board).find((b) => !b.out) || null };
        }));
      }
      if (path === '/api/polls' && m === 'POST') {
        const b = await body(req);
        const slots = (b.slots || []).filter((s) => s && s.start && s.end).slice(0, 20).map((s, i) => ({ id: clean(s.id, 40) || 's' + (i + 1) + '-' + rid(3), start: new Date(s.start).toISOString(), end: new Date(s.end).toISOString() }));
        if (!slots.length) return fail('Kies minstens één moment');
        const s = await getSettings(env, user.id);
        const id = rid(8);
        const agenda = (b.agenda || []).slice(0, 8).map((a) => ({ item: clean(a.item, 120), min: Math.max(1, +a.min || 5) }));
        await env.DB.prepare('INSERT INTO polls (id, user_id, open_token, title, type, goal, agenda_json, prep_json, tip, duration_min, note, location, meet, slots_json, auto_book, deadline, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
          .bind(id, user.id, rid(10), clean(b.title, 80) || 'Afspraak', clean(b.type, 40), clean(b.goal, 300), JSON.stringify(agenda), JSON.stringify((b.prep || []).slice(0, 4).map((x) => clean(x, 160))),
            clean(b.tip, 300), +b.durationMin || 60, clean(b.note, 500), clean(b.location, 120), b.meet ? 1 : 0, JSON.stringify(slots), (b.autoBook ?? s.autoBook) ? 1 : 0, b.deadline || null, nowIso()).run();
        for (const p of (b.people || []).slice(0, 40)) { const n = clean(p.name, 60); if (n) await addInvitee(env, id, n, cleanEmail(p.email)); }
        return json({ id });
      }
      if ((mm = path.match(/^\/api\/polls\/([\w-]+)(\/book|\/cancel|\/invitees|\/slots|\/remind)?$/))) {
        const poll = await loadPoll(env, mm[1]);
        if (!poll || poll.userId !== user.id) return fail('Niet gevonden', 404);
        const invitees = await loadInvitees(env, poll.id);
        if (!mm[2] && m === 'GET') {
          const board = slotBoard(poll.slots, invitees);
          return json({ ...poll, invitees: invitees.map((i) => ({ ...i, done: isDone(i, board) })), board: rankBoard(board), origin });
        }
        if (!mm[2] && m === 'PATCH') {
          const b = await body(req);
          if ('autoBook' in b) await env.DB.prepare('UPDATE polls SET auto_book = ? WHERE id = ?').bind(b.autoBook ? 1 : 0, poll.id).run();
          if ('deadline' in b) await env.DB.prepare('UPDATE polls SET deadline = ? WHERE id = ?').bind(b.deadline || null, poll.id).run();
          await afterVote(env, origin, poll.id);
          return json({ ok: true });
        }
        if (mm[2] === '/book' && m === 'POST') {
          if (poll.status !== 'open') return fail('Al vastgelegd', 409);
          return json(await bookPoll(env, origin, poll, invitees, (await body(req)).slotId, ''));
        }
        if (mm[2] === '/cancel' && m === 'POST') {
          await env.DB.prepare("UPDATE polls SET status = 'cancelled' WHERE id = ?").bind(poll.id).run();
          return json({ ok: true });
        }
        if (mm[2] === '/invitees' && m === 'POST') {
          const b = await body(req);
          const name = clean(b.name, 60);
          if (!name) return fail('Naam ontbreekt');
          return json(await addInvitee(env, poll.id, name, cleanEmail(b.email)));
        }
        if (mm[2] === '/slots' && m === 'POST') {
          const b = await body(req);
          const add = (b.slots || []).filter((s) => s?.start && s?.end).slice(0, 10).map((s, i) => ({ id: 'n' + Date.now().toString(36) + i, start: new Date(s.start).toISOString(), end: new Date(s.end).toISOString() }));
          if (!add.length) return fail('Geen momenten om toe te voegen');
          await env.DB.prepare('UPDATE polls SET slots_json = ?, owner_notified = 0 WHERE id = ?').bind(JSON.stringify([...poll.slots, ...add]), poll.id).run();
          return json({ added: add.length });
        }
        if (mm[2] === '/remind' && m === 'POST') {
          let sent = 0;
          const s = await getSettings(env, user.id);
          const board = slotBoard(poll.slots, invitees);
          for (const i of invitees.filter((x) => !isDone(x, board) && x.email)) {
            if (await sendMail(env, { to: i.email, subject: `Herinnering: ${poll.title}`, html: mailHtml('Even een duwtje', [`${s.ownerName} wacht nog op je voor "${poll.title}".`], { label: 'Kies je momenten', url: `${origin}/p/${i.token}` }) })) sent++;
          }
          return json({ sent });
        }
      }
      return fail('Niet gevonden', 404);
    } catch (e) {
      console.log('error', e.stack || e.message);
      return fail('Er ging iets mis: ' + e.message, 500);
    }
  },

  // Elk uur: na de deadline automatisch prikken.
  async scheduled(event, env) {
    await ensureSchema(env);
    const polls = ((await env.DB.prepare("SELECT id FROM polls WHERE status = 'open' AND deadline IS NOT NULL").all()).results || []);
    for (const p of polls) await afterVote(env, env.APP_URL || '', p.id);
  },
};
