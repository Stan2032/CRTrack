// Checks the analytics in site/stats.js on the sample clan. Usage: node tests/stats.mjs
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
const load = f => { const ctx = { module: { exports: {} } }; vm.runInNewContext(readFileSync(new URL('../site/' + f, import.meta.url), 'utf8'), ctx); return ctx.module.exports; };
const L = load('logic.js'), S = load('stats.js');
import { sample as read } from './samples.mjs';
const m = L.build({ roster: read('roster.csv'), log: read('war-log.csv') });
const by = n => m.players.find(p => p.name === n);

// Habits: AzzA plays every deck; perc mostly boats so fewer medals per deck.
const az = S.habits(by('AzzA')), pc = S.habits(by('perc'));
assert.ok(az.use > 0.95, 'AzzA uses ~all decks'); assert.ok(pc.perDeck < az.perDeck, 'boat user earns less per deck');

// Reliability: a 10/10 regular beats a repeat misser.
const ra = S.reliability(by('AzzA'), 1800), rb = S.reliability(by('bestgirlclasher'), 1800);
assert.ok(ra.score > 75 && rb.score < ra.score, `${ra.score} vs ${rb.score}`);
assert.equal(S.reliability({ weeks: [{ fame: 2000, decks: 16 }] }, 1800), null, 'needs 2+ wars');

// Forecast: sensible bounds, and monotonic in what's already earned.
const clan = S.clanHabits(m.players, 10);
const ctx = { target: 1800, day: 2, leftToday: 4, lookback: 10, clan };
const f0 = S.forecast(by('AzzA'), { ...ctx, fame: 500 }), f1 = S.forecast(by('AzzA'), { ...ctx, fame: 1200 });
assert.ok(f0.prob >= 0 && f0.prob <= 1 && f1.prob >= f0.prob, `${f0.prob} -> ${f1.prob}`);
assert.ok(f1.low <= f1.expected && f1.expected <= f1.high);
assert.equal(S.forecast(by('AzzA'), { ...ctx, day: 4, leftToday: 0, fame: 1000 }).prob, 0, 'no decks left, under target');
assert.equal(S.forecast(by('AzzA'), { ...ctx, fame: 1900 }).prob, 1);
const fNew = S.forecast({ tag: 'X', weeks: [] }, { ...ctx, fame: 0 });
assert.match(fNew.basis, /clan typical/);
// Same inputs, same answer (seeded).
assert.equal(S.forecast(by('AzzA'), { ...ctx, fame: 500 }).prob, f0.prob);

// Battle types: per-deck medals use the confirmed values.
const ms = S.modeStats([{ tag: 'A', type: 'duel', won: 7, lost: 2 }, { tag: 'A', type: 'pvp', won: 1, lost: 2 }, { tag: 'A', type: 'boat', won: 4, lost: 0 }], 'A');
assert.equal(ms.duel.perDeck, (250 * 7 + 100 * 2) / 9); assert.equal(ms.boat.perDeck, 125);
assert.deepEqual(S.bestMode(ms), null, 'needs 5+ games in two types');
const ms2 = S.modeStats([{ tag: 'A', type: 'duel', won: 6, lost: 2 }, { tag: 'A', type: 'boat', won: 5, lost: 1 }], 'A');
assert.equal(S.bestMode(ms2).mode, 'Duels');

// Play times: two decks at 19:00 UK and one at 08:00 UK.
const pt = S.playTimes([{ tag: 'A', week: 'w', at: '2026-11-19T19:05:00.000Z', decks: 2 }, { tag: 'A', week: 'w', at: '2026-11-20T08:10:00.000Z', decks: 3 }], 'A');
assert.equal(pt.total, 3); assert.equal(pt.hours[19], 2); assert.equal(pt.hours[8], 1);


// Clan series uses member medal totals.
const cs = S.clanSeries([{ week: '1-1', ended_at: 'a', rank: 2, fame: 7700, trophy_change: 10 }], [{ week: '1-1', fame: 2000, decks: 16 }, { week: '1-1', fame: 1500, decks: 16 }], 1800);
assert.deepEqual([cs[0].medals, cs[0].passed, cs[0].played], [3500, 1, 2]);
console.log(`Stats checks passed (AzzA reliability ${ra.score}, bestgirlclasher ${rb.score}; AzzA from 500 on day 2: ${Math.round(f0.prob * 100)}%)`);

// Calibration: rerun forecasts on stored battle-day data, scored against what happened.
{
  const hist = { wars: [{ week: '9-1' }], players: [], days: [] };
  for (let i = 0; i < 20; i++) {
    const tag = 'P' + i, good = i < 14;
    for (const w of ['8-1', '8-2', '8-3']) hist.players.push({ week: w, tag, fame: good ? 2400 : 1200, decks: good ? 16 : 8 });
    hist.players.push({ week: '9-1', tag, fame: good ? 2400 : 1200, decks: good ? 16 : 8 });
    for (let d = 1; d <= 3; d++) hist.days.push({ week: '9-1', tag, day: d, fame: (good ? 600 : 300) * d });
  }
  const c = S.calibrate(hist, 1800);
  assert.ok(c && c.n > 0 && c.brier < 0.1 && c.brier <= c.baseline, JSON.stringify(c));
  assert.ok(c.accuracy > 0.9, 'plain accuracy: right most of the time');
  assert.equal(JSON.stringify(c.byDay.map(d => d.day)), '[1,2,3,4]'); assert.ok(c.byDay[0].n > 0 && c.byDay[0].right != null);
  assert.equal(c.byDay.reduce((t, d) => t + d.n, 0), c.n, 'every forecast counted once by day');
  // a forecast-'Likely' player who then plays nothing is counted as a miss
  hist.players.push({ week: '9-1', tag: 'Z', fame: 0, decks: 0 });
  for (const w of ['8-1', '8-2', '8-3']) hist.players.push({ week: w, tag: 'Z', fame: 2500, decks: 16 });
  hist.days.push({ week: '9-1', tag: 'Z', day: 1, fame: 0 });
  const c2 = S.calibrate(hist, 1800);
  assert.ok(c2.bands.Likely.n - c2.bands.Likely.hit > c.bands.Likely.n - c.bands.Likely.hit, 'no-show counted as a miss');
  // a day-3 joiner is only forecast from day 3, against 2 days x 450
  hist.players.push({ week: '9-1', tag: 'L', fame: 950, decks: 8 });
  hist.days.push({ week: '9-1', tag: 'L', day: 3, fame: 500 });
  const c3 = S.calibrate(hist, 1800);
  assert.equal(c3.n, c2.n + 1, 'late joiner: forecast from day 3 against 1 day x 450 (already past it by day 4)');
  // excused players are skipped
  hist.notes = [{ week: '9-1', tag: 'L', kind: 'join', value: 'excused' }];
  assert.equal(S.calibrate(hist, 1800).n, c2.n);
  assert.equal(S.band(0.85), 'Likely'); assert.equal(S.band(0.5), 'At risk'); assert.equal(S.band(0.1), 'Unlikely');
  assert.ok(c.bands.Likely.hit / c.bands.Likely.n > 0.9, 'likely ones made it');
  assert.equal(S.calibrate({ wars: [], players: [], days: [] }, 1800), null);
  console.log(`Calibration checks passed (Brier ${c.brier.toFixed(3)} on ${c.n} forecasts)`);
}

// Season summary on the sample log: season 137 has 4 wars.
{
  const log = read('war-log.csv');
  const ss = S.seasonSummary(log, [], 137, 1800);
  assert.equal(ss.weeks.join(','), '137-1,137-2,137-3,137-4'); assert.ok(ss.complete);
  assert.ok(ss.top[0].total >= ss.top[1].total && ss.perfect.every(x => x.passed === 4));
  assert.equal(S.seasonSummary(log, [], 999, 1800), null);
  // 4 wars isn't the end of a season (some have 5): over only once a later season shows up, or after 5.
  const only = log.filter(r => String(r.season_key).startsWith('137-'));
  assert.equal(S.seasonSummary(only, [], 137, 1800).complete, false, '4 wars, no later season yet: not over');
  assert.equal(S.seasonSummary(only, [], 137, 1800, '137-5').complete, false, 'week 5 running: not over');
  assert.equal(S.seasonSummary(only, [], 137, 1800, '138-1').complete, true, 'the race has moved to season 138');
  assert.equal(S.seasonSummary(only, [{ week: '138-1' }], 137, 1800).complete, true);
  console.log(`Season checks passed (season 137 top: ${ss.top[0].name} ${ss.top[0].total}, ${ss.perfect.length} at 1800+ every war)`);
}

// Forecast spread matches real wars (checked 20 Nov 2026 on the clan's 10 wars: a player's full-war total varies by
// ~±260 medals; the old model said ~±66, so it showed 0% / 100% far too often).
{ const steady = { wars: 5, use: 1, perDeck: 150, sd: 16 };
  const f0 = S.forecast({ tag: 'X1', weeks: [] }, { target: 1800, day: 1, leftToday: 4, fame: 0, habits: steady });
  assert.ok(f0.high - f0.low >= 300, 'a war\'s total can swing by hundreds: ' + f0.low + '–' + f0.high);
  // perc's real case: ~105 a deck, plays everything, 450 after day 1 → reached 1,800 in 1 of their last 5 wars.
  const low = { wars: 5, use: 1, perDeck: 105, sd: 12 };
  const fp = S.forecast({ tag: 'X2', weeks: [] }, { target: 1800, day: 1, leftToday: 0, fame: 450, habits: low });
  assert.ok(fp.prob > 0.08 && fp.prob < 0.45, 'about 1 in 5, not ~3%: ' + fp.prob);
  assert.ok(Math.abs(fp.expected - (450 + 12 * 100)) <= 100, 'average kept: ' + fp.expected);
  console.log(`Forecast spread checks passed (steady player ${f0.low}–${f0.high}; low scorer ${Math.round(fp.prob * 100)}%)`); }

// This war counts: The Legend Vasi's real case (18 Dec), 1,700 of 1,800 on day 4 with all 12 decks played so far, usually
// plays 76% of decks. One deck reaches the target, so the only risk is skipping the day; this war makes that less likely.
{ const vasi = { wars: 10, use: 0.76, perDeck: 140, sd: 20 }, ctx = { target: 1800, day: 4, leftToday: 4, fame: 1700, habits: vasi };
  const before = S.forecast({ tag: 'V' }, ctx).prob, after = S.forecast({ tag: 'V' }, { ...ctx, thisWar: { days: 3, decks: 12 } });
  assert.ok(Math.abs(before - 0.76) < 0.04, 'history alone: the chance of playing at all (' + before + ')');
  assert.equal(S.band(after.prob), 'Likely', 'every deck played this war: on track (' + after.prob + ')');
  assert.match(after.basis, /this war 12 of 12 decks so far/);
  const skipper = S.forecast({ tag: 'V' }, { ...ctx, thisWar: { days: 3, decks: 0 } }).prob;
  assert.ok(skipper < before - 0.2, 'no decks this war: less likely than history alone (' + skipper + ')');
  console.log(`This-war forecast checks passed (Vasi ${Math.round(before * 100)}% → ${Math.round(after.prob * 100)}%)`); }

// Missed decks on finished days: one message per day, only for days that counted for the player.
{ const r = { target: 1800, chatLimit: 256 }, mk = (name, days, join) => ({ name, gone: false, warDays: days, join, res: { today: days[1] ?? 0, status: 'Need', need: 900 } });
  const list = [mk('A', [4, 1, null, null]), mk('B', [2, 4, null, null]), mk('C', [0, 0, null, null], '1')];
  const ms = L.chatLive(list, r, { day: 2, counts: (p, k) => (/^\d$/.test(p.join || '') ? k > Number(p.join) : true) });
  const missed = ms.find(m => m.title === 'Missed day 1');
  assert.match(missed.text, /^Missed decks yesterday: 2 unused[\s\S]*B: 2 unused/, 'total, then each name with their unused count');
  assert.ok(!/\bA: /.test(missed.text), 'A played all 4');
  assert.ok(!/\bC: /.test(missed.text), 'C joined during day 1: not counted');
  assert.ok(!ms.some(m => m.title === 'Missed this war'), 'day 2: the war so far is just yesterday, so no second message');
  // Day 4: yesterday (day 3) and the war so far (days 1-3), counting only days each player counts for.
  const list4 = [mk('A', [4, 1, 3, 2]), mk('B', [2, 4, 4, 4]), mk('C', [0, 0, 4, 4], '1'), mk('D', [4, 4, 4, 0])];
  const m4 = L.chatLive(list4, r, { day: 4, counts: (p, k) => (/^\d$/.test(p.join || '') ? k > Number(p.join) : true) });
  assert.match(m4.find(m => m.title === 'Missed day 3').text, /^Missed decks yesterday: 1 unused[\s\S]*A: 1 unused/);
  const war = m4.find(m => m.title === 'Missed this war').text;
  assert.match(war, /^Missed decks this war \(days 1-3\): 10 unused/, 'A 4 + C 4 (days 2-3 only) + B 2');
  assert.match(war, /- A: 4 of 12 unused\n- C: 4 of 8 unused\n- B: 2 of 12 unused/, 'most unused first; C only counts from day 2');
  assert.ok(!/\bD: /.test(war), 'D missed nothing on finished days (today isn\'t finished)');
  console.log('Missed decks message checks passed'); }

// Linked on Discord: one extra chance before a kick (a final warning), once until cleared; demotions unchanged.
{ const r = L.sanitizeRules({}).rules, wk = (key, fame) => ({ key, fame, decks: 16, boats: 0 });
  const mk = (extra = {}) => { const before = [wk('138-2', 1000), wk('138-1', 2000), wk('137-4', 2000)];
    return { tag: 'X', name: 'Xavi', role: 'member', cur: wk('138-3', 900), before, prev: before[0], weeks: [wk('138-3', 900), ...before], isNew: false, offlineDays: 0, ...extra }; };
  assert.equal(L.judgeEnd(mk(), r, 'full').status, 'Kick', 'not linked: second miss in a row is a kick');
  const fin = L.judgeEnd(mk({ linked: true }), r, 'full');
  assert.equal(fin.status, 'Warn'); assert.ok(fin.extra); assert.match(fin.why, /^Final warning: linked on Discord[\s\S]*second miss in a row/);
  assert.equal(L.judgeEnd(mk({ linked: true, extraIn: '138-2' }), r, 'full').status, 'Kick', 'extra chance already used (and not cleared): kick');
  const cleared = mk({ linked: true, extraIn: '137-1' });   // then 137-4, 138-1 at the target... and 138-2 under: not 3 in a row
  assert.equal(L.judgeEnd(cleared, r, 'full').status, 'Kick', 'used in 137-1, not cleared since (only 2 in a row): kick');
  const ok3 = mk({ linked: true, extraIn: '137-1' }); ok3.before = [wk('138-2', 1000), wk('138-1', 2000), wk('137-4', 2000), wk('137-3', 2000), wk('137-2', 2000)]; ok3.prev = ok3.before[0];
  assert.ok(L.judgeEnd(ok3, r, 'full').extra, 'cleared (3 wars in a row at the target since): the extra chance is back');
  assert.equal(L.judgeEnd(mk({ linked: true, role: 'elder' }), r, 'full').status, 'Demote', 'demotions still happen');
  assert.equal(L.judgeEnd(mk({ linked: true }), { ...r, linkBonus: false }, 'full').status, 'Kick', 'rule switched off');
  const msgs = L.chatEnd([{ ...mk({ linked: true }), res: fin }, { ...mk(), name: 'Yan', res: { status: 'Warn', why: 'First miss' } }], r);
  assert.match(msgs.find(m => m.title === 'Final warnings').text, /linked on our Discord[\s\S]*Xavi/);
  assert.match(msgs.find(m => m.title === 'Warnings').text, /Yan/); assert.doesNotMatch(msgs.find(m => m.title === 'Warnings').text, /Xavi/);
  console.log('Discord extra chance checks passed'); }

// Rank changes made on the last battle day are that war's decisions: judged by the rank going into day 4, and a
// demotion made then counts as done (real case, war 138-3: demoted at 08:45, an hour before the war ended).
{ const end = Date.parse('2026-11-23T09:43:00Z'), h = { events: [{ tag: 'M', kind: 'role', detail: 'elder>member', at: '2026-11-23T08:45:00Z' }] };
  assert.equal(L.roleAt(h, 'M', 'member', end - 864e5), 'elder', 'Elder going into day 4');
  assert.equal(L.roleAt(h, 'M', 'member', end), 'member', '(at the very end he was already a member)');
  assert.ok(L.autoDone({ roleEvents: [{ at: Date.parse('2026-11-23T08:45:00Z'), detail: 'elder>member' }] }, 'Demote', end - 864e5), 'the demotion on day 4 counts as done');
  console.log('Last-day decision checks passed'); }

// Kept on a warning while already on one (a leader's choice): "last warning" wording, not "first & only".
{ const r = L.sanitizeRules({}).rules, wk = (key, fame) => ({ key, fame, decks: 16, boats: 0 });
  const before = [wk('138-2', 1500), wk('138-1', 2000)];
  const perc = { name: 'perc', before, weeks: [wk('138-3', 1750), ...before], warnedIn: '138-2', res: { status: 'Warn', why: 'Changed by a leader' } };
  const fresh = { name: 'Vasi', before, weeks: [wk('138-3', 1400), ...before], warnedIn: null, res: { status: 'Warn', why: 'First miss' } };
  const ms = L.chatEnd([perc, fresh], r);
  assert.match(ms.find(m => m.title === 'Last warnings').text, /already warned[\s\S]*perc/);
  assert.match(ms.find(m => m.title === 'Warnings').text, /Vasi/); assert.doesNotMatch(ms.find(m => m.title === 'Warnings').text, /perc/);
  console.log('Last warning wording checks passed'); }

// The results message says what actually happened in game from the start of the last battle day: suggested kicks that
// left are "kicked", anyone else who went "left the clan", and only demotions/promotions seen in game are listed.
{ const r = L.sanitizeRules({}).rules, from = Date.parse('2026-11-22T09:43:00Z'), cur = f => ({ key: '138-3', fame: f, decks: 16, boats: 0 });
  const p = (name, status, extra = {}) => ({ name, cur: cur(900), weeks: [cur(900)], before: [], res: { status, why: '' }, ...extra });
  const list = [
    p('Kicked1', 'Kick', { gone: true, leftAt: from + 3600e3, res: { status: 'Kick', why: 'Second miss in a row' } }),
    p('Went', 'Left', { gone: true, leftAt: from + 3600e3, res: { status: 'Left', why: 'Left', before: { status: 'Warn', why: 'First miss' } } }),
    p('Removed', 'Left', { gone: true, removed: true, leftAt: from + 3600e3, res: { status: 'Left', why: 'Left', before: { status: 'Warn', why: 'First miss' } } }),
    p('LongGone', 'Left', { gone: true, leftAt: from - 30 * 864e5, res: { status: 'Left', why: 'Left', before: { status: 'Kick', why: 'x' } } }),
    p('Dem', 'Demote', { done: { auto: true }, res: { status: 'Demote', why: 'Demoted after this war' } }),
    p('NotYet', 'Demote', { done: { auto: false } }),
  ];
  const t = L.chatEnd(list, r, { from }).find(m => m.title.startsWith('Update')).text;
  assert.match(t, /Kicked:\n- Kicked1 \(900 medals, 2nd miss in a row\)/);
  assert.match(t, /Kicked:\n- Kicked1[^\n]*\n- Removed \(900 medals, under target\)/, 'seen to be removed while offline: kicked');
  assert.match(t, /Left the clan:\n- Went \(900 medals, under target\)/);
  assert.match(t, /Demoted:\n- Dem/); assert.doesNotMatch(t, /NotYet|LongGone/);
  console.log('Actual-results message checks passed'); }

// Discord invite in the rules: only a real invite link is kept; the join messages use it (and follow the extra-chance rule).
{ assert.equal(L.sanitizeRules({ discordInvite: ' https://discord.gg/ZDkTGAbWjT ' }).rules.discordInvite, 'https://discord.gg/ZDkTGAbWjT');
  assert.equal(L.sanitizeRules({ discordInvite: 'https://evil.example/x' }).rules.discordInvite, '', 'not a Discord invite: dropped');
  assert.equal(L.chatJoin(L.sanitizeRules({}).rules).length, 0, 'no invite set: no message');
  const r = L.sanitizeRules({ discordInvite: 'https://discord.gg/ZDkTGAbWjT' }).rules, [join, how] = L.chatJoin(r);
  assert.match(join.text, /EXTRA CHANCE[\s\S]*Join: https:\/\/discord\.gg\/ZDkTGAbWjT$/); assert.ok(join.text.length <= 256 && how.text.length <= 256, 'fits clan chat');
  assert.doesNotMatch(L.chatJoin({ ...r, linkBonus: false })[0].text, /EXTRA CHANCE/);
  console.log('Discord join message checks passed'); }
