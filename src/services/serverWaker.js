/**
 * A free server sleeps when nobody visits. Until it is awake, the host in front of it answers every
 * request with an error page. This waits for the server and then sends the request.
 */

const TIMES = {
  /** After this long without an answer the server may be asleep. */
  idle: 10 * 60_000,
  /** People are only told when it takes longer than this. */
  quiet: 1500,
  /** Between two questions whether it is awake. */
  pause: 2000,
  /** One question may hang while the server starts. */
  question: 60_000,
  limit: 3 * 60_000,
};
const REPEATS = 3;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The server's own errors are JSON, so this one comes from the host in front of it. */
const isFromHost = (response) => [502, 503].includes(response.status) && !response.headers.get('content-type')?.includes('json');

export function createWaker(healthUrl, times = {}) {
  const { idle, quiet, pause, question, limit } = { ...TIMES, ...times };
  const listeners = new Set();
  let lastAnswer = -Infinity;
  let isStarting = false;
  let waking = null;
  let waiting = 0;

  const setStarting = (value) => {
    if (value === isStarting) return;
    isStarting = value;
    listeners.forEach((listener) => listener());
  };

  /** The message stays until nobody waits any more: the server being awake is not yet a page with data. */
  const wait = () => {
    waiting++;
    return () => {
      waiting--;
      if (waiting === 0) setStarting(false);
    };
  };

  const untilAwake = async () => {
    const stopWaiting = wait();
    const message = setTimeout(setStarting, quiet, true);
    const end = Date.now() + limit;
    try {
      while (Date.now() < end) {
        try {
          const response = await fetch(healthUrl, { cache: 'no-store', signal: AbortSignal.timeout(question) });
          if (!isFromHost(response)) {
            lastAnswer = Date.now();
            return true;
          }
        } catch (error) {
          // Without a connection nothing starts. The request itself then says what is wrong.
          if (error.name !== 'TimeoutError') return false;
        }
        await sleep(pause);
      }
      return false;
    } finally {
      clearTimeout(message);
      stopWaiting();
    }
  };

  /** Everybody who waits at the same time waits for the same answer. */
  const wake = () => {
    waking ??= untilAwake().finally(() => {
      waking = null;
    });
    return waking;
  };

  const answered = (response) => {
    if (!isFromHost(response)) lastAnswer = Date.now();
    return response;
  };

  /** Returns at once when the server answered lately. */
  const ready = async () => {
    if (waking || Date.now() - lastAnswer > idle) await wake();
  };

  /**
   * fetch() that waits for a sleeping server. Only requests that read are sent again: a change could
   * have arrived the first time. For a change, the server is woken before it is sent.
   */
  const serverFetch = async (url, options = {}) => {
    if (options.method && options.method !== 'GET') {
      await ready();
      return answered(await fetch(url, options));
    }
    const stopWaiting = wait();
    try {
      ready();
      let response = await fetch(url, options);
      for (let repeat = 0; repeat < REPEATS && isFromHost(response); repeat++) {
        if (repeat > 0) await sleep(pause);
        if (!(await wake())) break;
        response = await fetch(url, options);
      }
      return answered(response);
    } finally {
      stopWaiting();
    }
  };

  return {
    serverFetch,
    ready,
    isStarting: () => isStarting,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
