'use strict';

const assert = require('node:assert/strict');
const { beforeEach, afterEach, test } = require('node:test');
const chromium = require('@sparticuz/chromium-min');
const { S3Client, GetObjectCommand, PutObjectCommand } = require('@aws-sdk/client-s3');
const { SecretsManagerClient, GetSecretValueCommand } = require('@aws-sdk/client-secrets-manager');
const { AirbnbPlatform } = require('./platforms/airbnb');
const { handler } = require('./index');

const GLOBAL_KEY = 'message-responder/state.json';
const threadKey = (id) => `message-responder/threads/airbnb/${id}.json`;
let objects;
let calls;
let credentials;
let originalEnv;

// Exercise the real handler, intent detector, and state manager. Only external
// AWS requests and browser operations are replaced; no guest messages are sent.
beforeEach((t) => {
  originalEnv = { ...process.env };
  process.env.AWS_REGION = 'us-east-1';
  process.env.BOOKING_STATE_BUCKET = 'test-bookings';
  process.env.AIRBNB_SECRET_NAME = 'test-airbnb';
  process.env.LOOKBACK_MINUTES = '25';
  objects = new Map();
  credentials = { username: 'host@example.com', password: 'test-password' };
  calls = {};

  calls.s3 = t.mock.method(S3Client.prototype, 'send', async (command) => {
    assert.equal(command.input.Bucket, 'test-bookings');
    if (command instanceof GetObjectCommand) {
      if (!objects.has(command.input.Key)) {
        throw Object.assign(new Error('Missing object'), { name: 'NoSuchKey' });
      }
      return { Body: { transformToString: async () => JSON.stringify(objects.get(command.input.Key)) } };
    }
    assert.ok(command instanceof PutObjectCommand);
    assert.equal(command.input.ContentType, 'application/json');
    objects.set(command.input.Key, JSON.parse(command.input.Body));
    return {};
  });
  calls.secrets = t.mock.method(SecretsManagerClient.prototype, 'send', async (command) => {
    assert.ok(command instanceof GetSecretValueCommand);
    assert.equal(command.input.SecretId, 'test-airbnb');
    return { SecretString: JSON.stringify(credentials) };
  });
  calls.chromium = t.mock.method(chromium, 'executablePath', async () => '/tmp/test-chromium');
  calls.launch = t.mock.method(AirbnbPlatform.prototype, 'launch', async () => {});
  calls.login = t.mock.method(AirbnbPlatform.prototype, 'login', async () => {});
  calls.threads = t.mock.method(AirbnbPlatform.prototype, 'getInboxThreads', async () => [{ id: 'thread-1' }]);
  calls.messages = t.mock.method(AirbnbPlatform.prototype, 'getThreadMessages', async () => [
    { id: 'message-1', text: 'Alice Smith has checked in.', timestamp: new Date() },
  ]);
  calls.send = t.mock.method(AirbnbPlatform.prototype, 'sendMessage', async () => {});
  calls.close = t.mock.method(AirbnbPlatform.prototype, 'close', async () => {});
});

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
});

test('cold invocation sends a check-in reply and persists state; warm invocation avoids duplicates', async () => {
  const started = Date.now();
  const result = await handler({}, {});

  assert.equal(result.success, true);
  assert.ok(Number.isFinite(Date.parse(result.processedAt)));
  assert.deepEqual(calls.launch.mock.calls[0].arguments, [{
    executablePath: '/tmp/test-chromium', args: chromium.args, headless: true,
  }]);
  assert.deepEqual(calls.login.mock.calls[0].arguments, [credentials]);
  const since = calls.messages.mock.calls[0].arguments[1];
  assert.ok(since.getTime() >= started - 25 * 60 * 1000);
  assert.ok(since.getTime() <= Date.now() - 25 * 60 * 1000);
  assert.deepEqual(calls.send.mock.calls[0].arguments, [
    'thread-1', "Hi Alice, please enjoy your stay, and don't hesitate to reach out if you need anything. Thanks!",
  ]);
  const state = objects.get(threadKey('thread-1'));
  assert.equal(state.replies[0].guestFirstName, 'Alice');
  assert.equal(state.replies[0].intent, 'check-in');
  assert.ok(state.firstSeenAt);
  assert.ok(state.lastCheckedAt);
  assert.ok(state.lastMessageProcessedAt);
  assert.ok(objects.get(GLOBAL_KEY).lastRunAt);

  assert.equal((await handler({}, {})).success, true);
  assert.equal(calls.send.mock.callCount(), 1);
  assert.equal(calls.close.mock.callCount(), 2);
  assert.equal(objects.get(threadKey('thread-1')).replies.length, 1);
  assert.equal(calls.messages.mock.calls[1].arguments[1].toISOString(), state.lastMessageProcessedAt);
});

test('existing global state supplies the cursor for a newly discovered thread', async () => {
  objects.set(GLOBAL_KEY, { lastRunAt: '2026-01-01T12:00:00.000Z' });
  await handler({}, {});
  assert.equal(calls.messages.mock.calls[0].arguments[1].toISOString(), '2026-01-01T12:00:00.000Z');
});

test('an empty scan preserves the thread cursor', async () => {
  const cursor = '2026-01-01T12:00:00.000Z';
  objects.set(threadKey('thread-1'), {
    id: 'thread-1', platform: 'airbnb', firstSeenAt: cursor,
    lastMessageProcessedAt: cursor, replies: [],
  });
  calls.messages.mock.mockImplementation(async () => []);
  assert.equal((await handler({}, {})).success, true);
  assert.equal(objects.get(threadKey('thread-1')).lastMessageProcessedAt, cursor);
  assert.ok(objects.get(threadKey('thread-1')).lastCheckedAt);
  assert.equal(calls.send.mock.callCount(), 0);
});

test('unrelated guest messages do not trigger a reply', async () => {
  calls.messages.mock.mockImplementation(async () => [{ text: 'What is the Wi-Fi password?' }]);
  assert.equal((await handler({}, {})).success, true);
  assert.equal(calls.send.mock.callCount(), 0);
  assert.deepEqual(objects.get(threadKey('thread-1')).replies, []);
});

test('missing secret configuration skips login and still records the run', async () => {
  delete process.env.AIRBNB_SECRET_NAME;
  assert.equal((await handler({}, {})).success, true);
  assert.equal(calls.secrets.mock.callCount(), 0);
  assert.equal(calls.launch.mock.callCount(), 0);
  assert.ok(objects.get(GLOBAL_KEY).lastRunAt);
});

test('empty credentials skip browser launch', async () => {
  credentials = { username: '', password: '' };
  assert.equal((await handler({}, {})).success, true);
  assert.equal(calls.launch.mock.callCount(), 0);
  assert.equal(calls.close.mock.callCount(), 0);
});

test('login failure reports failure and closes the browser', async () => {
  calls.login.mock.mockImplementation(async () => { throw new Error('Login failed'); });
  assert.equal((await handler({}, {})).success, false);
  assert.equal(calls.close.mock.callCount(), 1);
  assert.equal(calls.send.mock.callCount(), 0);
  assert.ok(objects.get(GLOBAL_KEY).lastRunAt);
});

test('a failed reply is not persisted as successful and processing continues for other threads', async () => {
  calls.threads.mock.mockImplementation(async () => [{ id: 'thread-1' }, { id: 'thread-2' }]);
  calls.send.mock.mockImplementation(async (id) => {
    if (id === 'thread-1') throw new Error('Send failed');
  });
  assert.equal((await handler({}, {})).success, false);
  assert.equal(objects.has(threadKey('thread-1')), false);
  assert.equal(objects.get(threadKey('thread-2')).replies.length, 1);
  assert.equal(calls.close.mock.callCount(), 1);
});

test('Secrets Manager failure reports failure without launching a browser', async () => {
  calls.secrets.mock.mockImplementation(async () => { throw new Error('Access denied'); });
  assert.equal((await handler({}, {})).success, false);
  assert.equal(calls.launch.mock.callCount(), 0);
  assert.equal(calls.close.mock.callCount(), 0);
});

test('S3 failures propagate instead of silently discarding state', async () => {
  calls.s3.mock.mockImplementation(async () => { throw new Error('S3 unavailable'); });
  await assert.rejects(handler({}, {}), /S3 unavailable/);
  assert.equal(calls.launch.mock.callCount(), 0);
});

test('Chromium resolution failure rejects the invocation before sending messages', async () => {
  calls.chromium.mock.mockImplementation(async () => { throw new Error('Chromium unavailable'); });
  await assert.rejects(handler({}, {}), /Chromium unavailable/);
  assert.equal(calls.send.mock.callCount(), 0);
  assert.equal(objects.has(GLOBAL_KEY), false);
});
