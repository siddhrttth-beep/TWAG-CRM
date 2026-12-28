// Dates and times in the browser are shown in office time, wherever the browser is.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addDays, at, clock, dayStart, fromLocalInput, parts, setZone, shortDate, toLocalInput, zone } from '../web/src/lib/fmt.ts';

const utc = (y: number, m: number, d: number, h = 0, min = 0) => Date.UTC(y, m - 1, d, h, min);

test('office time is India time until the server says otherwise, whatever zone the machine is in', () => {
  process.env.TZ = 'America/Los_Angeles';
  assert.equal(zone(), 'Asia/Kolkata');
  const t = utc(2026, 12, 28, 18, 30); // midnight starting Tuesday 29 December in India
  assert.deepEqual(parts(t), { year: 2026, month: 12, day: 29, hour: 0, minute: 0, weekday: 2 });
  assert.equal(at(2026, 12, 29, 9, 0), utc(2026, 12, 29, 3, 30));
  assert.equal(dayStart(utc(2026, 12, 29, 12, 0)), t);
  assert.equal(clock(at(2026, 12, 29, 17, 5)), '5:05 PM');
  assert.match(shortDate(t), /Tue,? 29 Dec/);
});

test('date and time inputs round-trip in office time', () => {
  const t = at(2027, 1, 4, 14, 45);
  assert.deepEqual(toLocalInput(t), { date: '2027-01-04', time: '14:45' });
  assert.equal(fromLocalInput('2027-01-04', '14:45'), t);
});

test('days roll over months and years, and adding days keeps the clock time', () => {
  assert.equal(at(2026, 12, 32, 9, 0), at(2027, 1, 1, 9, 0));
  assert.equal(addDays(at(2026, 12, 29, 9, 0), 7), at(2027, 1, 5, 9, 0));
  assert.equal(addDays(at(2027, 3, 1, 9, 0), -1), at(2027, 2, 28, 9, 0));
});

test('a zone with clock changes is handled on both sides of the change', () => {
  setZone('America/New_York');
  assert.equal(at(2026, 3, 7, 12, 0), utc(2026, 3, 7, 17, 0)); // winter time, UTC-5
  assert.equal(at(2026, 3, 9, 12, 0), utc(2026, 3, 9, 16, 0)); // summer time, UTC-4
  assert.equal(addDays(at(2026, 3, 7, 12, 0), 2), at(2026, 3, 9, 12, 0)); // noon stays noon across the change
  assert.deepEqual(parts(utc(2026, 11, 1, 5, 30)), { year: 2026, month: 11, day: 1, hour: 1, minute: 30, weekday: 0 });
  assert.equal(dayStart(utc(2026, 11, 1, 12, 0)), utc(2026, 11, 1, 4, 0)); // that Sunday starts in summer time and is 25 hours long
  setZone('Not/AZone'); // an unknown name is ignored
  assert.equal(zone(), 'America/New_York');
  setZone('Asia/Kolkata');
  assert.equal(at(2026, 12, 29, 9, 0), utc(2026, 12, 29, 3, 30));
});
