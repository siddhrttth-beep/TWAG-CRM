// The once() helper: a repeated write with the same key is carried out a single time.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from '../server/once.ts';

test('the same key from the same person on the same route runs once and returns the first answer', () => {
  let made = 0;
  const make = () => ({ id: ++made });
  const first = once('u1', 'POST /pay', 'key-aaaa-1', make);
  const again = once('u1', 'POST /pay', 'key-aaaa-1', make);
  assert.equal(made, 1);
  assert.equal(again, first);
});

test('another person, another route or another key is a different write', () => {
  let made = 0;
  const make = () => ++made;
  once('u1', 'POST /a', 'key-bbbb-1', make);
  once('u2', 'POST /a', 'key-bbbb-1', make);
  once('u1', 'POST /b', 'key-bbbb-1', make);
  once('u1', 'POST /a', 'key-bbbb-2', make);
  assert.equal(made, 4);
});

test('without a usable key every call runs', () => {
  let made = 0;
  const make = () => ++made;
  for (const key of [undefined, null, '', 'short', 'x'.repeat(65), 12345678, { a: 1 }]) { once('u1', 'POST /c', key, make); once('u1', 'POST /c', key, make); }
  assert.equal(made, 14);
});

test('a write that throws is not remembered, so it can be tried again', () => {
  let made = 0;
  assert.throws(() => once('u1', 'POST /d', 'key-cccc-1', () => { made++; throw new Error('refused'); }));
  assert.equal(once('u1', 'POST /d', 'key-cccc-1', () => { made++; return 'saved'; }), 'saved');
  assert.equal(made, 2);
});

test('an asynchronous write is shared while it runs and forgotten if it fails', async () => {
  let made = 0;
  const slow = () => new Promise<number>((done) => setTimeout(() => done(++made), 20));
  const [a, b] = await Promise.all([once('u1', 'POST /e', 'key-dddd-1', slow), once('u1', 'POST /e', 'key-dddd-1', slow)]);
  assert.equal(made, 1);
  assert.equal(a, b);
  await assert.rejects(once('u1', 'POST /e', 'key-dddd-2', () => Promise.reject(new Error('refused'))));
  await new Promise((r) => setImmediate(r));
  assert.equal(await once('u1', 'POST /e', 'key-dddd-2', async () => 'saved'), 'saved');
});

test('the memory stays bounded when strangers send many keys', () => {
  let made = 0;
  for (let i = 0; i < 2_500; i++) once('flood', 'POST /f', `key-flood-${i}`, () => ++made);
  assert.equal(made, 2_500);
  // The newest keys are still remembered; the oldest were dropped to stay inside the bound.
  once('flood', 'POST /f', 'key-flood-2499', () => ++made);
  assert.equal(made, 2_500);
  once('flood', 'POST /f', 'key-flood-0', () => ++made);
  assert.equal(made, 2_501);
});
