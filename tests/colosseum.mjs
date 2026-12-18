// Colosseum rehearsal: a season's last week (week 5 here) run through the Worker from its training days to the next
// season: war board, race table, daily summaries, war end and the season recap over 5 wars. Fake game data built
// the least convenient way the game could plausibly report it (clan totals 0 and the day log's "progress" unhelpful),
// so only the medals decide. Usage: node tests/colosseum.mjs
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { fakeApi } from './check.mjs';
import { snapshotAll } from '../worker/history.js';
import { raceOutlook } from '../worker/logic.gen.js';

const db = new DatabaseSync(':memory:');
const stmt = (sql, args = []) => ({ bind: (...a) => stmt(sql, a), all: async () => ({ results: db.prepare(sql).all(...args) }),
  first: async () => db.prepare(sql).get(...args) ?? null, run: async () => { db.prepare(sql).run(...args); return { meta: { changes: 1 } }; }, _run: () => db.prepare(sql).run(...args) });
const DB = { prepare: sql => stmt(sql), batch: async l => { for (const s of l) s._run(); return []; }, exec: async sql => { db.exec(sql); } };

const api = fakeApi(), members = api.members.items;
// Season 138: weeks 1-2 come from the samples; weeks 3 and 4 finished; most players hit 1800 every week.
const finished = (sec, fame, rank, when) => ({ seasonId: 138, sectionIndex: sec, createdDate: when, standings: [{ rank, trophyChange: 10, clan: { tag: '#PPCCR8VU', name: '#WINNING', fame,
  participants: members.map((m, i) => ({ tag: m.tag, name: m.name, fame: i === 1 ? 1200 : 2000 + i * 10, decksUsed: 16, boatAttacks: 0 })) } }] });
api.log.items = [finished(3, 7206, 2, '20261130T094603.000Z'), finished(2, 6154, 2, '20261123T094324.000Z'), ...api.log.items.sort((a, b) => b.seasonId - a.seasonId || b.sectionIndex - a.sectionIndex)];

// The colosseum race: us and two rivals. Medals per player per day; clan totals deliberately 0 (only participants count).
const RIVALS = [['#AAA', 'Alpha'], ['#BBB', 'Bravo']];
const perDay = { '#PPCCR8VU': 450, '#AAA': 500, '#BBB': 150 }, SIZE = { '#AAA': 60, '#BBB': 40 };
let cur;
const colosseum = (day, todayShare, withLogs = false) => {
  const done = day - 1, mk = (tag, name, ps) => ({ tag, name, fame: ps.reduce((t, p) => t + p.fame, 0), periodPoints: 0, participants: ps });   // as the game sent it on 3 Dec: total so far, today 0
  const ours = members.map((m, i) => ({ tag: m.tag, name: m.name, fame: perDay['#PPCCR8VU'] * done + Math.round(perDay['#PPCCR8VU'] * todayShare), decksUsed: 4 * done + (todayShare ? 2 : 0), decksUsedToday: todayShare ? 2 : 0, boatAttacks: 0 }));
  const theirs = tag => Array.from({ length: SIZE[tag] }, (_, k) => ({ tag: tag + k, name: 'p' + k, fame: perDay[tag] * done + Math.round(perDay[tag] * todayShare), decksUsed: 4 * done, decksUsedToday: 0 }));
  // The game writes no day log for colosseum days (seen 3-4 Dec 2026). withLogs: in case it ever does (pointsEarned = that
  // day's medals, progressEndOfDay 0 as its meaning there isn't known).
  const periodLogs = Array.from({ length: withLogs ? done : 0 }, (_, d) => ({ periodIndex: 31 + d, items: [['#PPCCR8VU', members.length], ['#AAA', 60], ['#BBB', 40]].map(([tag, n]) =>
    ({ clan: { tag }, pointsEarned: n * perDay[tag], progressEndOfDay: 0, progressEarnedFromDefenses: 0 })) }));
  // The game's day log also holds the season's earlier weeks (normal races): those must not count as colosseum days.
  const earlier = [24, 25, 26, 27].map(periodIndex => ({ periodIndex, items: [['#PPCCR8VU', 20775], ['#AAA', 22700], ['#BBB', 17400]].map(([tag, m]) => ({ clan: { tag }, pointsEarned: m, progressEndOfDay: 3000, progressEarnedFromDefenses: 0 })) }));
  return { state: 'full', periodType: 'colosseum', sectionIndex: 4, periodIndex: 30 + day, periodLogs: [...earlier, ...periodLogs],
    clan: { tag: '#PPCCR8VU', name: '#WINNING', fame: 0, participants: ours },
    clans: [mk('#PPCCR8VU', '#WINNING', ours), ...RIVALS.map(([t, n]) => mk(t, n, theirs(t)))] };
};

const posts = [];   // [channel, content]
globalThis.fetch = async (url, opt = {}) => {
  const u = decodeURIComponent(String(url));
  if (u.includes('discord.com')) {
    const ch = (u.match(/channels\/([^/]+)\/messages/) || [])[1];
    if (ch && (opt.method === 'POST' || opt.method === 'PATCH') && opt.body && typeof opt.body === 'string') posts.push([ch, JSON.parse(opt.body).content || '']);
    return opt.method === 'DELETE' ? new Response(null, { status: 204 }) : Response.json(/messages\?limit/.test(u) ? [] : { id: 'M' + posts.length, author: { id: 'A' } });
  }
  if (u.includes('/battlelog')) return Response.json([]);
  return Response.json(u.endsWith('/members') ? api.members : u.includes('/currentriverrace') ? cur : u.includes('/riverracelog') ? api.log : {});
};
const env = { DB, CR_API_KEY: 'K', ALLOWED_CLANS: 'PPCCR8VU', DISCORD_PUBLIC_KEY: 'x', DISCORD_BOT_TOKEN: 't', DISCORD_APP_ID: 'A' };
const run = iso => snapshotAll(env, { force: true, only: 'PPCCR8VU', now: Date.parse(iso) });
const standings = day => db.prepare("SELECT rival, fame, medals FROM race_standings WHERE week = '138-5' AND day = ? ORDER BY fame DESC").all(day);

// Training days of week 5 (first run imports the history).
cur = { state: 'full', periodType: 'training', sectionIndex: 4, periodIndex: 28, periodLogs: [], clan: { tag: '#PPCCR8VU', name: '#WINNING', participants: [] }, clans: [] };
const first = await run('2026-11-30T10:00:00Z');
assert.equal(first[0].week, '138-5', 'week 5 of season 138');
db.exec(`INSERT OR REPLACE INTO kv (k, v) VALUES ('discord:G1', '${JSON.stringify({ clan: 'PPCCR8VU', channels: { war: 'W', results: 'R', joins: 'J', leaders: 'L' }, roles: {} })}')`);

// Battle day 1, midday.
cur = colosseum(1, 0.5);
assert.equal(raceOutlook(cur).colosseum, true);
await run('2026-12-03T12:00:00Z');
assert.deepEqual(standings(1).map(r => [r.rival, r.fame, r.medals]), [['AAA', 15000, 15000], ['PPCCR8VU', 225 * members.length, 225 * members.length], ['BBB', 3000, 3000]],
  'day 1 so far: total medals, and today\'s medals worked out (the game reports today as 0)');
{ const want = [['AAA', 60 * 125], ['PPCCR8VU', members.length * 113], ['BBB', 40 * 38]];
  const day1 = { AAA: 30000, PPCCR8VU: 450 * members.length, BBB: 6000 };
  assert.deepEqual(raceOutlook(colosseum(2, 0.25), day1).rows.map(r => [r.tag, r.today]), want, 'day 2: today = total minus the stored total at the end of day 1');
  assert.deepEqual(raceOutlook(colosseum(2, 0.25, true)).rows.map(r => [r.tag, r.today]), want, 'or minus a day log, if the game writes one (earlier weeks ignored)'); }
const board = posts.filter(([c]) => c === 'W').map(x => x[1]).join('\n');
assert.match(board, /Colosseum: total medals decide it · \*\*2nd\*\* of 3/, 'war board: colosseum line');
assert.doesNotMatch(board, /race points|more medals to pass/, 'no race points or daily places in a colosseum');
assert.doesNotMatch(board, /NaN|undefined/, 'no broken numbers (scouting with no placings recorded)');

// The last pull before the reset sees day 1 (almost) finished; no day log follows, so that's what's kept for day 1.
cur = colosseum(1, 1); await run('2026-12-04T09:30:00Z');
cur = colosseum(2, 0.25);
await run('2026-12-04T09:50:00Z');
assert.deepEqual(standings(1).map(r => [r.rival, r.fame, r.medals]), [['AAA', 30000, 30000], ['PPCCR8VU', 450 * members.length, 450 * members.length], ['BBB', 6000, 6000]],
  'finished day 1: total medals and that day\'s medals, from the last pull of the day');
assert.deepEqual(standings(2).map(r => [r.rival, r.medals]), [['AAA', 60 * 125], ['PPCCR8VU', members.length * 113], ['BBB', 40 * 38]], 'day 2 stored: today\'s medals, not the week\'s');
const sum1 = posts.filter(([c, t]) => c === 'R' && /Battle day 1 /.test(t)).map(x => x[1])[0];
assert.ok(sum1, 'day 1 summary posted');
assert.match(sum1, /🏁 \*\*Race:\*\* 2nd of 3 · [\d,]+ medals/, 'summary: medals, even with a rival under 10,000');
assert.doesNotMatch(sum1, /race points/);

// Days 3 and 4, then the war ends: the colosseum appears in the log and the race moves to season 139.
cur = colosseum(3, 0.25); await run('2026-12-05T09:50:00Z');
cur = colosseum(4, 0.25); await run('2026-12-06T09:50:00Z');
assert.deepEqual(standings(3).map(r => r.rival), ['AAA', 'PPCCR8VU', 'BBB']);
api.log.items.unshift({ seasonId: 138, sectionIndex: 4, createdDate: '20261207T094500.000Z', standings: [{ rank: 2, trophyChange: 20, clan: { tag: '#PPCCR8VU', name: '#WINNING', fame: 450 * 4 * members.length,
  participants: members.map((m, i) => ({ tag: m.tag, name: m.name, fame: i === 2 ? 900 : 1800, decksUsed: 16, boatAttacks: 0 })) } }] });
cur = { state: 'full', periodType: 'training', sectionIndex: 0, periodIndex: 0, periodLogs: [], clan: { tag: '#PPCCR8VU', name: '#WINNING', participants: [] }, clans: [] };
posts.length = 0;
const end = await run('2026-12-07T09:50:00Z');
assert.equal(end[0].week, '139-1', 'next season');
assert.ok(db.prepare("SELECT 1 FROM wars WHERE week = '138-5'").get(), 'the colosseum is stored as a war');
const recap = posts.filter(([c, t]) => c === 'R' && /Season 138/.test(t)).map(x => x[1])[0];
assert.ok(recap, 'season recap posted when the season changed: ' + posts.map(p => p[0] + ':' + p[1].slice(0, 40)).join(' | '));
assert.match(recap, /2nd, 2nd, 2nd, 2nd, 2nd|5 wars/, 'recap covers all 5 wars');
const everyWar = (recap.match(/every war[^\n]*/i) || [''])[0];
assert.ok(!everyWar.includes(members[2].name) && !everyWar.includes(members[1].name), 'under 1800 in week 4 or the colosseum: not "every war"');
// A low-scoring group (every total under 10,000, which a normal race can't pass): still a colosseum, because the game said so.
{ const { daySummary } = await import('../worker/discord.js');
  db.exec("UPDATE race_standings SET fame = fame / 10, medals = medals / 10 WHERE week = '138-5' AND day = 2; DELETE FROM kv WHERE k = 'dsum:PPCCR8VU:138-5:2'");
  posts.length = 0;
  await daySummary(env, 'PPCCR8VU', '138-5', 2);
  const t = posts.find(([c]) => c === 'R')?.[1] || '';
  assert.match(t, /🏁 \*\*Race:\*\* [^\n]* medals/, 'low totals: still medals'); assert.doesNotMatch(t, /race points/); }
// The new season's first battle days: the game's day log still holds the season before's days (seen Dec 2026). They must
// not be filed under the new season, and rows wrongly filed earlier are repaired.
{ const st = w => db.prepare('SELECT week, day, rival FROM race_standings WHERE week = ? ORDER BY day, rival').all(w);
  const oldLogs = [3, 4, 5, 6, 10, 11, 12, 13, 17, 18].map(periodIndex => ({ periodIndex, items: [['#OLD1', 20000], ['#PPCCR8VU', 21000]].map(([tag, m]) => ({ clan: { tag }, pointsEarned: m, progressEndOfDay: 1000 })) }));
  db.exec(`INSERT INTO race_standings (clan,week,day,rival,name,fame,medals,at) VALUES ('PPCCR8VU','139-3',2,'OLD1','Old',1,1,'x'), ('PPCCR8VU','139-1',2,'OLD1','Old',1,1,'x')`);
  const newRace = (pi, logs) => ({ state: 'full', periodType: 'warDay', sectionIndex: 0, periodIndex: pi, periodLogs: logs,
    clan: { tag: '#PPCCR8VU', name: '#WINNING', participants: members.map(m => ({ tag: m.tag, name: m.name, fame: 400, decksUsed: 2, decksUsedToday: 2 })) },
    clans: [{ tag: '#PPCCR8VU', name: '#WINNING', fame: 0, periodPoints: 19200, participants: [] }, { tag: '#NEW1', name: 'New', fame: 0, periodPoints: 15000, participants: [] }] });
  cur = newRace(4, oldLogs);   // 139-1 day 2, old log
  await run('2026-12-11T12:00:00Z');
  assert.deepEqual(st('139-3'), [], 'nothing filed under weeks that haven\'t happened');
  assert.deepEqual(st('139-2'), []);
  assert.deepEqual(st('139-1').map(r => r.day + r.rival), ['2NEW1', '2PPCCR8VU'], 'old season\'s days skipped; today only the clans racing now');
  cur = newRace(5, [{ periodIndex: 3, items: [['#NEW1', 15000], ['#PPCCR8VU', 21000]].map(([tag, m]) => ({ clan: { tag }, pointsEarned: m, progressEndOfDay: 3000 })) },
    { periodIndex: 4, items: [['#NEW1', 16000], ['#PPCCR8VU', 20000]].map(([tag, m]) => ({ clan: { tag }, pointsEarned: m, progressEndOfDay: 6000 })) }]);   // the new season's own log
  await run('2026-12-12T12:00:00Z');
  assert.deepEqual(st('139-1').map(r => r.day + r.rival), ['1NEW1', '1PPCCR8VU', '2NEW1', '2PPCCR8VU', '3NEW1', '3PPCCR8VU'], 'the new season\'s own days filed'); }
console.log('Colosseum rehearsal passed');
