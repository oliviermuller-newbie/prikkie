// Overlap — tijd- en slotlogica. Puur JavaScript zonder afhankelijkheden,
// zodat dezelfde code in de Worker én in de demo draait.

export const TZ = 'Europe/Amsterdam';

// Offset (ms) van een tijdzone op een bepaald UTC-moment.
export function tzOffset(ms, tz = TZ) {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

// "2026-12-08" + "14:30" (lokale tijd) -> UTC milliseconden
export function localToUtc(dateStr, timeStr, tz = TZ) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const [hh, mm] = timeStr.split(':').map(Number);
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  let ms = guess - tzOffset(guess, tz);
  const again = guess - tzOffset(ms, tz); // corrigeer rond zomertijd-overgang
  if (again !== ms) ms = again;
  return ms;
}

// UTC ms -> { date: 'YYYY-MM-DD', time: 'HH:MM', weekday: 1..7 (ma=1) } lokaal
export function utcToLocal(ms, tz = TZ) {
  const local = new Date(ms + tzOffset(ms, tz));
  const date = local.toISOString().slice(0, 10);
  const time = local.toISOString().slice(11, 16);
  const wd = local.getUTCDay() || 7;
  return { date, time, weekday: wd };
}

export function addDays(dateStr, n) {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function todayLocal(now = Date.now(), tz = TZ) {
  return utcToLocal(now, tz).date;
}

const toMin = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
const toTime = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

/**
 * Bedenk kandidaat-momenten.
 * opts: { from, to (YYYY-MM-DD, inclusief), durationMin, daypart: 'any'|'morning'|'afternoon',
 *         dayStart '10:00', dayEnd '16:30', days [1..7], busy [{start,end} ISO], count, now }
 * Geeft [{ id, start, end }] in ISO (UTC) terug, verspreid over de dagen.
 */
export function suggestSlots(opts) {
  const {
    from, to, durationMin = 60, daypart = 'any', dayStart = '10:00', dayEnd = '16:30',
    days = [1, 2, 3, 4, 5], busy = [], count = 6, now = Date.now(), step = 30, free = null,
  } = opts;
  const freeMs = free ? free.map((f) => [Date.parse(f.start), Date.parse(f.end)]) : null;
  let lo = toMin(dayStart), hi = toMin(dayEnd);
  if (daypart === 'morning') hi = Math.min(hi, 12 * 60 + 30);
  if (daypart === 'afternoon') lo = Math.max(lo, 13 * 60);
  if (daypart === 'evening') { lo = Math.max(18 * 60, 0); hi = 21 * 60 + 30; }
  const busyMs = busy.map((b) => [Date.parse(b.start), Date.parse(b.end)]);
  const earliest = now + 2 * 3600e3; // niet binnen twee uur van nu

  const perDay = [];
  let date = from, guard = 0;
  while (date <= to && guard++ < 60) {
    const wd = new Date(date + 'T12:00:00Z').getUTCDay() || 7;
    if (days.includes(wd)) {
      const free = [];
      for (let t = Math.ceil(lo / step) * step; t + durationMin <= hi; t += step) {
        const s = localToUtc(date, toTime(t));
        const e = s + durationMin * 60e3;
        if (s < earliest) continue;
        if (busyMs.some(([bs, be]) => s < be && e > bs)) continue;
        if (freeMs && !freeMs.some(([fs, fe]) => s >= fs && e <= fe)) continue;
        free.push({ s, e });
      }
      if (free.length) perDay.push(free);
    }
    date = addDays(date, 1);
  }
  if (!perDay.length) return [];

  // Per dag een paar goed gespreide opties kiezen (ochtend/middag mix).
  const picksPerDay = perDay.map((free, di) => {
    const out = [];
    const want = [0.15, 0.6, 0.35, 0.85];
    for (const q of want) {
      const c = free[Math.min(free.length - 1, Math.floor(q * free.length))];
      if (!out.some((o) => Math.abs(o.s - c.s) < 2 * 3600e3)) out.push(c);
    }
    return di % 2 ? [out[1], out[0], ...out.slice(2)].filter(Boolean) : out;
  });
  const result = [];
  for (let round = 0; result.length < count && round < 4; round++) {
    for (const picks of picksPerDay) {
      if (picks[round] && result.length < count) result.push(picks[round]);
    }
  }
  result.sort((a, b) => a.s - b.s);
  return result.map((r, i) => ({
    id: 's' + (i + 1) + '-' + r.s.toString(36),
    start: new Date(r.s).toISOString(),
    end: new Date(r.e).toISOString(),
  }));
}

// Score per slot: ja = 2, misschien = 1, nee = 0. Organisator kan altijd.
export function rankSlots(slots, invitees) {
  const responded = invitees.filter((i) => i.respondedAt);
  return slots.map((s) => {
    let yes = 0, maybe = 0, no = 0;
    for (const i of responded) {
      const v = (i.votes || {})[s.id];
      if (v === 'yes') yes++; else if (v === 'maybe') maybe++; else no++;
    }
    return { ...s, yes, maybe, no, score: yes * 2 + maybe, allYes: responded.length === invitees.length && no === 0 && maybe === 0 };
  }).sort((a, b) => b.score - a.score || a.no - b.no || Date.parse(a.start) - Date.parse(b.start));
}

/**
 * Het bord: per moment wie kan en wie niet. Eén "kan niet" = het moment valt af.
 * invitees: [{ id, name, votes: { slotId: 'yes' | 'no' } }]
 */
export function slotBoard(slots, invitees, now = Date.now()) {
  return slots.map((s) => {
    const yes = [], no = [];
    for (const i of invitees) {
      const v = (i.votes || {})[s.id];
      if (v === 'yes') yes.push({ id: i.id, name: i.name });
      else if (v === 'no') no.push({ id: i.id, name: i.name });
    }
    const past = Date.parse(s.start) <= now;
    return { ...s, yes, no, out: no.length > 0 || past, past };
  });
}

// Klaar = op elk moment dat nog in de race is (of dat jij zelf schrapte) een keuze gemaakt.
export function isDone(inv, board) {
  const v = inv.votes || {};
  return board.every((b) => v[b.id] || (b.out && !b.no.some((n) => n.id === inv.id)));
}

// Volgorde voor de organisator: in de race eerst (meeste ja), afgevallen onderaan.
export function rankBoard(board) {
  return [...board].sort((a, b) => (a.out - b.out) || (b.yes.length - a.yes.length) || (Date.parse(a.start) - Date.parse(b.start)));
}

/**
 * Bepaal of een verzoek automatisch vastgelegd kan worden. Geeft { slotId, reason } of null.
 */
export function decideAutoBook(poll, invitees, now = Date.now()) {
  if (poll.status !== 'open' || !poll.autoBook || !invitees.length) return null;
  const board = slotBoard(poll.slots, invitees, now);
  const allDone = invitees.every((i) => isDone(i, board));
  const perfect = board.filter((b) => !b.out && b.yes.length === invitees.length)
    .sort((a, b) => Date.parse(a.start) - Date.parse(b.start))[0];
  if (allDone && perfect) return { slotId: perfect.id, reason: 'iedereen kan' };
  const deadlinePassed = poll.deadline && Date.parse(poll.deadline) < now;
  if (deadlinePassed) {
    const best = rankBoard(board).find((b) => !b.out && b.yes.length > 0);
    if (best) return { slotId: best.id, reason: 'deadline verstreken' };
  }
  return null;
}
