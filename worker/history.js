// History store (Cloudflare D1). Snapshots run on a schedule (see wrangler.jsonc "triggers").
// Free plan limits: 50 D1 queries and 10 ms CPU per run, so rows are written with one
// multi-row statement per table, with values inlined as escaped SQL literals.

import { sendAlert, PUSH_SCHEMA, kvRow, kvHas, kvPut, kvDel } from './push.js';
import { discordPost, discordAfterSnapshot, warBoard, daySummary, dmReminders, battleDayPings, shoutOuts, updateStatsBoards, postToJob, sendDigest, postBackup, tidyGuests, sendWarReports, endOfWarTidy, weeklyUpkeep, rejoinAlert } from './discord.js';
import { seasonRecap, scoutRivals } from './extras.js';
import { raceOutlook, cleanName } from './logic.gen.js';

// Create-if-missing table setup, once per database connection (each call counts against the per-run query limit).
const schemaDone = new WeakMap();
export async function ensureSchema(db, sql) {
  const done = schemaDone.get(db) || new Set();
  if (done.has(sql)) return;
  await db.exec(sql); done.add(sql); schemaDone.set(db, done);
}
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS members (clan TEXT, tag TEXT, name TEXT, role TEXT, in_clan INTEGER, first_seen TEXT, last_seen_game TEXT, updated_at TEXT, PRIMARY KEY (clan, tag));
CREATE TABLE IF NOT EXISTS member_events (clan TEXT, tag TEXT, name TEXT, kind TEXT, detail TEXT, at TEXT);
CREATE INDEX IF NOT EXISTS member_events_clan ON member_events (clan, at);
CREATE TABLE IF NOT EXISTS wars (clan TEXT, week TEXT, ended_at TEXT, rank INTEGER, fame INTEGER, trophy_change INTEGER, PRIMARY KEY (clan, week));
CREATE TABLE IF NOT EXISTS war_players (clan TEXT, week TEXT, tag TEXT, name TEXT, fame INTEGER, decks INTEGER, boats INTEGER, PRIMARY KEY (clan, week, tag));
CREATE TABLE IF NOT EXISTS periods (clan TEXT, week TEXT, period INTEGER, type TEXT, first_seen TEXT, PRIMARY KEY (clan, week, period));
CREATE TABLE IF NOT EXISTS race_days (clan TEXT, week TEXT, day INTEGER, tag TEXT, name TEXT, fame INTEGER, decks INTEGER, today INTEGER, boats INTEGER, at TEXT, PRIMARY KEY (clan, week, day, tag));
CREATE TABLE IF NOT EXISTS notes (clan TEXT, week TEXT, tag TEXT, kind TEXT, value TEXT, at TEXT, PRIMARY KEY (clan, week, tag, kind));
CREATE TABLE IF NOT EXISTS member_stats (clan TEXT, week TEXT, tag TEXT, donations INTEGER, received INTEGER, trophies INTEGER, exp INTEGER, at TEXT, PRIMARY KEY (clan, week, tag));
CREATE TABLE IF NOT EXISTS race_standings (clan TEXT, week TEXT, day INTEGER, rival TEXT, name TEXT, fame INTEGER, at TEXT, medals INTEGER, PRIMARY KEY (clan, week, day, rival));
CREATE TABLE IF NOT EXISTS war_battles (clan TEXT, tag TEXT, at TEXT, type TEXT, won INTEGER, lost INTEGER, PRIMARY KEY (clan, tag, at));
CREATE TABLE IF NOT EXISTS note_log (clan TEXT, week TEXT, tag TEXT, kind TEXT, value TEXT, by TEXT, at TEXT);
CREATE TABLE IF NOT EXISTS race_events (clan TEXT, week TEXT, tag TEXT, at TEXT, day INTEGER, fame INTEGER, decks INTEGER, today INTEGER, boats INTEGER, PRIMARY KEY (clan, tag, at));
`.trim();

export const q = v => v == null ? 'NULL'
  : typeof v === 'number' ? (Number.isFinite(v) ? String(Math.trunc(v)) : 'NULL')
  : "'" + String(v).replace(/\0/g, '').replace(/'/g, "''") + "'";
const rows = list => list.map(r => '(' + r.map(q).join(',') + ')').join(',');
const clean = t => String(t || '').replace(/^#/, '').toUpperCase();

export function trackedClans(env) {
  return (env.TRACK_CLANS || env.ALLOWED_CLANS || '').split(',').map(clean).filter(Boolean);
}

// Week key of the current race, e.g. "138-3". The log holds finished weeks only.
export function weekOf(race, logItems) {
  const last = logItems && logItems[0];
  if (!last || race == null) return null;
  const season = race.sectionIndex > last.sectionIndex ? last.seasonId : last.seasonId + 1;
  return `${season}-${race.sectionIndex + 1}`;
}

// periodIndex: 0-2 training, 3-6 battle days 1-4 (repeats each week)
export function battleDay(race) {
  if (!race || !['warDay', 'colosseum'].includes(race.periodType)) return 0;
  return Math.min(4, Math.max(1, (race.periodIndex % 7) - 2));
}

export async function cr(env, path) {
  const r = await fetch('https://proxy.royaleapi.dev/v1' + path, { headers: { Authorization: 'Bearer ' + env.CR_API_KEY } });
  if (!r.ok) throw new Error(`${path} ${r.status}`);
  return r.json();
}

export async function snapshot(env, clan, now = new Date().toISOString()) {
  const db = env.DB, t = encodeURIComponent('#' + clan);
  await ensureSchema(db, SCHEMA);
  const haveWars = (await db.prepare('SELECT week FROM wars WHERE clan = ?').bind(clan).all()).results.map(r => r.week);
  const [members, race, log] = await Promise.all([
    cr(env, `/clans/${t}/members`),
    cr(env, `/clans/${t}/currentriverrace`),
    cr(env, `/clans/${t}/riverracelog?limit=${haveWars.length ? 3 : 10}`),
  ]);
  const sql = [];
  // An empty member list means a bad reply, not an empty clan: don't record everyone as leaving.
  if (!(members.items || []).length) throw new Error('empty member list');

  // Members: joins, leaves, role changes
  const known = (await db.prepare('SELECT tag, name, role, in_clan, last_seen_game, updated_at FROM members WHERE clan = ?').bind(clan).all()).results;
  const byTag = new Map(known.map(r => [r.tag, r]));
  const firstRun = !known.length;
  const events = [], upserts = [], here = new Set();
  for (const m of members.items || []) {
    const tag = clean(m.tag), k = byTag.get(tag);
    here.add(tag);
    if (!k || !k.in_clan) events.push([clan, tag, m.name, firstRun ? 'seen' : 'join', m.role, now]);
    else if (k.role !== m.role) events.push([clan, tag, m.name, 'role', `${k.role}>${m.role}`, now]);
    upserts.push([clan, tag, m.name, m.role, 1, now, m.lastSeen || null, now]);
  }
  const gone = known.filter(k => k.in_clan && !here.has(k.tag));
  // Removed by a leader, or left? The game doesn't say. But nobody can leave while offline: if they'd already been offline
  // 30+ minutes when we last saw them in the clan, and that was recently (so they had little time to come back on and
  // leave), a leader removed them. Recorded as "<role>:removed"; anything else stays just "<role>" (could be either).
  const nowMs = Date.parse(now);
  for (const k of gone) {
    const seenIn = Date.parse(k.updated_at || ''), online = ms(k.last_seen_game);
    const removed = seenIn && online && nowMs - seenIn <= 3 * 3600e3 && seenIn - online >= 30 * 60e3;
    events.push([clan, k.tag, k.name, 'leave', removed ? `${k.role}:removed` : k.role, now]);
  }
  if (upserts.length) sql.push(`INSERT INTO members (clan,tag,name,role,in_clan,first_seen,last_seen_game,updated_at) VALUES ${rows(upserts)}
    ON CONFLICT(clan,tag) DO UPDATE SET name=excluded.name, role=excluded.role, in_clan=1, last_seen_game=excluded.last_seen_game, updated_at=excluded.updated_at`);
  if (gone.length) sql.push(`UPDATE members SET in_clan = 0, updated_at = ${q(now)} WHERE clan = ${q(clan)} AND tag IN (${gone.map(k => q(k.tag)).join(',')})`);
  if (events.length) sql.push(`INSERT INTO member_events (clan,tag,name,kind,detail,at) VALUES ${rows(events)}`);

  // Finished wars (kept forever; the API only returns the last 10)
  const wars = [], players = [];
  for (const w of log.items || []) {
    const week = `${w.seasonId}-${w.sectionIndex + 1}`;
    if (haveWars.includes(week)) continue;
    const st = (w.standings || []).find(s => clean(s.clan.tag) === clan);
    if (!st) continue;
    wars.push([clan, week, w.createdDate, st.rank, st.clan.fame, st.trophyChange]);
    for (const p of st.clan.participants || []) players.push([clan, week, clean(p.tag), p.name, p.fame, p.decksUsed, p.boatAttacks]);
  }
  if (wars.length) sql.push(`INSERT OR REPLACE INTO wars (clan,week,ended_at,rank,fame,trophy_change) VALUES ${rows(wars)}`);
  if (players.length) sql.push(`INSERT OR REPLACE INTO war_players (clan,week,tag,name,fame,decks,boats) VALUES ${rows(players)}`);
  // Day 4's decks, exactly: the war ends at the last reset, so there's no "tomorrow" to correct it from (see below);
  // the finished war's final deck count minus each player's decks by the end of day 3 is what they played on day 4.
  for (const week of haveWars.length ? [...new Set(wars.map(w => w[1]))] : []) {   // not on the first run (10 old wars, no day rows)
    const d3 = new Map((await db.prepare('SELECT tag, decks FROM race_days WHERE clan = ? AND week = ? AND day = 3').bind(clan, week).all()).results.map(r => [r.tag, r.decks]));
    const d4 = new Map((await db.prepare('SELECT tag, decks, today FROM race_days WHERE clan = ? AND week = ? AND day = 4').bind(clan, week).all()).results.map(r => [r.tag, r]));
    for (const p of players.filter(x => x[1] === week && d4.has(x[2]) && d3.has(x[2]))) {
      const fin = p[5], today = Math.max(0, Math.min(4, fin - d3.get(p[2]))), was = d4.get(p[2]);
      if (was.decks !== fin || was.today !== today) sql.push(db.prepare('UPDATE race_days SET decks = ?, today = ? WHERE clan = ? AND week = ? AND day = 4 AND tag = ?').bind(fin, today, clan, week, p[2]));
    }
  }

  // Current race: when each period started, and each player's decks per battle day
  const week = weekOf(race, log.items), day = battleDay(race);
  if (week) sql.push(`INSERT OR IGNORE INTO periods (clan,week,period,type,first_seen) VALUES ${rows([[clan, week, race.periodIndex, race.periodType, now]])}`);
  const live = (race.clan?.participants || []).filter(p => here.has(clean(p.tag)) || p.decksUsed > 0);
  // Every time a player's deck count goes up, keep a timestamped row: when they played, and how it went.
  let moved = [];
  if (week && day && live.length) {
    const prev = new Map((await db.prepare('SELECT tag, max(decks) AS d FROM race_events WHERE clan = ? AND week = ? GROUP BY tag').bind(clan, week).all()).results.map(r => [r.tag, r.d]));
    moved = live.filter(p => p.decksUsed > (prev.get(clean(p.tag)) ?? 0));
    if (moved.length) sql.push(`INSERT OR IGNORE INTO race_events (clan,week,tag,at,day,fame,decks,today,boats) VALUES ${
      rows(moved.map(p => [clan, week, clean(p.tag), now, day, p.fame, p.decksUsed, p.decksUsedToday, p.boatAttacks]))}`);
  }
  // Yesterday's decks, exactly: the last pull before the reset can miss up to 15 minutes of play, but now the war
  // total minus today's decks is what each player had used by the reset. Corrected once per player after a reset.
  if (week && day > 1 && live.length) {
    const ends = new Map((await db.prepare('SELECT tag, day, decks, today FROM race_days WHERE clan = ? AND week = ? AND day IN (?, ?)').bind(clan, week, day - 1, day - 2).all()).results.map(r => [r.tag + '|' + r.day, r]));
    const fix = live.map(p => {
      const t = clean(p.tag), y = ends.get(t + '|' + (day - 1)), endY = p.decksUsed - p.decksUsedToday, before = day > 2 ? ends.get(t + '|' + (day - 2))?.decks ?? null : 0;
      return y && before != null && (y.decks !== endY || y.today !== endY - before) ? [endY, Math.max(0, Math.min(4, endY - before)), t] : null;
    }).filter(Boolean);
    for (const [decks, today, t] of fix) sql.push(db.prepare('UPDATE race_days SET decks = ?, today = ? WHERE clan = ? AND week = ? AND day = ? AND tag = ?').bind(decks, today, clan, week, day - 1, t));
  }
  if (week && day && live.length) sql.push(`INSERT OR REPLACE INTO race_days (clan,week,day,tag,name,fame,decks,today,boats,at) VALUES ${
    rows(live.map(p => [clan, week, day, clean(p.tag), p.name, p.fame, p.decksUsed, p.decksUsedToday, p.boatAttacks, now]))}`);

  // Donations and trophies, per war week (donations reset weekly in game)
  const statWeek = week || 'unknown';
  const stats = (members.items || []).map(m => [clan, statWeek, clean(m.tag), m.donations, m.donationsReceived, m.trophies, m.expLevel, now]);
  if (stats.length) sql.push(`INSERT OR REPLACE INTO member_stats (clan,week,tag,donations,received,trophies,exp,at) VALUES ${rows(stats)}`);

  // Race standings per battle day: fame = race points at the end of that day (today: if the day ended now; colosseum:
  // medals), medals = that day's medals. Finished days come from the game's own day log, so they're exact.
  // A colosseum has no day log: today's medals come from yesterday's stored totals (one query, colosseum days 2-4 only).
  const before = race.periodType === 'colosseum' && week && day > 1 ? Object.fromEntries((await db.prepare('SELECT rival, fame FROM race_standings WHERE clan = ? AND week = ? AND day = ?')
    .bind(clan, week, day - 1).all()).results.map(r => [r.rival, r.fame])) : null;
  const outlook = raceOutlook(race, before);
  if (week && day && outlook) sql.push(`INSERT OR REPLACE INTO race_standings (clan,week,day,rival,name,fame,medals,at) VALUES ${
    rows(outlook.rows.map(c => [clan, week, day, c.tag, c.name, c.ifNow, c.today, now]))}`);   // medals = today's, in both kinds of week
  const season = week && Number(week.split('-')[0]), names = Object.fromEntries((race.clans || []).map(c => [clean(c.tag), c.name]));
  // Colosseum days (this week, when it's a colosseum): the total is the medals so far, added up from each day's medals
  // (what the day log's "progress" means in a colosseum isn't known, so it isn't used).
  const colWeek = outlook?.colosseum ? week : null, soFar = {};
  // Early in a season the day log still holds the season before's days (seen Dec 2026: season 138's days stored as 139-2
  // to 139-5). A day at or after today's can't be this season's, so a log holding one is last season's: skip it all.
  const dayLogs = (race.periodLogs || []).some(l => l.periodIndex >= race.periodIndex) ? [] : race.periodLogs || [];
  const logged = season ? dayLogs.filter(l => l.periodIndex % 7 >= 3).sort((a, b) => a.periodIndex - b.periodIndex).flatMap(l => (l.items || []).map(it => {
    const wk = `${season}-${Math.floor(l.periodIndex / 7) + 1}`, tag = clean(it.clan?.tag), medals = it.pointsEarned || 0;
    const total = wk === colWeek ? (soFar[tag] = (soFar[tag] || 0) + medals) : it.progressEndOfDay || 0;
    return [clan, wk, (l.periodIndex % 7) - 2, tag, names[tag] || tag, total, medals, now];
  })) : [];
  if (logged.length) {
    // Repair: on each logged day keep only the clans in that day's log (rows left from a wrongly filed old log go).
    const byDay = {};
    for (const x of logged) (byDay[x[1] + '|' + x[2]] ||= []).push(x[3]);
    for (const [k, tags] of Object.entries(byDay)) { const [wk, d] = k.split('|');
      sql.push(`DELETE FROM race_standings WHERE clan = ${q(clan)} AND week = ${q(wk)} AND day = ${q(Number(d))} AND rival NOT IN (${tags.map(q).join(',')})`); }
    sql.push(`INSERT OR REPLACE INTO race_standings (clan,week,day,rival,name,fame,medals,at) VALUES ${rows(logged)}`);
  }
  // Repair: no rows for this season's weeks or days that haven't started yet, and today only the clans racing now.
  if (week && season) { const sec = Number(week.split('-')[1]), later = [1, 2, 3, 4, 5].filter(n => n > sec).map(n => q(`${season}-${n}`)).join(',') || "''";
    sql.push(`DELETE FROM race_standings WHERE clan = ${q(clan)} AND (week IN (${later}) OR (week = ${q(week)} AND day > ${q(day || 0)}))`);
    if (day && outlook) sql.push(`DELETE FROM race_standings WHERE clan = ${q(clan)} AND week = ${q(week)} AND day = ${q(day)} AND rival NOT IN (${outlook.rows.map(c => q(c.tag)).join(',')})`); }

  // War battles from players' battle logs (each log holds only their last 25 battles, so someone who plays a lot of
  // other modes can push war battles out within hours). First whoever just played war decks (up to 5), then a few
  // in rotation; at most 7 a run to stay inside the free plan's per-run limits.
  const tags = [...here].sort(), per = Number(env.BATTLELOGS_PER_RUN || 3);
  const slot = Math.floor(Date.parse(now) / (15 * 60 * 1000)) % Math.max(1, Math.ceil(tags.length / per));
  const fresh = moved.map(p => clean(p.tag)).filter(t => here.has(t)).slice(0, 5);
  const pick = [...new Set([...fresh, ...tags.slice(slot * per, slot * per + per)])].slice(0, Math.max(per, fresh.length + 2));
  const logs = await Promise.all(pick.map(tag => cr(env, `/players/${encodeURIComponent('#' + tag)}/battlelog`).catch(() => [])));
  const battles = [];
  pick.forEach((tag, i) => { for (const b of Array.isArray(logs[i]) ? logs[i] : []) { const x = warBattle(b); if (x) battles.push([clan, tag, b.battleTime, x.type, x.won, x.lost]); } });
  if (battles.length) sql.push(`INSERT OR IGNORE INTO war_battles (clan,tag,at,type,won,lost) VALUES ${rows(battles)}`);

  if (sql.length) await db.batch(sql.map(s => typeof s === 'string' ? db.prepare(s) : s));   // strings, or prepared statements with values
  // For alerts: who joined/left this run, finished wars, and (on battle day 4) who can no longer reach the target.
  // For the Discord war board: the daily reset time (UK), and the battle day of the previous snapshot.
  const lastEnd = await db.prepare('SELECT ended_at FROM wars WHERE clan = ? ORDER BY ended_at DESC LIMIT 1').bind(clan).first();
  const resetLabel = lastEnd ? (() => { const m = String(lastEnd.ended_at).match(/T(\d\d)(\d\d)/); const d = new Date(now); return m ? new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), +m[1], +m[2])).toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hour12: false }) : ''; })() : '';
  const prevDay = await db.prepare("SELECT week, max(day) AS day FROM race_days WHERE clan = ? AND week = ? AND day < ?").bind(clan, week || '', day || 99).first();
  const TODAY_MAX = [0, 200, 400, 700, 900];
  let target = 1800, perDay = 450;
  try { const n = await db.prepare("SELECT value FROM notes WHERE clan = ? AND kind = 'rules' AND week = '*' AND tag = '*'").bind(clan).first(); if (n) { const j = JSON.parse(n.value); target = j.target || target; perDay = j.perDay || perDay; } } catch (e) {}
  let out = [];
  if (day === 4) {
    // Each player's own target, as the page works it out: excused players skipped; late joiners
    // (set by a leader, or seen joining after a battle day started) need perDay per battle day left.
    const joins = Object.fromEntries((await db.prepare("SELECT tag, value FROM notes WHERE clan = ? AND week = ? AND kind = 'join'").bind(clan, week).all()).results.map(r => [r.tag, r.value]));
    const starts = (await db.prepare("SELECT first_seen FROM periods WHERE clan = ? AND week = ? AND type != 'training' ORDER BY first_seen").bind(clan, week).all()).results.map(r => Date.parse(r.first_seen));
    const joinedAt = Object.fromEntries((await db.prepare("SELECT tag, max(at) AS at FROM member_events WHERE clan = ? AND kind = 'join' GROUP BY tag").bind(clan).all()).results.map(r => [r.tag, Date.parse(r.at)]));
    const goalFor = tag => {
      const j = joins[tag] || (() => { const t = joinedAt[tag]; if (!t || !starts.length || t < starts[0]) return 'full'; return String(starts.filter(s => s <= t).length); })();
      if (j === 'excused' || j === '4') return null;
      return !j || j === 'full' || j === 'unknown' ? target : (4 - Number(j)) * perDay;
    };
    out = live.filter(p => here.has(clean(p.tag))).filter(p => { const g = goalFor(clean(p.tag)); return g != null && p.fame + TODAY_MAX[Math.max(0, 4 - p.decksUsedToday)] < g; }).map(p => p.name);
  }
  return {
    clan, lastEndAt: lastEnd?.ended_at || null, members: upserts.length, events: events.length, newWars: wars.map(w => w[1]), week, day, battlesFrom: pick, battles: battles.length,
    period: race.periodIndex, rivals: (race.clans || []).map(c => ({ tag: clean(c.tag), name: c.name, score: c.clanScore || 0 })),
    joined: firstRun ? [] : events.filter(e => e[3] === 'join').map(e => e[2]), joinedTags: firstRun ? [] : events.filter(e => e[3] === 'join').map(e => e[1]), left: events.filter(e => e[3] === 'leave').map(e => e[2]),
    out, target, firstRun,
    wars: wars.map(w => {
      // For the after-war digest: how many current members took part and reached the target, and who didn't.
      const ps = players.filter(p => p[1] === w[1] && here.has(p[2]) && p[5] > 0);
      return { week: w[1], rank: w[3], trophies: w[5], played: ps.length, passed: ps.filter(p => p[4] >= target).length,
        under: ps.filter(p => p[4] < target).sort((a, b) => a[4] - b[4]).map(p => p[3]) };
    }),
    notPlayed: day ? live.filter(p => here.has(clean(p.tag)) && p.decksUsedToday === 0).map(p => p.name) : [],
    leftToday: day ? live.filter(p => here.has(clean(p.tag)) && p.decksUsedToday < 4).map(p => ({ tag: clean(p.tag), name: p.name, left: 4 - p.decksUsedToday })).sort((a, b) => b.left - a.left) : [],
    board: day ? (() => {
      const mine = live.filter(p => here.has(clean(p.tag)));
      return { standings: outlook ? outlook.rows : [], colosseum: !!outlook?.colosseum, started: !!outlook?.started,
        members: here.size, reached: mine.filter(p => p.fame >= target).length,
        decksUsed: mine.reduce((t, p) => t + Math.min(4, p.decksUsedToday), 0), decksTotal: here.size * 4,
        // finished days only: today's unplayed decks aren't "missed" yet
        doneDecks: mine.reduce((t, p) => t + Math.max(0, Math.min(16, p.decksUsed) - Math.min(4, p.decksUsedToday)), 0), doneDecksTotal: here.size * 4 * (day - 1),
        notPlayed: mine.filter(p => p.decksUsedToday === 0).map(p => p.name), reset: resetLabel };
    })() : null,
    prevDay: prevDay?.day || 0, prevWeek: prevDay?.week || null,
    promoted: events.filter(e => e[3] === 'role' && /^(member>elder|elder>coLeader|member>coLeader)$/.test(e[4])).map(e => ({ tag: e[1], name: e[2], role: e[4].split('>')[1] })),
    changedTags: [...new Set(events.filter(e => ['join', 'leave', 'role'].includes(e[3])).map(e => e[1]))],
    decksLeft: day ? live.filter(p => here.has(clean(p.tag))).reduce((n, p) => n + Math.max(0, 4 - p.decksUsedToday), 0) : 0,
  };
}

// A war battle from a battle log entry: duel (wins/losses counted per game), 1v1 / special mode, or boat attack.
export function warBattle(b) {
  const t = String(b.type || '');
  if (t === 'boatBattle') {
    if (b.boatBattleSide && b.boatBattleSide !== 'attacker') return null;
    return { type: 'boat', won: b.boatBattleWon ? 1 : 0, lost: b.boatBattleWon ? 0 : 1 };
  }
  if (!/^riverRace/.test(t)) return null;
  const me = b.team?.[0] || {}, op = b.opponent?.[0] || {};
  if (/Duel/.test(t)) {
    const a = me.rounds || [], o = op.rounds || [];
    if (a.length && a.length === o.length) {
      let won = 0, lost = 0;
      a.forEach((r, i) => (r.crowns > o[i].crowns ? won++ : lost++));
      return { type: 'duel', won, lost };
    }
    return { type: 'duel', won: me.crowns > op.crowns ? 1 : 0, lost: me.crowns > op.crowns ? 0 : 1 };
  }
  return { type: 'pvp', won: me.crowns > op.crowns ? 1 : 0, lost: me.crowns > op.crowns ? 0 : 1 };
}

// Battle days: every run (15 min), so each day's last snapshot is close to the reset.
// Training days: only in the hour after the daily reset (catches battle day 1 starting) and every 12 hours.
export function shouldRun({ lastType, lastRun, resetAt }, now) {
  if (!lastType || lastType !== 'training' || !lastRun) return true;
  if (now - lastRun >= 12 * 3600e3 - 60e3) return true;
  if (resetAt == null) return true;
  const day = 864e5, sinceReset = ((now - resetAt) % day + day) % day;
  return sinceReset < 3600e3;
}

const ms = s => { const m = String(s || '').match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})/); return m ? Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : Date.parse(s); };

const ukDay = t => new Date(t).toISOString().slice(0, 10);
const list = (a, n = 6) => a.slice(0, n).map(x => cleanName(x)).join(', ') + (a.length > n ? ` +${a.length - n} more` : '');

async function alertsFor(env, r, now) {
  if (!env.DB || r.firstRun) return;
  if (r.joined.length || r.left.length) {
    const parts = [r.joined.length && `Joined: ${list(r.joined)}`, r.left.length && `Left: ${list(r.left)}`, r.members < 50 && `${50 - r.members} spot${r.members === 49 ? '' : 's'} open`].filter(Boolean);
    await sendAlert(env, r.clan, `ev:${r.clan}:${now}`, 'Clan members changed', parts.join(' · '));
    const back = r.joinedTags?.length ? await rejoins(env.DB, r.clan, new Date(Date.parse(now) - 3600e3).toISOString(), r.joinedTags).catch(() => []) : [];
    if (back.length) await rejoinAlert(env, r.clan, back).catch(() => {});
    if (r.joined.length) await discordPost(env, r.clan, `👋 Welcome ${list(r.joined)}!`, 'Link your account with `/link #YOURTAG` so you get war reminders. Check the pinned rules.', [], 'joins');
  }
  if (r.wars?.length) await endOfWarTidy(env, r.clan).catch(() => {});   // the last day's decks-left message goes
  for (const w of r.wars) {
    const place = w.rank > 0 ? ` · ${['1st', '2nd', '3rd', '4th', '5th'][w.rank - 1] || w.rank + 'th'} place` : '';
    const trophies = w.trophies ? `, ${w.trophies > 0 ? '+' : ''}${w.trophies} trophies` : '';
    const body = `${w.passed} of ${w.played} reached ${r.target}.` + (w.under.length ? ` Under: ${list(w.under, 5)}.` : ' Everyone made it!') + ' Open the app for who to act on.';
    const sentW = await sendAlert(env, r.clan, `war:${r.clan}:${w.week}`, `War ${w.week} finished${place}${trophies}`, body);
    await discordPost(env, r.clan, `🏁 War ${w.week} finished${place}${trophies}`, `${w.passed} of ${w.played} reached ${r.target}. Thanks all! ⚔️`, [], 'results');
    await shoutOuts(env, r.clan, w.week, r.target).catch(() => {});
    // Last war of a season (the race has moved on to a new season): season recap.
    if (r.week && r.week.split('-')[0] !== w.week.split('-')[0]) await postToJob(env, r.clan, 'results', await seasonRecap(env, r.clan, Number(w.week.split('-')[0])).catch(() => null)).catch(() => {});
  }
  for (const p of r.promoted || []) await discordPost(env, r.clan, `🎉 Congrats ${cleanName(p.name)} on ${p.role === 'coLeader' ? 'Co-leader' : 'Elder'}!`, p.role === 'elder' ? `Earned by hitting ${r.target}+ war after war. ⭐` : 'Thanks for everything you do for the clan. ⭐', [], 'joins');
  // Every battle day, in its last 4 hours: who still has decks to play.
  if (r.day) {   // every battle-day run: the decks-left message in #war is kept current even once everyone has played
    const st0 = r.lastEndAt ? { ended_at: r.lastEndAt } : null;   // looked up once, in the snapshot
    const reset0 = st0 ? ms(st0.ended_at) : null, left0 = reset0 == null ? 864e5 : (((reset0 - now) % 864e5) + 864e5) % 864e5;
    if (reset0 != null) await dmReminders(env, r.clan, r.week, r.day, left0, r.leftToday, r.board?.reset).catch(() => {});
    // Pings and the leaders' phone alert at times people can act on: an evening nudge and a last call before reset.
    const pg = reset0 != null ? await battleDayPings(env, r, now, left0).catch(() => null) : null;
    if (r.decksLeft && (pg?.evening || pg?.lastCall)) await sendAlert(env, r.clan, `left:${r.clan}:${r.week}:${r.day}:${pg.lastCall ? 'last' : 'eve'}`, `Battle day ${r.day}: ${r.decksLeft} decks still unused`,
      (r.notPlayed.length ? `Not played yet: ${list(r.notPlayed)}` : 'Everyone has played at least once') + (r.board?.reset ? ` · resets ${r.board.reset} UK` : ''));
  }
  if (r.day === 4 && r.out.length) {
    const st = r.lastEndAt ? { ended_at: r.lastEndAt } : null;
    const reset = st ? ms(st.ended_at) : null, dayMs = 864e5;
    const left = reset == null ? dayMs : (((reset - now) % dayMs) + dayMs) % dayMs;
    const when = left < 4 * 3600e3 ? 'late' : 'start';
    await sendAlert(env, r.clan, `d4:${r.clan}:${r.week}:${when}`, `Battle day 4: ${r.out.length} can't reach ${r.target}`,
      `${list(r.out)}${when === 'late' ? ' · under 4 hours left' : ''}`);
  }
}

// After each war: forget the once-only markers (pings sent, summaries posted, DMs sent...) of wars before the last
// two, and dated ones over two weeks old, so the kv table stays small. One read and one batch.
const PER_WAR = ['ping', 'tidy', 'dsum', 'scout', 'digest', 'dm', 'wr'];
export async function pruneKv(env, clan, now = Date.now()) {
  const keep = new Set((await env.DB.prepare('SELECT week FROM wars WHERE clan = ? ORDER BY ended_at DESC LIMIT 2').bind(clan).all()).results.map(w => w.week));
  const rows = (await env.DB.prepare(`SELECT k FROM kv WHERE ${PER_WAR.map(() => 'k LIKE ?').join(' OR ')} OR k LIKE ? OR k LIKE ? OR k LIKE ? OR k LIKE ?`)
    .bind(...PER_WAR.map(p => p + ':%'), 'todo:%', 'errpost:' + clan + ':%', 'upkeep:%', 'backup:' + clan + ':%').all()).results.map(r => r.k);
  const old = new Date(now - 14 * 864e5).toISOString().slice(0, 10), bucket = Math.floor(now / (6 * 3600e3)), wk = Math.floor(now / (7 * 864e5)), month = new Date(now).toISOString().slice(0, 7);
  const wkNum = w => { const [a, b] = w.split('-').map(Number); return a * 100 + b; }, oldest = Math.min(...[...keep].map(wkNum));
  const gone = rows.filter(k => {
    const [kind, ...rest] = k.split(':'), last = rest[rest.length - 1];
    if (kind === 'todo') return true;   // the retired to-do list
    if (kind === 'errpost') return +last < bucket - 4;
    if (kind === 'upkeep') return +last < wk - 2;
    if (kind === 'backup') return last < month;
    const date = rest.find(x => /^\d{4}-\d\d-\d\d$/.test(x));
    if (date) return date < old;
    const week = rest.find(x => /^\d+-\d+$/.test(x));
    return !!week && keep.size === 2 && wkNum(week) < oldest;   // older than the last two wars (never the current one)
  });
  for (let i = 0; i < gone.length; i += 90) await env.DB.batch(gone.slice(i, i + 90).map(k => env.DB.prepare('DELETE FROM kv WHERE k = ?').bind(k)));
  return gone.length;
}

export async function snapshotAll(env, { force = false, now = Date.now(), only = null } = {}) {
  const out = [];
  await ensureSchema(env.DB, SCHEMA + '\n' + PUSH_SCHEMA);   // once per run, not per check
  for (const clan of only ? [only] : trackedClans(env)) {
    try {
      // A war ended last run: refresh the stats boards now, in a run of its own (they read the whole history).
      if (!force && !only) {
        const due = await kvRow(env, 'warend:due:' + clan);
        if (due) {
          await kvDel(env, 'warend:due:' + clan);
          const left = await sendWarReports(env, clan).catch(() => 0);   // members' own results by DM (/warreport)
          if (left) await kvPut(env, 'warreport:due:' + clan, '1');
          out.push({ clan, stats: await updateStatsBoards(env, clan).catch(() => 0), pruned: await pruneKv(env, clan, now).catch(() => 0) });
          continue;
        }
        // Last training day: the leaders' weekly digest, also in a run of its own.
        const dig = await kvRow(env, 'digest:due:' + clan);
        if (dig) {
          await kvDel(env, 'digest:due:' + clan);
          out.push({ clan, digest: await sendDigest(env, clan).catch(e => String(e.message || e)) });
          continue;
        }
      }
      if (!force) {
        const st = await env.DB.prepare(`SELECT
          (SELECT type FROM periods WHERE clan = ?1 ORDER BY first_seen DESC LIMIT 1) AS lastType,
          (SELECT max(updated_at) FROM members WHERE clan = ?1) AS lastRun,
          (SELECT ended_at FROM wars WHERE clan = ?1 ORDER BY ended_at DESC LIMIT 1) AS lastEnd`).bind(clan).first();
        const state = { lastType: st?.lastType, lastRun: st?.lastRun ? Date.parse(st.lastRun) : null, resetAt: st?.lastEnd ? ms(st.lastEnd) : null };
        // Once a month, on a training day: a backup file of the full history to the leaders' channel (a run of its own).
        const month = new Date(now).toISOString().slice(0, 7);
        if (state.lastType === 'training' && !(await kvHas(env, `backup:${clan}:${month}`))) {
          await kvPut(env, `backup:${clan}:${month}`, String(now));
          const b = await postBackup(env, clan, null, now).catch(e => String(e.message || e));
          out.push({ clan, backup: b });
          if (b === 0) await kvDel(env, `backup:${clan}:${month}`);   // nowhere to post yet
          else continue;
        }
        if (!shouldRun(state, now)) {
          // Quiet training-day runs: any war reports still to send, then (once a day) tidy the Discord waiting room.
          if (await kvHas(env, 'warreport:due:' + clan)) {
            const left = await sendWarReports(env, clan).catch(() => 0);
            if (!left) await kvDel(env, 'warreport:due:' + clan);
          }
          if (await weeklyUpkeep(env, clan, now).catch(() => false)) { out.push({ clan, skipped: 'training day', upkeep: true }); continue; }
          const tidy = await tidyGuests(env, clan, now).catch(() => null);
          out.push({ clan, skipped: 'training day', ...(tidy && (tidy.warned || tidy.removed) ? { tidy } : {}) });
          continue;
        }
      }
      const res = await snapshot(env, clan, new Date(now).toISOString());
      out.push(res);
      await alertsFor(env, res, now).catch(() => {});
      await discordAfterSnapshot(env, clan, res.changedTags).catch(() => {});
      if (res.wars?.length) await kvPut(env, 'warend:due:' + clan, String(now));
      // A new race: scout the other clans once.
      if (res.week && res.rivals?.length > 1 && !(await kvHas(env, `scout:${clan}:${res.week}`))) {
        await kvPut(env, `scout:${clan}:${res.week}`, String(now));
        await postToJob(env, clan, 'scout', await scoutRivals(env, clan, res.week, res.rivals).catch(() => null), 'war').catch(() => {});
      }
      // Last training day: queue the weekly digest for the next run.
      if (!res.day && res.week && res.period % 7 === 2 && !(await kvHas(env, `digest:${clan}:${res.week}`))) {
        await kvPut(env, `digest:${clan}:${res.week}`, '1');
        await kvPut(env, 'digest:due:' + clan, '1');
      }
      await warBoard(env, res, now).catch(() => {});
      // Working again after failures: clear the count, and say so if the leaders were told it was failing.
      const errs = Number((await kvRow(env, 'errcount:' + clan).catch(() => null))?.v || 0);
      if (errs) {
        await kvDel(env, 'errcount:' + clan).catch(() => {});
        if (errs >= 2) await postToJob(env, clan, 'leaders', `✅ **War Audit is updating again** (it was down for about ${errs * 15} minutes; nothing was lost).`).catch(() => {});
      }
      // A new battle day began: summarise the one that ended. A war ended: summarise its day 4.
      if (res.day > 1 && res.prevDay === res.day - 1) await daySummary(env, clan, res.week, res.day - 1).catch(() => {});
      for (const w of res.wars || []) await daySummary(env, clan, w.week, 4).catch(() => {});
    } catch (e) {
      out.push({ clan, error: String(e.message || e) });
      // One failed pull is usually a blip at the proxy (e.g. a 525 that's fine 15 minutes later). Alert from the second
      // failure in a row, then at most once every 6 hours while it keeps failing.
      const ck = 'errcount:' + clan, fails = Number((await kvRow(env, ck).catch(() => null))?.v || 0) + 1;
      await kvPut(env, ck, String(fails)).catch(() => {});
      if (fails < 2) continue;
      await sendAlert(env, clan, `err:${clan}:${Math.floor(now / (6 * 3600e3))}`, 'Data pull failing', `Couldn't update ${clan}: ${String(e.message || e).slice(0, 80)}. Check the Clash Royale key.`).catch(() => {});
      // Also in the leaders' Discord channel (most leaders don't use phone alerts), once per 6 hours.
      const ek = `errpost:${clan}:${Math.floor(now / (6 * 3600e3))}`;
      if (!(await kvHas(env, ek).catch(() => null))) {
        await kvPut(env, ek, '1').catch(() => {});
        await postToJob(env, clan, 'leaders', `⚠️ **War Audit hasn't been able to update the clan's data for ${fails * 15} minutes** (${String(e.message || e).slice(0, 120)}). It keeps retrying every 15 minutes and will say here when it's working again. If this lasts for hours, check the Clash Royale API key in Cloudflare (see docs/SETUP.md).`).catch(() => {});
      }
    }
  }
  return out;
}

// On request from the page: anyone may ask, at most once every 5 minutes per clan.
export async function requestSnapshot(env, clan, isEditor, now = Date.now()) {
  await ensureSchema(env.DB, SCHEMA + '\n' + PUSH_SCHEMA);
  // Limited by the last request (successful or not) and the last successful pull, whichever is later.
  const r = await env.DB.prepare("SELECT (SELECT max(updated_at) FROM members WHERE clan = ?1) AS ok, (SELECT v FROM kv WHERE k = 'snapreq:' || ?1) AS asked").bind(clan).first();
  const last = Math.max(r?.ok ? Date.parse(r.ok) : 0, r?.asked ? Number(r.asked) : 0);
  if (!isEditor && now - last < 5 * 60e3) return { status: 429, body: { reason: 'tooSoon', lastRun: r?.ok || null, retryAfter: Math.ceil((last + 5 * 60e3 - now) / 1000) } };
  await kvPut(env, 'snapreq:' + clan, String(now));
  const res = await snapshotAll(env, { force: true, now, only: clan });
  return res[0]?.error ? { status: 502, body: res[0] } : { status: 200, body: res[0] };
}

// weeks: how many recent wars to send (the page needs ~half a year); 0 = everything (backups).
//   lite: only what decisions need (no battles, play times, donations, standings or change log).
// Players back in the clan after being kicked. Matched by player tag (never by name). Kicked = an earlier leave, before
// their latest join, that was either seen as "removed by a leader" or came within a week of a war they were marked Kick
// for (from its last battle day: leaders often kick on day 4).
// (A Kick mark for a war they joined during, or after they came back, doesn't count: they hadn't been kicked yet.)
// `since`: joins after this time; `tags`: only these players.
export async function rejoins(db, clan, since, tags = null) {
  const only = tags ? ` AND m.tag IN (${tags.map(q).join(',')})` : '';
  const back = (await db.prepare(`SELECT m.tag, m.name, j.at AS joined FROM members m
    JOIN (SELECT tag, max(at) AS at FROM member_events WHERE clan = ?1 AND kind = 'join' GROUP BY tag) j ON j.tag = m.tag
    WHERE m.clan = ?1 AND m.in_clan = 1 AND j.at > ?2${only} ORDER BY j.at DESC`).bind(clan, since).all()).results;
  if (!back.length) return [];
  const list = back.map(r => q(r.tag)).join(',');
  const [leaves, kicks] = await Promise.all([
    db.prepare(`SELECT tag, at, detail FROM member_events WHERE clan = ? AND kind = 'leave' AND tag IN (${list})`).bind(clan).all(),
    db.prepare(`SELECT n.tag, n.week, w.ended_at FROM notes n JOIN wars w ON w.clan = n.clan AND w.week = n.week
      WHERE n.clan = ? AND n.kind IN ('over', 'result') AND n.value = 'Kick' AND n.tag IN (${list})`).bind(clan).all()]);
  return back.map(r => {
    const joined = Date.parse(r.joined), ls = leaves.results.filter(l => l.tag === r.tag && Date.parse(l.at) < joined);
    const removed = ls.filter(l => /:removed$/.test(l.detail || '')).map(l => l.at).sort().pop() || null;
    const kickWeeks = [...new Set(kicks.results.filter(k => k.tag === r.tag && ls.some(l => Date.parse(l.at) >= ms(k.ended_at) - 864e5 && Date.parse(l.at) - ms(k.ended_at) <= 7 * 864e5)).map(k => k.week))].sort();
    return { tag: r.tag, name: r.name, joined: r.joined, removedAt: removed, kickWeeks };
  }).filter(r => r.removedAt || r.kickWeeks.length);
}

export async function readHistory(env, clan, { weeks = 0, lite = false } = {}) {
  const db = env.DB;
  await ensureSchema(db, SCHEMA);
  const all = s => s ? db.prepare(s).bind(clan).all().then(r => r.results) : Promise.resolve([]);
  const full = s => lite ? null : s;
  // Recent wars, plus the war in progress (not in the wars table yet).
  const recent = weeks > 0 ? ` AND (week IN (SELECT week FROM wars WHERE clan = ?1 ORDER BY ended_at DESC LIMIT ${Math.floor(weeks)}) OR week NOT IN (SELECT week FROM wars WHERE clan = ?1))` : '';
  const since = weeks > 0 ? ` AND at > COALESCE((SELECT min(ended_at) FROM (SELECT ended_at FROM wars WHERE clan = ?1 ORDER BY ended_at DESC LIMIT ${Math.floor(weeks) + 1})), '')` : '';
  const [members, events, wars, players, periods, days, notes, stats, standings, battles, noteLog, raceEvents] = await Promise.all([
    all('SELECT tag,name,role,in_clan,first_seen,last_seen_game,updated_at FROM members WHERE clan = ?'),
    all('SELECT tag,name,kind,detail,at FROM member_events WHERE clan = ? ORDER BY at'),
    all('SELECT week,ended_at,rank,fame,trophy_change FROM wars WHERE clan = ?1' + recent),
    all('SELECT week,tag,name,fame,decks,boats FROM war_players WHERE clan = ?1' + recent),
    all('SELECT week,period,type,first_seen FROM periods WHERE clan = ? ORDER BY first_seen'),
    all('SELECT week,day,tag,fame,decks,today,boats,at FROM race_days WHERE clan = ?1' + recent),
    all('SELECT week,tag,kind,value,at FROM notes WHERE clan = ?'),
    all(full('SELECT week,tag,donations,received,trophies,exp FROM member_stats WHERE clan = ?')),
    all(full('SELECT week,day,rival,name,fame,medals FROM race_standings WHERE clan = ?1' + recent)),
    all(full('SELECT tag,at,type,won,lost FROM war_battles WHERE clan = ?1' + since)),
    all(full('SELECT week,tag,kind,value,by,at FROM note_log WHERE clan = ? ORDER BY at DESC LIMIT 60')),
    all(full("SELECT week,tag,at,day,fame,decks,today,boats FROM race_events WHERE clan = ? AND at > strftime('%Y-%m-%dT%H:%M:%fZ','now','-70 days')")),
  ]);
  const lastRun = members.reduce((m, r) => (r.updated_at > m ? r.updated_at : m), '') || null;
  // Player tags linked on Discord (tags only: who has the extra chance). No table yet = nobody.
  const linked = (await db.prepare('SELECT DISTINCT tag FROM discord_links WHERE clan = ?').bind(clan).all().catch(() => ({ results: [] }))).results.map(r => r.tag);
  return { clan, lastRun, linked, members, events, wars, players, periods, days, notes, stats, standings, battles, noteLog, raceEvents };
}

// One member's own data for the members' page: no leader notes, decisions or other players.
export async function readMember(env, clan, tag) {
  const db = env.DB;
  await ensureSchema(db, SCHEMA);
  const one = (sql, ...a) => db.prepare(sql).bind(clan, ...a).first();
  const all = (sql, ...a) => db.prepare(sql).bind(clan, ...a).all().then(r => r.results);
  const m = await one('SELECT tag, name, role, in_clan, last_seen_game, updated_at FROM members WHERE clan = ?1 AND tag = ?2', tag);
  if (!m) return null;
  const period = await one("SELECT week, period, type, first_seen FROM periods WHERE clan = ?1 ORDER BY first_seen DESC LIMIT 1");
  const lastWar = await one('SELECT week, ended_at FROM wars WHERE clan = ?1 ORDER BY ended_at DESC LIMIT 1');
  const rulesNote = await one("SELECT value FROM notes WHERE clan = ?1 AND kind = 'rules' AND week = '*' AND tag = '*'");
  const day = period && period.type !== 'training' ? Math.min(4, Math.max(1, (period.period % 7) - 2)) : 0;
  const [weeks, today, battles, events] = await Promise.all([
    all('SELECT week, fame, decks, boats FROM war_players WHERE clan = ?1 AND tag = ?2', tag),
    period ? all('SELECT day, fame, decks, today, boats, at FROM race_days WHERE clan = ?1 AND week = ?2 AND tag = ?3 ORDER BY day', period.week, tag) : [],
    all('SELECT at, type, won, lost FROM war_battles WHERE clan = ?1 AND tag = ?2', tag),
    all("SELECT week, at, decks FROM race_events WHERE clan = ?1 AND tag = ?2 AND at > strftime('%Y-%m-%dT%H:%M:%fZ','now','-70 days')", tag),
  ]);
  let rules = {};
  try { rules = JSON.parse(rulesNote?.value || '{}'); } catch (e) {}
  return {
    tag: m.tag, name: m.name, role: m.role, inClan: !!m.in_clan, lastSeen: m.last_seen_game, updated: m.updated_at,
    war: period ? { week: period.week, day, days: today } : null, resetAt: lastWar?.ended_at || null, rules,
    weeks, battles: battles.map(b => ({ ...b, tag })), events: events.map(e => ({ ...e, tag })),
  };
}

const NOTE_KINDS = ['join', 'over', 'result', 'rules', 'done', 'away', 'extra'];

export async function writeNotes(env, clan, items, now = new Date().toISOString(), by = null) {
  const ok = (items || []).filter(i => i && NOTE_KINDS.includes(i.kind) && typeof i.week === 'string' && typeof i.tag === 'string'
    && i.week.length < 20 && i.tag.length < 20 && (i.value == null || String(i.value).length < 4000)).slice(0, 200);
  const put = ok.filter(i => i.value != null).map(i => [clan, i.week, clean(i.tag) || '*', i.kind, String(i.value), now]);
  const del = ok.filter(i => i.value == null);
  const sql = [];
  if (put.length) sql.push(`INSERT OR REPLACE INTO notes (clan,week,tag,kind,value,at) VALUES ${rows(put)}`);
  // Who changed what (results are saved automatically, so they're left out of the log).
  const logged = ok.filter(i => i.kind !== 'result').map(i => [clan, i.week, clean(i.tag) || '*', i.kind, i.value == null ? null : String(i.value), by, now]);
  if (logged.length) sql.push(`INSERT INTO note_log (clan,week,tag,kind,value,by,at) VALUES ${rows(logged)}`);
  if (del.length) sql.push(`DELETE FROM notes WHERE clan = ${q(clan)} AND (${del.map(i => `(week = ${q(i.week)} AND tag = ${q(clean(i.tag) || '*')} AND kind = ${q(i.kind)})`).join(' OR ')})`);
  await ensureSchema(env.DB, SCHEMA);
  if (sql.length) await env.DB.batch(sql.map(s => env.DB.prepare(s)));
  return { saved: put.length, removed: del.length, by };
}
