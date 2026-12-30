import { Worker } from 'worker_threads';
import { limiter } from './limiter.js';

const WORKER = new URL('./assessWorker.js', import.meta.url);
const TIME_LIMIT = 2 * 60 * 1000;
const MEMORY_LIMIT_MB = 2048;

const inPlace = limiter(2);

/** Whether the project was too large to rank here. Reading the same history again would not help. */
export const isTooLarge = (error) => error.code === 'ERR_RANKING_TIMEOUT' || error.code === 'ERR_WORKER_OUT_OF_MEMORY';

/**
 * Runs the assessment in a worker thread, at most two at once. Whatever goes wrong in it is an ordinary failure here.
 * It answers only once the thread is gone, so the clone is not touched while something still reads it.
 */
export function assessInWorker(input, { worker: file = WORKER, assessLimit = TIME_LIMIT, memoryLimit = MEMORY_LIMIT_MB } = {}) {
  return inPlace(
    () =>
      new Promise((resolve, reject) => {
        const worker = new Worker(file, { workerData: input, resourceLimits: { maxOldGenerationSizeMb: memoryLimit } });
        let result;
        let failure;
        const timer = setTimeout(() => {
          failure = Object.assign(new Error(`Ranking took longer than ${assessLimit / 1000} seconds`), { code: 'ERR_RANKING_TIMEOUT' });
          worker.terminate();
        }, assessLimit);
        worker.on('message', (message) => (result = message));
        worker.on('error', (error) => (failure ??= error));
        worker.on('exit', (code) => {
          clearTimeout(timer);
          if (result !== undefined) resolve(result);
          else reject(failure ?? new Error(`The ranking ended without a result (code ${code})`));
        });
      })
  );
}
