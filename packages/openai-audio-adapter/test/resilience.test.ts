import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AudioAdapterError,
  AudioRateLimiter,
  parseRetryAfterMs,
  sanitizeSecretText,
  withRetry,
} from '../src/index.ts';

test('withRetry retries retryable errors with Retry-After and stops immediately on 400', async () => {
  const sleeps: number[] = [];
  let calls = 0;

  const result = await withRetry(
    async () => {
      calls++;
      if (calls === 1) {
        throw new AudioAdapterError('rate limited', {
          code: 'http_429',
          provider: 'test',
          status: 429,
          retryable: true,
          retryAfterMs: 120,
        });
      }
      return 'ok';
    },
    {
      maxRetries: 2,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      provider: 'test',
    },
  );
  assert.equal(result, 'ok');
  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [120]);

  let nonRetryCalls = 0;
  await assert.rejects(
    () =>
      withRetry(
        async () => {
          nonRetryCalls++;
          throw new AudioAdapterError('bad request', {
            code: 'http_400',
            provider: 'test',
            status: 400,
            retryable: false,
          });
        },
        { maxRetries: 3, sleep: async () => {} },
      ),
    AudioAdapterError,
  );
  assert.equal(nonRetryCalls, 1);
});

test('AudioRateLimiter enforces both RPM window and maxConcurrent limit', async () => {
  let fakeNow = 100_000;
  const sleeps: number[] = [];
  const limiter = new AudioRateLimiter({
    requestsPerMinute: 2,
    maxConcurrent: 1,
    now: () => fakeNow,
    sleep: async (ms) => {
      sleeps.push(ms);
      fakeNow += ms;
    },
  });

  let concurrent = 0;
  let maxConcurrentSeen = 0;
  const work = (id: number) =>
    limiter.run(async () => {
      concurrent++;
      maxConcurrentSeen = Math.max(maxConcurrentSeen, concurrent);
      await new Promise((r) => setTimeout(r, 10));
      concurrent--;
      return id;
    });

  const out = await Promise.all([work(1), work(2), work(3)]);
  assert.deepEqual(out, [1, 2, 3]);
  assert.equal(maxConcurrentSeen, 1);
  assert.equal(sleeps.length, 1);
  assert.equal(sleeps[0], 60_000);
});

test('parseRetryAfterMs and sanitizeSecretText handle edge cases safely', () => {
  assert.equal(parseRetryAfterMs('3', 0), 3000);
  assert.equal(parseRetryAfterMs('999', 0), 60_000);
  assert.equal(
    sanitizeSecretText('Invalid key sk-1234567890abcdefghij and my_secret_token', ['my_secret_token']),
    'Invalid key [redacted-key] and [redacted]',
  );
});
