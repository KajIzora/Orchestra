'use strict';

/*
 * Thread pool refresh (Megalist O45, the cause behind lib/file_access_watchdog.js).
 *
 * Node runs every asynchronous file call (and DNS lookups, async crypto and zlib) on a small pool of
 * worker threads (libuv's thread pool, 4 by default). An idle worker sleeps on one shared condition
 * variable until work is queued. On macOS (seen on 26.3 to 27.0) that sleep has a kernel bug: a wake-up
 * meant for the longest sleeper goes to the first sleeper the kernel holds from that place in line on,
 * so when a busy CPU lets a newer sleeper reach the kernel first, the older one is passed over and stays
 * asleep until a wake-up finds no other sleeper to take it (every other worker busy, say). The condition
 * variable counts sleeps and wake-ups with 32-bit numbers, and when a passed-over worker stays asleep
 * while the others sleep and wake about 8.4 million times (2^23), its number ends up half the counter's
 * range behind. From then on the kernel wakes nobody
 * when work is queued: every worker sleeps, the queue keeps its work, and every asynchronous file call
 * waits forever, while HTTP served from memory, synchronous file calls and child processes keep working.
 * A busy board gets there in hours.
 * Reported upstream as libuv issue 5280 (fix proposed in libuv pull request 5351, a bounded sleep) and to
 * Apple as FB25289447; no Node or Electron release carries a fix.
 *
 * The aim is the same as the libuv fix's, by a different route: never let a worker stay asleep that long. Every 30 s this
 * queues twice as many short hashing jobs as the pool has workers. Each job keeps its worker busy for
 * a millisecond or more, far longer than queueing them all takes. The kernel gives the first wake-ups to
 * the workers it has not passed over; once those are all busy, the next wake-up can only reach a
 * passed-over worker (the kernel then wakes every sleeper), so every worker wakes, takes a job and goes
 * back to sleep with a fresh count. In practice a passed-over worker is almost always woken at the next
 * round (a round is retried 30 s later if the queueing thread was held up mid-burst), so it never gets near
 * 8.4 million sleeps behind. This is a very reliable safeguard, not a strict guarantee. The cost is about 12 ms of hashing every 30 s on an M4 Max.
 *
 * lib/file_access_watchdog.js stays as the safety net: it notices a stall from any cause and restarts.
 */

const crypto = require('node:crypto');

const REFRESH_EVERY_MS = 30_000;
const DEFAULT_POOL_SIZE = 4; // libuv's default
const MAX_POOL_SIZE = 1024; // libuv's MAX_THREADPOOL_SIZE
// One job's hashing: about 1.5 ms on an M4 Max (measured on the desktop app's Node 22), longer on older Macs.
const JOB_ITERATIONS = 25_000;
const JOB_SALT = Buffer.alloc(16);

/**
 * The pool size libuv chose, from UV_THREADPOOL_SIZE the way libuv reads it (atoi into an unsigned
 * int): unset is 4; 0 or no leading number is 1; a negative number wraps around and so, like anything
 * above 1024, is 1024.
 */
function threadPoolSize(value = process.env.UV_THREADPOOL_SIZE) {
  if (value === undefined) return DEFAULT_POOL_SIZE;
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isFinite(parsed) || parsed === 0) return 1;
  if (parsed < 0 || parsed > MAX_POOL_SIZE) return MAX_POOL_SIZE;
  return parsed;
}

/** One pool job that keeps its worker busy for a few milliseconds; calls done once, either way. */
function hashingJob(done) {
  crypto.pbkdf2(JOB_SALT, JOB_SALT, JOB_ITERATIONS, 1, 'sha256', () => done());
}

/**
 * Wake every pool worker now and then (macOS only; elsewhere this does nothing).
 *   job(done)      queues one pool job that keeps a worker busy for a while (default: hashingJob).
 *   poolSize       how many workers the pool has (default: threadPoolSize()).
 * A round starts only when the previous round's jobs have all finished: a pool still busy with them is
 * either awake already or stopped for another reason, and more jobs would only pile up.
 * Returns { refresh, stop, stats }: refresh() runs one round now (false when one is still running).
 */
function startThreadPoolRefresh({ platform = process.platform, everyMs = REFRESH_EVERY_MS, poolSize = threadPoolSize(),
  job = hashingJob, setInterval: every = setInterval, clearInterval: cancel = clearInterval } = {}) {
  const jobsPerRound = 2 * poolSize;
  let running = 0;
  let rounds = 0;
  let skipped = 0;
  let timer = null;
  const refresh = () => {
    if (running > 0) {
      skipped += 1;
      return false;
    }
    rounds += 1;
    running = jobsPerRound;
    for (let i = 0; i < jobsPerRound; i += 1) {
      let finished = false;
      job(() => {
        if (finished) return;
        finished = true;
        running -= 1;
      });
    }
    return true;
  };
  if (platform === 'darwin') {
    timer = every(refresh, everyMs);
    timer?.unref?.();
  }
  return {
    refresh,
    stop() {
      if (timer !== null) cancel(timer);
      timer = null;
    },
    stats: () => ({ active: timer !== null, pool_size: poolSize, jobs_per_round: jobsPerRound, rounds, skipped, running }),
  };
}

module.exports = { REFRESH_EVERY_MS, JOB_ITERATIONS, threadPoolSize, hashingJob, startThreadPoolRefresh };
