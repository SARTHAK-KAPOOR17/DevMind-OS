import { Worker } from 'worker_threads';
import { takingItsTurn } from '../bugRisk/assess.js';
import { limiter } from '../bugRisk/limiter.js';
import { env } from '../config/env.js';

const PREPARE = new URL('./prepareWorker.js', import.meta.url);
const PLACES = new URL('./placesWorker.js', import.meta.url);
const TIME_LIMIT = 3 * 60 * 1000;
const MEMORY_LIMIT_MB = Math.min(2048, env.SCAN_MEMORY_MB);

const inPlace = limiter(2);

/** Reading a large project takes seconds, so it happens in a thread of its own. */
function inWorker(file, input) {
  const run = () =>
    new Promise((resolve, reject) => {
      const worker = new Worker(file, { workerData: input, resourceLimits: { maxOldGenerationSizeMb: MEMORY_LIMIT_MB } });
      let result;
      let failure;
      const timer = setTimeout(() => {
        failure = new Error(`Reading the project took longer than ${TIME_LIMIT / 1000} seconds`);
        worker.terminate();
      }, TIME_LIMIT);
      worker.on('message', (message) => (result = message));
      worker.on('error', (error) => (failure ??= error));
      worker.on('exit', (code) => {
        clearTimeout(timer);
        if (result !== undefined) resolve(result);
        else reject(failure ?? new Error(`Reading the project ended without a result (code ${code})`));
      });
    });
  return inPlace(() => takingItsTurn(run));
}

/** Cuts the files to check into parts, with context and impact. */
export const prepareInWorker = (input) => inWorker(PREPARE, input);

/** Where the names of some reports come up in the project, for each item. */
export const placesInWorker = (root, items) => inWorker(PLACES, { root, items: items.map(({ part: { file, start, end }, lines, bugs }) => ({ part: { file, start, end }, lines, bugs })) });
