import { setTimeout as sleep } from 'timers/promises';
import { GeminiError, generateJson } from '../ask/gemini.js';
import { logger } from '../utils/logger.js';
import { isReadable } from './findBugs.js';

const AT_ONCE = 6;
const PAUSES = [2000, 10_000];
const PER_MINUTE = 60_000;
const LONGEST_WAIT = 120_000;
const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;

export const realClock = { now: () => Date.now(), sleep: (ms, signal) => sleep(ms, undefined, { signal, ref: false }) };

/** Nothing can be sent until `until`: the day's limit of the model, or of the account. */
export class Paused extends Error {
  constructor(until, reason = 'model') {
    super('The daily limit is reached.');
    Object.assign(this, { until, reason });
  }
}

/** A key that is refused will be refused again. */
export const isRefusedKey = ({ status, message }) => status === 401 || status === 403 || (status === 400 && /api key/i.test(message));

const inLosAngeles = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit' });
const timeOfDay = (moment) => Object.fromEntries(inLosAngeles.formatToParts(moment).map(({ type, value }) => [type, Number(value)]));

const dayInLosAngeles = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' });
/** The day limits are counted in, such as 2026-03-02. */
export const dayOf = (moment) => dayInLosAngeles.format(moment);

/** Gemini's daily limits start again at midnight in Los Angeles. */
export function nextMidnight(now) {
  const { hour, minute, second } = timeOfDay(now);
  let midnight = now - (now % 1000) - ((hour * 60 + minute) * 60 + second) * 1000 + DAY;
  // The day the clocks change has 23 or 25 hours.
  const found = timeOfDay(midnight).hour;
  if (found === 23) midnight += HOUR;
  if (found === 1) midnight -= HOUR;
  return midnight;
}

/** A few places for requests. Whoever waits is served in turns by account, so a large one does not hold up the rest. */
function places(count) {
  const waiting = new Map();
  let free = count;
  const release = () => {
    const next = waiting.entries().next().value;
    if (!next) {
      free++;
      return;
    }
    const [key, queue] = next;
    waiting.delete(key);
    const resolve = queue.shift();
    if (queue.length) waiting.set(key, queue);
    resolve(release);
  };
  return (key) =>
    new Promise((resolve) => {
      if (free) {
        free--;
        resolve(release);
      } else if (waiting.has(key)) waiting.get(key).push(resolve);
      else waiting.set(key, [resolve]);
    });
}

/**
 * All requests to Gemini go through here: six at once, waiting out the limit per minute, stopping at the limit per
 * day, and three tries for anything unless the request names other `pauses` between them. Google counts both limits for each model, so a wait or a pause holds up the
 * requests to that model only, and a wait at most two minutes. `key` is the account: it takes turns with the others.
 * `mayGo` is asked right before each request and throws to stop it; `count` is called for each one that is about to be
 * sent.
 */
export function createPacer({ generate = generateJson, clock = realClock } = {}) {
  const acquire = places(AT_ONCE);
  const notBefore = new Map();
  const pausedUntil = new Map();

  return async function send(key, request, mayGo, count = async () => {}) {
    const model = request.models?.join() ?? '';
    const pauses = request.pauses ?? PAUSES;
    const wait = () => (notBefore.get(model) ?? 0) - clock.now();
    const paused = () => pausedUntil.get(model) ?? 0;
    for (let tries = 0; ; ) {
      if (wait() > 0) await clock.sleep(wait());
      let pause = 0;
      const release = await acquire(key);
      try {
        await mayGo();
        if (paused() > clock.now()) throw new Paused(paused());
        if (wait() > 0) continue;
        await count();
        const answer = await generate(request);
        if (!isReadable(answer.value, request.schema)) throw new GeminiError(502, 'Gemini sent an answer that could not be read.');
        return answer;
      } catch (error) {
        if (!(error instanceof GeminiError)) throw error;
        if (error.isDailyLimit) {
          pausedUntil.set(model, nextMidnight(clock.now()));
          throw new Paused(paused());
        }
        if (isRefusedKey(error)) throw error;
        if (error.status === 429) notBefore.set(model, clock.now() + Math.min(error.retryAfter * 1000 || PER_MINUTE, LONGEST_WAIT));
        if (tries === pauses.length) throw error;
        if (error.status !== 429) pause = pauses[tries];
        tries++;
        logger.warn(`[BugFinder] Trying again after ${error.status}`);
      } finally {
        release();
      }
      if (pause) await clock.sleep(pause);
    }
  };
}
