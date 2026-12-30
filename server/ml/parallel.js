import os from 'os';
import { Worker } from 'worker_threads';

const WORKERS = Math.max(1, Math.min(8, os.availableParallelism() - 3));

/** Runs `job` from worker.js for every input, on several threads, and returns the answers in the same order. */
export async function inParallel(job, inputs, shared) {
  const results = new Array(inputs.length);
  let next = 0;
  const run = () =>
    new Promise((resolve, reject) => {
      const worker = new Worker(new URL('./worker.js', import.meta.url), { workerData: { job, shared } });
      const give = () => {
        if (next >= inputs.length) return worker.terminate().then(resolve);
        const index = next++;
        worker.postMessage({ index, input: inputs[index] });
      };
      worker.on('message', ({ index, result }) => {
        results[index] = result;
        give();
      });
      worker.on('error', reject);
      give();
    });
  await Promise.all(Array.from({ length: Math.min(WORKERS, inputs.length) }, run));
  return results;
}
