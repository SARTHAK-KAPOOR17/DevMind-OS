/** Returns a function that runs jobs, at most `places` at a time and in the order they were asked for. */
export function limiter(places) {
  let running = 0;
  const waiting = [];
  return async (job) => {
    if (running >= places) await new Promise((resolve) => waiting.push(resolve));
    else running++;
    try {
      return await job();
    } finally {
      // The place goes straight to whoever waited longest.
      if (waiting.length) waiting.shift()();
      else running--;
    }
  };
}
