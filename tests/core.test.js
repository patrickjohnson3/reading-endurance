import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { newSession, ReadingClock, recoveryDuration, recoverSession, completeSession, recommend, statistics,
  emptyData, validateData, LocalStore, STORAGE_KEY } from '../core.js';

function live(options = {}) {
  const session = newSession({ id: 'active', owner: 'tab-a', mode: 'train', target: 10,
    prescribed: 10, cue: 'vibration', confidenceEnabled: true, targetCue: false, wall: 1000000, ...options });
  return { session, clock: new ReadingClock(session, 0, 1000000) };
}
function record(options = {}) {
  const data = emptyData();
  const { session, clock } = live({ cue: 'off' });
  clock.finish(600000, 1600000);
  data.active = session;
  return { ...completeSession(data, 'comfortable', null).sessions[0], ...options };
}
function records(list) {
  return list.map((options, index) => record({ id: `session-${index}`, order: index + 1,
    finishedAt: 1600000 + index * 1000000, ...options }));
}

test('timestamp arithmetic excludes pauses, can finish paused, and freezes immediately', () => {
  const { session, clock } = live();
  clock.sample(15000, 1015000);
  clock.pause(25000, 1025000);
  clock.pause(30000, 1030000); // double tap
  clock.sample(90000, 1090000);
  assert.equal(session.activeMs, 25000);
  assert.equal(session.interruptions, 1);
  clock.resume(100000, 1100000);
  clock.sample(130000, 1130000);
  clock.pause(135000, 1135000);
  clock.finish(200000, 1200000);
  clock.finish(300000, 1300000);
  clock.sample(400000, 1400000);
  assert.equal(session.activeMs, 60000);
  assert.equal(session.finishedAt, 1200000);
  assert.equal(session.state, 'awaiting-feedback');
});

test('one confidence attempt at active deadline; target never ends a session', () => {
  const { session, clock } = live({ target: 2, targetCue: true });
  clock.sample(119000, 1119000); // delayed callback before deadline
  assert.deepEqual(clock.sample(120000, 1120000), ['confidence']);
  assert.deepEqual(clock.sample(121000, 1121000), []);
  assert.equal(session.confidence.passed, true);
  assert.equal(session.confidence.attempted, true);
  assert.equal(session.targetSignal.passed, true);
  assert.equal(session.targetSignal.attempted, false);
  assert.equal(session.state, 'running');
});

test('target signal can replace confidence at two minutes, or occur separately later', () => {
  const targetOnly = live({ target: 2, targetCue: true, confidenceEnabled: false });
  targetOnly.clock.sample(119000, 1119000);
  assert.deepEqual(targetOnly.clock.sample(120000, 1120000), ['target']);
  assert.equal(targetOnly.session.confidence.attempted, false);
  const later = live({ target: 3, targetCue: true });
  later.clock.sample(119000, 1119000);
  assert.deepEqual(later.clock.sample(120000, 1120000), ['confidence']);
  later.clock.sample(179000, 1179000);
  assert.deepEqual(later.clock.sample(180000, 1180000), ['target']);
  assert.deepEqual(later.clock.sample(181000, 1181000), []);
});

test('deadline and delivery attempt are distinct when off, hidden, resumed, late or finishing', () => {
  for (const kind of ['off', 'hidden', 'resumed', 'late', 'finish']) {
    const { session, clock } = live({ cue: kind === 'off' ? 'off' : 'vibration' });
    clock.sample(119000, 1119000);
    if (kind === 'finish') clock.finish(120000, 1120000);
    else assert.deepEqual(clock.sample(kind === 'late' ? 130000 : 120000, kind === 'late' ? 1130000 : 1120000,
      { visible: kind !== 'hidden', resumed: kind === 'resumed' }), []);
    assert.equal(session.confidence.passed, true, kind);
    assert.equal(session.confidence.attempted, false, kind);
    assert.deepEqual(clock.sample(131000, 1131000), [], kind);
  }
});

test('cue eligibility is rechecked against fresh clocks without changing reading time', () => {
  for (const type of ['confidence', 'target']) {
    const { session, clock } = live({ target: 3, targetCue: true, confidenceEnabled: type === 'confidence' });
    const deadline = type === 'confidence' ? 120000 : 180000;
    clock.sample(deadline - 1000, 1000000 + deadline - 1000);
    assert.deepEqual(clock.sample(deadline, 1000000 + deadline), [type]);
    const sampled = structuredClone(session);
    assert.equal(clock.isCuePunctual(type, deadline + 1500, 1000000 + deadline + 1500), true);
    assert.equal(clock.isCuePunctual(type, deadline + 1501, 1000000 + deadline + 1501), false);
    assert.equal(clock.isCuePunctual(type, deadline, 1000000 + deadline + 2001), false, 'Clock ambiguity must prevent delivery');
    assert.deepEqual(session, sampled, 'A delivery check must not advance or freeze the reading clock');
    clock.finish(deadline + 1000, 1000000 + deadline + 1000);
    assert.equal(clock.isCuePunctual(type, deadline + 1000, 1000000 + deadline + 1000), false);
  }
});

test('paused time cannot cross the confidence deadline', () => {
  const { session, clock } = live();
  clock.pause(119000, 1119000);
  assert.deepEqual(clock.sample(500000, 1500000), []);
  assert.equal(session.confidence.passed, false);
  clock.resume(600000, 1600000);
  assert.deepEqual(clock.sample(601000, 1601000), ['confidence']);
});

test('wall clock changes do not inflate or reverse active duration; uncertainty suppresses cue', () => {
  for (const wall of [1000, 99999999]) {
    const { session, clock } = live();
    clock.sample(119000, 1119000);
    assert.deepEqual(clock.sample(120000, wall), []);
    assert.equal(session.activeMs, 120000);
    assert.equal(session.uncertain, true);
  }
});

test('live reads include screen-lock time even when the monotonic clock stops or advances only partly', () => {
  for (const monoDuringLock of [0, 5000, 600000]) {
    const { session, clock } = live({ targetCue: true });
    clock.sample(540000, 1540000);
    clock.sample(540000, 1540000, { visible: false, allowCue: false });
    assert.deepEqual(clock.sample(540000 + monoDuringLock, 2140000, { resumed: true }), []);
    assert.equal(session.activeMs, 1140000, 'Nine minutes plus ten locked minutes must be nineteen minutes');
    assert.equal(session.state, 'running', 'Reaching the target must not end the read');
    assert.equal(session.uncertain, monoDuringLock !== 600000);
    assert.equal(session.targetSignal.passed, true);
    assert.equal(session.targetSignal.attempted, false);
    clock.sample(540000 + monoDuringLock, 2140000, { resumed: true });
    clock.sample(541000 + monoDuringLock, 2141000);
    assert.equal(session.activeMs, 1141000, 'Repeated lifecycle samples must not count a gap twice');
  }
  const finishing = live();
  finishing.clock.sample(540000, 1540000, { visible: false });
  finishing.clock.finish(540000, 2140000);
  assert.equal(finishing.session.activeMs, 1140000, 'Finish must catch up even before a foreground timer callback');
  assert.equal(finishing.session.state, 'awaiting-feedback');
});

test('short background callbacks cannot hide cumulative sleep time', () => {
  for (const step of [250, 1000, 1999, 2000, 5000, 300000]) {
    for (const awakeFraction of [0, 0.1, 1]) {
      const { session, clock } = live({ target: 5, targetCue: true });
      clock.sample(30000, 1030000);
      clock.sample(30000, 1030000, { visible: false });
      for (let elapsed = 0; elapsed < 300000;) {
        elapsed = Math.min(300000, elapsed + step);
        assert.deepEqual(clock.sample(30000 + elapsed * awakeFraction, 1030000 + elapsed, { visible: false }), []);
      }
      const mono = 30000 + 300000 * awakeFraction;
      assert.deepEqual(clock.sample(mono, 1330000, { resumed: true }), []);
      assert.equal(session.activeMs, 330000, `30 seconds plus five locked minutes, step ${step}, awake fraction ${awakeFraction}`);
      assert.equal(session.uncertain, awakeFraction !== 1);
      assert.equal(session.confidence.passed, true); assert.equal(session.targetSignal.passed, true);
      assert.equal(session.confidence.attempted, false); assert.equal(session.targetSignal.attempted, false);
      clock.sample(mono, 1330000, { resumed: true });
      clock.sample(mono + 1000, 1331000);
      assert.equal(session.activeMs, 331000, 'Returning and repeated callbacks cannot count the gap again');
    }
  }
});

test('cumulative hidden drift keeps the two-second tolerance and ends at Pause or Finish', () => {
  const { session, clock } = live();
  clock.sample(30000, 1030000);
  clock.sample(30000, 1030000, { visible: false });
  clock.sample(30000, 1031000, { visible: false });
  clock.sample(30000, 1032000, { visible: false });
  assert.equal(session.activeMs, 30000); assert.equal(session.uncertain, false);
  clock.sample(30000, 1032001, { visible: false });
  assert.equal(session.activeMs, 32001); assert.equal(session.uncertain, true);
  for (const transition of ['pause', 'finish']) {
    const { session: s, clock: c } = live();
    c.sample(30000, 1030000);
    c.sample(30000, 1030000, { visible: false });
    for (let second = 1; second <= 299; second++) c.sample(30000, 1030000 + second * 1000, { visible: false });
    c[transition](30000, 1330000);
    assert.equal(s.activeMs, 330000, `${transition} must include the final hidden interval`);
    c.sample(30000, 1930000, { visible: false });
    assert.equal(s.activeMs, 330000, `${transition} must freeze the hidden total`);
    if (transition === 'pause') {
      c.resume(30000, 1930000);
      c.sample(31000, 1931000);
      assert.equal(s.activeMs, 331000, 'Resume must not retain the previous hidden interval');
    }
  }
});

test('hidden wall adjustments do not reverse time or stop subsequent active intervals', () => {
  const { session, clock } = live();
  clock.sample(30000, 1030000);
  clock.sample(30000, 1030000, { visible: false });
  clock.sample(31000, 1331000, { visible: false });
  assert.equal(session.activeMs, 331000);
  clock.sample(32000, 1032000, { visible: false }); // Undo a wall adjustment; retain the active second.
  assert.equal(session.activeMs, 332000);
  clock.sample(33000, 1033000, { visible: false });
  assert.equal(session.activeMs, 333000);
  assert.equal(session.uncertain, true);
});

test('wall fallback cannot count paused or finished time, carry a hidden baseline through Resume, or reverse time', () => {
  const { session, clock } = live();
  clock.pause(540000, 1540000);
  clock.sample(540000, 2140000, { visible: false, resumed: true });
  assert.equal(session.activeMs, 540000, 'Ten locked minutes while paused must not count');
  clock.resume(540000, 2140000);
  clock.sample(541000, 2741000); // A forward wall adjustment in the new foreground interval.
  assert.equal(session.activeMs, 541000, 'Resume must discard visibility from the paused interval');
  clock.pause(541000, 2741000);
  clock.finish(541000, 3341000);
  clock.sample(541000, 3941000, { visible: false });
  assert.equal(session.activeMs, 541000, 'Finish while paused must freeze the duration');

  const backward = live();
  backward.clock.sample(60000, 1060000, { visible: false });
  backward.clock.sample(61000, 1000, { resumed: true });
  assert.equal(backward.session.activeMs, 61000, 'A backward wall adjustment must not subtract active time');
  assert.equal(backward.session.uncertain, true);
});

test('recovery duration preserves untouched milliseconds and accepts explicit fractional minutes', () => {
  assert.equal(recoveryDuration(578038.4), 578038.4);
  assert.equal(recoveryDuration(578038.4, '9.6'), 576000);
  assert.equal(recoveryDuration(2400), 2400); // Displays 0.0, not zero active time.
  assert.equal(recoveryDuration(604797600), 604797600); // Displays 10080.0, still below the ceiling.
  for (const [text, expected] of [['0', 0], ['10080', 604800000], ['0.000001', 0.06], ['1.23456789', 74074.0734]])
    assert.ok(Math.abs(recoveryDuration(60000, text) - expected) < 0.000001);
});

test('recovery duration rejects empty, nonfinite and out-of-range values without rounding them into range', () => {
  for (const text of ['', ' ', 'NaN', 'Infinity', '-Infinity', '1e309', '-0.000001', '10080.0001'])
    assert.throws(() => recoveryDuration(60000, text), /0 to 10,080 minutes/);
  for (const savedMs of [NaN, Infinity, -Infinity, -1, 604800001, null, '60000'])
    assert.throws(() => recoveryDuration(savedMs), /0 to 10,080 minutes/);
});

test('repeated recovery and resume count only new active intervals and retain eligibility and cue provenance', () => {
  const { session } = live({ target: 10, targetCue: true });
  session.activeMs = 578038.4;
  session.confidence = { passed: true, attempted: true, suppressed: false };
  const source = structuredClone(session);
  const recovered = recoverSession(session, recoveryDuration(session.activeMs), 'tab-b', 20000000);
  assert.deepEqual(session, source, 'Recovery must not mutate the accepted checkpoint');
  const first = new ReadingClock(recovered, 2000, 20000000);
  first.resume(62000, 20060000); // Time on recovery screen is excluded.
  first.resume(72000, 20070000); // A repeated Resume must not reset the baseline.
  first.sample(82000, 20080000);
  assert.equal(recovered.activeMs, 598038.4);
  const again = recoverSession(recovered, recoveryDuration(recovered.activeMs), 'tab-c', 40000000);
  const second = new ReadingClock(again, 0, 40000000);
  second.resume(600000, 40600000);
  second.finish(630000, 40630000);
  second.finish(640000, 40640000);
  assert.equal(again.activeMs, 628038.4);
  assert.equal(again.uncertain, true);
  assert.equal(again.interruptions, 1);
  assert.deepEqual(again.confidence, { passed: true, attempted: true, suppressed: true });
  assert.deepEqual(again.targetSignal, { passed: true, attempted: false, suppressed: true });
  assert.equal(again.prescribedTarget, 10); assert.equal(again.targetMinutes, 10);
  const data = emptyData(); data.active = again;
  data.sessions = [record({ id: 'prior', order: 1 })]; data.nextOrder = 2;
  const saved = completeSession(data, 'comfortable', null);
  assert.equal(completeSession(saved, 'comfortable', null), null);
  assert.deepEqual(recommend(10, saved.sessions), { target: 10, comfortableCount: 0, countTarget: null });
  assert.equal(statistics([saved.sessions[1]]).comfortableMs, 0);
  assert.equal(statistics([saved.sessions[1]], new Date(40630000)).weekMs, 628038.4);
});

test('recovery uses confirmed duration, excludes downtime, and suppresses all remaining cues', () => {
  const { session } = live({ target: 5, targetCue: true });
  session.activeMs = 60000;
  const recovered = recoverSession(session, 90000, 'tab-b', 999999999);
  assert.equal(recovered.activeMs, 90000);
  assert.equal(recovered.interruptions, 1);
  assert.equal(recovered.uncertain, true);
  assert.equal(recovered.state, 'paused');
  const clock = new ReadingClock(recovered, 0, 999999999);
  clock.resume(100000, 1000099999);
  clock.sample(129000, 1000128999);
  assert.deepEqual(clock.sample(130000, 1000129999), []);
  clock.sample(309000, 1000308999);
  assert.deepEqual(clock.sample(310000, 1000309999), []);
  assert.equal(recovered.confidence.passed, true);
  assert.equal(recovered.targetSignal.passed, true);
});

test('sleep catch-up crosses confidence without delivery and suppresses a later target', () => {
  const { session, clock } = live({ target: 3, targetCue: true });
  clock.sample(60000, 1060000);
  clock.sample(60000, 1060000, { visible: false });
  assert.deepEqual(clock.sample(60000, 1120000, { resumed: true }), []); // One minute of sleep.
  assert.equal(session.activeMs, 120000);
  assert.equal(session.uncertain, true);
  assert.equal(session.confidence.passed, true);
  assert.equal(session.targetSignal.passed, false);
  clock.sample(119000, 1179000);
  assert.deepEqual(clock.sample(120000, 1180000), []);
  assert.equal(session.activeMs, 180000);
  assert.equal(session.targetSignal.passed, true);
  assert.equal(session.confidence.attempted, false);
  assert.equal(session.targetSignal.attempted, false);
});

test('duplicate completion cannot duplicate records, feedback estimates are optional and constrained', () => {
  const data = emptyData();
  const { session, clock } = live();
  data.active = session;
  assert.equal(completeSession(data, null, null), null);
  clock.finish(121000, 1121000);
  assert.throws(() => completeSession(data, 'lost', 3));
  assert.throws(() => completeSession(data, 'lost', -1));
  const saved = completeSession(data, 'lost', null);
  assert.equal(saved.sessions[0].engagedMinutes, null);
  assert.equal(saved.sessions[0].activeMs, 121000);
  assert.equal(completeSession(saved, 'lost', null), null);
  assert.equal(completeSession({ ...saved, active: session }, 'lost', null), null);
});

test('completed candidates and pending sessions own independent signal state', () => {
  const data = emptyData();
  const { session, clock } = live({ target: 2, targetCue: true });
  data.active = session;
  clock.finish(121000, 1121000);
  const pending = structuredClone(data);
  const candidate = completeSession(data, 'comfortable', null);
  assert.deepEqual(data, pending, 'Preparing completion must leave accepted data unchanged');
  for (const field of ['confidence', 'targetSignal']) {
    data.active[field].attempted = true;
    assert.deepEqual(candidate.sessions[0][field], pending.active[field],
      `Changing pending ${field} must not change the completed candidate`);
    candidate.sessions[0][field].suppressed = true;
    assert.equal(data.active[field].suppressed, false,
      `Changing completed ${field} must not change the pending read`);
  }
});

test('two comfortable successes at a chosen target add two minutes with ceiling', () => {
  assert.equal(recommend(10, records([{}])).target, 10);
  assert.equal(recommend(10, records([{}, {}])).target, 12);
  assert.equal(recommend(10, records([{}, {}, { targetMinutes: 12, activeMs: 720000 }])).target, 12);
  assert.equal(recommend(59, records([{ targetMinutes: 59, activeMs: 3600000 }, { targetMinutes: 59, activeMs: 3600000 }])).target, 60);
  assert.equal(recommend(60, records([{ targetMinutes: 60, activeMs: 3600000 }, { targetMinutes: 60, activeMs: 3700000 }])).target, 60);
});

test('challenging and early outcomes hold the chosen target and reset the comfortable count', () => {
  for (const middle of [{ outcome: 'challenging' }, { activeMs: 599999 }, { outcome: 'challenging', activeMs: 10000 }]) {
    const history = records([{}, middle, {}]);
    const held = recommend(10, history.slice(0, 2));
    assert.equal(held.target, 10, 'A challenging or early read must hold immediately');
    assert.equal(held.comfortableCount, 0, 'A hold must reset consecutive comfortable successes');
    const result = recommend(10, history);
    assert.equal(result.target, 10);
    assert.equal(result.comfortableCount, 1);
  }
});

test('lost thread uses floor of supplied estimate, bounds at two and chosen target', () => {
  for (const [estimate, expected] of [[null,8], [7.9,7], [0,2], [1.9,2], [15,10]]) {
    const result = recommend(10, records([{}, { outcome: 'lost', engagedMinutes: estimate, activeMs: 1000000 }]));
    assert.equal(result.target, expected);
    assert.equal(result.comfortableCount, 0);
  }
  assert.equal(recommend(2, records([{ targetMinutes: 2, outcome: 'lost' }])).target, 2);
});

test('ineligible sessions hold recommendation, break success count, and do not regress', () => {
  for (const [reason, excluded] of [
    ['interrupted', { interruptions: 1 }], ['uncertain', { uncertain: true }],
    ['external stop', { outcome: 'external' }], ['unrated', { outcome: null }],
    ['two-minute start', { mode: 'start', targetMinutes: null, prescribedTarget: null }],
    ['just read', { mode: 'free', targetMinutes: null, prescribedTarget: null }]
  ]) {
    for (const reading of [
      { outcome: 'comfortable', activeMs: 1200000, targetMinutes: 20, engagedMinutes: null },
      { outcome: 'lost', activeMs: 600000, targetMinutes: 20, engagedMinutes: 3 }
    ]) {
      const middle = { ...reading, ...excluded, startedAt: 4000000 - reading.activeMs, finishedAt: 4000000,
        targetSignal: { passed: reading.activeMs >= 1200000, attempted: false, suppressed: false } };
      if (middle.outcome !== 'lost') middle.engagedMinutes = null;
      if (middle.mode && middle.mode !== 'train') middle.targetSignal = { passed: false, attempted: false, suppressed: false };
      const history = records([{}, middle, { startedAt: 4400000, finishedAt: 5000000 }]);
      validateData({ ...emptyData(), sessions: history, nextOrder: 4 });
      assert.deepEqual(recommend(10, history.slice(0, 2)), { target: 10, comfortableCount: 0, countTarget: null },
        `${reason} must hold the existing recommendation after ${reading.outcome}`);
      assert.deepEqual(recommend(10, history), { target: 10, comfortableCount: 1, countTarget: 10 },
        `${reason} must break consecutive successes`);
    }
  }
});

test('override starts its own count without borrowing a shorter success', () => {
  const history = records([{}, { targetMinutes: 20, activeMs: 1200000 }]);
  assert.equal(recommend(10, history).target, 20);
  assert.equal(recommend(10, history).comfortableCount, 1);
  history.push(record({ id: 'third', order: 3, finishedAt: 3600000, targetMinutes: 20, activeMs: 1200000 }));
  assert.equal(recommend(10, history).target, 22);
});

test('edits, deletes and manual changes replay deterministically; timestamp ties use order', () => {
  const history = records([{}, {}]);
  assert.equal(recommend(10, history).target, 12);
  assert.equal(recommend(10, [{ ...history[0], outcome: 'challenging' }, history[1]]).target, 10);
  assert.equal(recommend(10, history.slice(1)).target, 10);
  const change = { kind: 'target', id: 'manual', at: history[1].finishedAt, order: 3, target: 30 };
  assert.equal(recommend(10, [...history].reverse(), [change]).target, 30);
  assert.equal(recommend(10, history, [{ ...change, at: history[0].finishedAt, order: 3 }]).target, 10);
  assert.equal(recommend(10, [], [change]).target, 30);
});

test('honest records exclude interrupted, uncertain and unrated reads; totals retain them', () => {
  const now = new Date(2026, 9, 4, 12);
  const history = records([
    { activeMs: 720000 }, { activeMs: 900000, outcome: 'challenging' },
    { activeMs: 9999999, interruptions: 1 }, { activeMs: 9999999, uncertain: true },
    { activeMs: 9999999, outcome: null }, { activeMs: 10000, outcome: 'external' }
  ]).map(s => ({ ...s, finishedAt: +now - 1000 }));
  const stats = statistics(history, now);
  assert.equal(stats.comfortableMs, 720000);
  assert.equal(stats.challengingMs, 900000);
  assert.equal(stats.weekCount, 6);
  assert.equal(stats.weekMs, 31629997);
  assert.deepEqual(stats.continuation, { numerator: 5, denominator: 5 });
  history[0].finishedAt = +new Date(2026, 8, 27, 23, 59);
  assert.equal(statistics(history, now).weekCount, 5);
  assert.deepEqual(statistics([], now).continuation, { numerator: 0, denominator: 0 });
});

test('continuation includes exactly two minutes and requires at least twelve minutes', () => {
  const now = new Date(2026, 9, 4, 12);
  const history = [119999, 120000, 600000, 719999, 720000].map(activeMs => ({
    activeMs, finishedAt: +now, interruptions: 0, uncertain: false, outcome: null
  }));
  assert.deepEqual(statistics(history, now).continuation, { numerator: 1, denominator: 4 });
});

test('weekly totals include Monday midnight through Sunday and exclude the prior Sunday', () => {
  const now = new Date(2026, 9, 4, 12);
  const history = [
    new Date(2026, 8, 27, 23, 59, 59, 999),
    new Date(2026, 8, 28),
    new Date(2026, 9, 2, 12),
    new Date(2026, 9, 4, 10)
  ].map(finishedAt => ({
    activeMs: 60000, finishedAt: +finishedAt, interruptions: 0, uncertain: false, outcome: null
  }));
  const stats = statistics(history, now);
  assert.equal(stats.weekCount, 3);
  assert.equal(stats.weekMs, 180000);
});

test('frozen v1 exports retain their storage identity, records and replay behavior', () => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/reading-endurance-v1.json', import.meta.url), 'utf8'));
  const memory = new Map([['reading-endurance-v1', JSON.stringify(fixture)]]);
  const store = new LocalStore({ getItem: key => memory.get(key) ?? null, setItem: (key, value) => memory.set(key, value) });
  const loaded = store.load();
  const expected = { ...fixture, version: 2, settings: { ...fixture.settings, keepScreenAwake: false } };
  assert.equal(STORAGE_KEY, 'reading-endurance-v1', 'Schema versions must preserve the established data/lock identity');
  assert.deepEqual(loaded, expected, 'Loading must upgrade the version and preserve history and settings');
  assert.equal(memory.get(STORAGE_KEY), JSON.stringify(fixture), 'Loading alone must leave the original data in place');
  assert.equal(recommend(loaded.settings.initialTarget, loaded.sessions, loaded.targetChanges).target, 7);
  store.save(loaded);
  assert.deepEqual(JSON.parse(memory.get('reading-endurance-v1')), expected, 'Saving must retain every accepted field');
  const unsupported = JSON.stringify({ ...fixture, version: 3 });
  memory.set('reading-endurance-v1', unsupported);
  assert.throws(() => store.load());
  assert.equal(memory.get('reading-endurance-v1'), unsupported, 'Unsupported data must stay available for export');
});

test('versioned schema round trip, duplicate IDs/orders, unsupported version and invalid values', () => {
  const data = emptyData();
  data.sessions = records([{}, { outcome: 'lost', engagedMinutes: null }]);
  data.nextOrder = 3;
  assert.deepEqual(validateData(JSON.parse(JSON.stringify(data))), data);
  for (const mutate of [d => d.version = 3, d => d.sessions[0].activeMs = -1,
    d => d.sessions[1].id = d.sessions[0].id, d => d.sessions[1].order = d.sessions[0].order,
    d => d.sessions[0].engagedMinutes = 99, d => d.settings.cue = 'automatic',
    d => d.sessions[0].targetMinutes = 61, d => d.nextOrder = 1]) {
    const invalid = structuredClone(data); mutate(invalid);
    assert.throws(() => validateData(invalid));
  }
  const unknown = structuredClone(data); unknown.untrusted = '<script>'; unknown.settings.extra = true;
  assert.deepEqual(validateData(unknown), data);
});

test('combined cues survive storage and validation for settings, pending reads, and history', () => {
  const data = emptyData();
  data.settings.cue = 'both';
  data.sessions = records([{ cue: 'both' }]);
  data.nextOrder = 2;
  data.active = live({ cue: 'both' }).session;
  const memory = new Map();
  const store = new LocalStore({ getItem: key => memory.get(key) ?? null, setItem: (key, value) => memory.set(key, value) });
  store.save(data);
  assert.deepEqual(store.load(), data);
  assert.deepEqual(validateData(JSON.parse(memory.get(STORAGE_KEY))), data);
  assert.throws(() => validateData({ ...data, version: 1 }));
});

test('screen wake preference defaults off, survives storage, and validates optional v1 input', () => {
  const data = emptyData();
  assert.equal(data.settings.keepScreenAwake, false);
  const old = structuredClone(data);
  old.version = 1;
  delete old.settings.keepScreenAwake;
  assert.deepEqual(validateData(old), data, 'v1 data must upgrade and default the missing preference off');
  const memory = new Map();
  const store = new LocalStore({ getItem: key => memory.get(key) ?? null, setItem: (key, value) => memory.set(key, value) });
  for (const enabled of [true, false]) {
    data.settings.keepScreenAwake = enabled;
    store.save(data);
    assert.deepEqual(store.load(), data, 'Exported and stored preferences must retain the selected boolean');
  }
  for (const value of [null, 0, 1, 'false', {}, []]) {
    const invalid = structuredClone(data); invalid.settings.keepScreenAwake = value;
    assert.throws(() => validateData(invalid), 'Only a boolean or a missing legacy field is valid');
  }
});

test('pending read IDs cannot collide with saved reads or manual target changes', () => {
  const data = emptyData();
  data.sessions = records([{}]);
  data.targetChanges = [{ kind: 'target', id: 'manual', at: 2000000, order: 2, target: 20 }];
  data.nextOrder = 3;
  data.active = newSession({ id: 'pending', owner: 'tab-a', mode: 'train', target: 20,
    prescribed: 20, cue: 'off', wall: 3000000 });
  new ReadingClock(data.active, 0, 3000000).finish(60000, 3060000);
  assert.deepEqual(validateData(structuredClone(data)), data, 'The pending read must otherwise be valid');
  for (const id of [data.sessions[0].id, data.targetChanges[0].id]) {
    const invalid = structuredClone(data);
    invalid.active.id = id;
    assert.throws(() => validateData(invalid), /not a valid Reading Endurance/, `Pending ID ${id} must be rejected`);
  }
});

test('storage writes normalize a snapshot without taking ownership of the live model', () => {
  const memory = new Map();
  const store = new LocalStore({ setItem: (key, value) => memory.set(key, value) });
  const data = emptyData();
  const { session, clock } = live();
  data.active = session;
  data.extra = 'ignored root field';
  session.extra = 'ignored active field';
  const before = structuredClone(data);
  const result = store.save(data);
  assert.deepEqual(data, before, 'A write must not replace or normalize the caller-owned model');
  const stored = JSON.parse(memory.get(STORAGE_KEY));
  assert.equal(stored.extra, undefined);
  assert.equal(stored.active.extra, undefined);
  clock.sample(15000, 1015000);
  store.save(data);
  assert.equal(data.active.activeMs, 15000);
  assert.equal(JSON.parse(memory.get(STORAGE_KEY)).active.activeMs, 15000, 'The next write must follow live clock updates');
  assert.equal(result, undefined, 'The write API must not supply an alternate model for the caller to adopt');
});

test('blocked, unavailable, corrupt and failed storage never masquerade as a successful save', () => {
  const memory = new Map();
  const storage = { getItem: key => memory.get(key) ?? null, setItem: (key, value) => memory.set(key, value) };
  const store = new LocalStore(storage);
  assert.deepEqual(store.load(), emptyData());
  store.save(emptyData());
  assert.deepEqual(store.load(), emptyData());
  memory.set(STORAGE_KEY, '{broken');
  assert.throws(() => store.load());
  assert.equal(memory.get(STORAGE_KEY), '{broken');
  const blocked = new LocalStore({ getItem() { throw new Error('blocked'); }, setItem() { throw new Error('quota'); } });
  assert.throws(() => blocked.load());
  assert.throws(() => blocked.save(emptyData()));
});
