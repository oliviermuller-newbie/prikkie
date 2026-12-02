// Overlap — koppelingen: Google Agenda, Claude (AI), e-mail (Resend) en .ics

import { TZ, utcToLocal, todayLocal, addDays } from './slots.js';

/* ---------------- Google ---------------- */

const LOGIN_SCOPES = ['openid', 'email', 'profile'];
const CALENDAR_SCOPES = [
  'openid', 'email',
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/calendar.freebusy',
];

export const googleEnabled = (env) => !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);

// mode 'login': alleen inloggen. mode 'calendar': agenda koppelen (blijvende toegang).
export function googleAuthUrl(env, origin, mode, state, loginHint = '') {
  const cal = mode === 'calendar';
  const p = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: origin + '/auth/google/callback',
    response_type: 'code',
    scope: (cal ? CALENDAR_SCOPES : LOGIN_SCOPES).join(' '),
    access_type: cal ? 'offline' : 'online',
    prompt: cal ? 'consent' : 'select_account',
    include_granted_scopes: 'true',
    state,
  });
  if (loginHint) p.set('login_hint', loginHint);
  return 'https://accounts.google.com/o/oauth2/v2/auth?' + p;
}

export async function googleExchange(env, origin, code) {
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: origin + '/auth/google/callback', grant_type: 'authorization_code',
    }),
  });
  if (!r.ok) throw new Error('Google token: ' + (await r.text()));
  return r.json();
}

export async function googleAccessToken(env, refreshToken) {
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      refresh_token: refreshToken, client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET, grant_type: 'refresh_token',
    }),
  });
  if (!r.ok) throw new Error('Google refresh: ' + (await r.text()));
  return (await r.json()).access_token;
}

export async function googleFreeBusy(accessToken, timeMin, timeMax) {
  const r = await fetch('https://www.googleapis.com/calendar/v3/freeBusy', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + accessToken, 'content-type': 'application/json' },
    body: JSON.stringify({ timeMin, timeMax, timeZone: TZ, items: [{ id: 'primary' }] }),
  });
  if (!r.ok) throw new Error('Google freebusy: ' + (await r.text()));
  const j = await r.json();
  return j.calendars?.primary?.busy || [];
}

export function decodeIdToken(idToken) {
  try {
    const b = idToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(decodeURIComponent(escape(atob(b))));
  } catch { return {}; }
}

export async function googleCreateEvent(accessToken, ev) {
  const body = {
    summary: ev.title,
    description: ev.description,
    location: ev.location || undefined,
    start: { dateTime: ev.start, timeZone: TZ },
    end: { dateTime: ev.end, timeZone: TZ },
    attendees: ev.attendees.map((email) => ({ email })),
    guestsCanModify: false,
    reminders: { useDefault: true },
  };
  if (ev.meet) body.conferenceData = { createRequest: { requestId: crypto.randomUUID(), conferenceSolutionKey: { type: 'hangoutsMeet' } } };
  const url = 'https://www.googleapis.com/calendar/v3/calendars/primary/events?sendUpdates=all' + (ev.meet ? '&conferenceDataVersion=1' : '');
  const r = await fetch(url, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + accessToken, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error('Google event: ' + (await r.text()));
  const j = await r.json();
  return { id: j.id, htmlLink: j.htmlLink, meet: j.hangoutLink || '' };
}

/* ---------------- Claude (AI) ---------------- */

export const aiEnabled = (env) => !!env.ANTHROPIC_API_KEY;

async function claudeTool(env, system, user, tool) {
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: env.AI_MODEL || 'claude-haiku-5-5',
      max_tokens: 1200,
      system,
      tools: [tool],
      tool_choice: { type: 'tool', name: tool.name },
      messages: [{ role: 'user', content: user }],
    }),
  });
  if (!r.ok) throw new Error('Claude: ' + (await r.text()));
  const j = await r.json();
  const block = (j.content || []).find((c) => c.type === 'tool_use');
  if (!block) throw new Error('Claude gaf geen gestructureerd antwoord');
  return block.input;
}

function calendarContext(now = Date.now()) {
  const today = todayLocal(now);
  const names = ['maandag', 'dinsdag', 'woensdag', 'donderdag', 'vrijdag', 'zaterdag', 'zondag'];
  const lines = [];
  for (let i = 0; i < 21; i++) {
    const d = addDays(today, i);
    const wd = new Date(d + 'T12:00:00Z').getUTCDay() || 7;
    lines.push(`${d} = ${names[wd - 1]}${i === 0 ? ' (vandaag)' : ''}`);
  }
  return lines.join('\n');
}

const STRUCT_TOOL = {
  name: 'meeting',
  description: 'De beste meetingstructuur voor dit verzoek',
  input_schema: {
    type: 'object',
    properties: {
      lang: { type: 'string', enum: ['nl', 'en'] },
      type: { type: 'string', description: 'Kort label: Beslismoment, Brainstorm, Kennismaking, Statusupdate, 1-op-1, Klantgesprek, Demo, Lunch, Borrel…' },
      title: { type: 'string', description: 'Max 40 tekens' },
      goal: { type: 'string', description: 'Eén zin: "Na afloop …"' },
      durationMin: { type: 'integer' },
      format: { type: 'string', enum: ['online', 'fysiek', 'bellen'] },
      location: { type: 'string' },
      from: { type: 'string', description: 'YYYY-MM-DD' },
      to: { type: 'string', description: 'YYYY-MM-DD' },
      daypart: { type: 'string', enum: ['any', 'morning', 'afternoon', 'evening'] },
      people: { type: 'array', items: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } },
      agenda: { type: 'array', items: { type: 'object', properties: { item: { type: 'string' }, min: { type: 'integer' } }, required: ['item', 'min'] } },
      prep: { type: 'array', items: { type: 'string' } },
      tip: { type: 'string' },
    },
    required: ['lang', 'type', 'title', 'goal', 'durationMin', 'format', 'from', 'to', 'daypart', 'people', 'agenda'],
  },
};

export async function aiStructure(env, { text, about = '', current = null, change = '' }, now = Date.now()) {
  const system = `Je bent Overlap, een ervaren meetingcoach en planner. Stel voor een planningsverzoek meteen de beste meetingstructuur voor.
${about ? 'Over de organisator: ' + about + '\n' : ''}Kalender (Europe/Amsterdam):
${calendarContext(now)}
Regels:
- Kies type en duur bij het doel: beslissen 30-45 min, brainstorm 60-90, kennismaking 30, statusupdate 15-30, 1-op-1 30, klantgesprek 45-60, lunch of borrel 60-90. Liever korter dan langer.
- Agendaminuten tellen precies op tot durationMin. 2 tot 5 concrete punten voor dit onderwerp; het laatste punt gaat over besluiten of vervolg. Bij lunch of borrel mag de agenda leeg.
- format "online" tenzij fysiek logisch is (lunch, borrel, locatie genoemd); bij online is location leeg.
- Geen periode genoemd: vanaf morgen 10 werkdagen. "volgende week" = maandag t/m vrijdag van volgende week. Urgent = de komende 3 werkdagen.
- people: alleen genoemde mensen, nooit de organisator zelf.
- tip: alleen iets dat echt helpt (bv. "Met 7 mensen: wijs een gespreksleider aan"), anders leeg.
- Taal van alle tekst = taal van het verzoek.`;
  const user = current
    ? `Oorspronkelijk verzoek: """${text}"""\nHuidig voorstel: ${JSON.stringify(current)}\nGevraagde wijziging: """${change}"""\nGeef het volledige aangepaste voorstel.`
    : `Verzoek: """${text}"""`;
  const out = await claudeTool(env, system, user, STRUCT_TOOL);
  out.durationMin = Math.max(15, Math.min(240, Math.round((+out.durationMin || 60) / 15) * 15));
  return out;
}

export async function aiParseAvailability(env, text, slots, now = Date.now()) {
  const list = slots.map((s) => {
    const a = utcToLocal(Date.parse(s.start)); const b = utcToLocal(Date.parse(s.end));
    return `${s.id}: ${a.date} ${a.time}-${b.time}`;
  }).join('\n');
  const tool = {
    name: 'availability',
    description: 'Beschikbaarheid per optie',
    input_schema: {
      type: 'object',
      properties: {
        votes: { type: 'object', additionalProperties: { type: 'string', enum: ['yes', 'maybe', 'no'] }, description: 'slot-id -> yes/maybe/no voor elke optie' },
      },
      required: ['votes'],
    },
  };
  const system = `Iemand beschrijft in eigen woorden wanneer hij of zij kan. Geef voor ELKE optie yes, maybe of no. Twijfel = maybe. Niet genoemd en niet uit te leiden = maybe.\nKalender:\n${calendarContext(now)}\nOpties:\n${list}`;
  const out = await claudeTool(env, system, text, tool);
  const votes = {};
  for (const s of slots) votes[s.id] = ['yes', 'maybe', 'no'].includes(out.votes?.[s.id]) ? out.votes[s.id] : 'maybe';
  return votes;
}

/* ---------------- E-mail ---------------- */

export const mailEnabled = (env) => !!(env.RESEND_API_KEY && env.MAIL_FROM);

export async function sendMail(env, { to, subject, html, ics }) {
  if (!mailEnabled(env) || !to) return false;
  const body = { from: env.MAIL_FROM, to: [to], subject, html };
  if (ics) body.attachments = [{ filename: 'overlap.ics', content: btoa(unescape(encodeURIComponent(ics))) }];
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + env.RESEND_API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return r.ok;
}

export function mailHtml(title, lines, cta) {
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  return `<div style="font-family:Helvetica,Arial,sans-serif;max-width:520px;margin:auto;color:#15171c">
<p style="font-size:22px;font-weight:800;margin:0 0 12px">${esc(title)}</p>
${lines.map((l) => `<p style="font-size:16px;line-height:1.5;margin:0 0 10px">${esc(l)}</p>`).join('')}
${cta ? `<p style="margin:22px 0"><a href="${esc(cta.url)}" style="background:#2453e6;color:#fff;padding:13px 22px;border-radius:999px;font-weight:700;text-decoration:none">${esc(cta.label)}</a></p>` : ''}
<p style="font-size:13px;color:#6b6f78;margin-top:28px">Verstuurd met Overlap</p></div>`;
}

/* ---------------- .ics ---------------- */

export function buildIcs({ uid, title, description, location, start, end, organizer }) {
  const f = (iso) => iso.replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const esc = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/[,;]/g, (c) => '\\' + c);
  return [
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Overlap//NL', 'METHOD:PUBLISH', 'BEGIN:VEVENT',
    `UID:${uid}@overlap`, `DTSTAMP:${f(new Date().toISOString())}`,
    `DTSTART:${f(start)}`, `DTEND:${f(end)}`, `SUMMARY:${esc(title)}`,
    description ? `DESCRIPTION:${esc(description)}` : '', location ? `LOCATION:${esc(location)}` : '',
    organizer ? `ORGANIZER:mailto:${organizer}` : '',
    'END:VEVENT', 'END:VCALENDAR',
  ].filter(Boolean).join('\r\n');
}
