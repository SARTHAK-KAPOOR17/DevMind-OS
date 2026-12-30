import { parentPort, workerData } from 'worker_threads';
import { scoreRow } from '../src/bugRisk/model.js';
import { buildProject } from './dataset.js';
import { fit } from './learn.js';
import { measureProject } from './metrics.js';

const { job, shared } = workerData;

const JOBS = {
  build: (project) => buildProject(shared.folder, project),
  /** Trains on every project but one and judges the model on that one. */
  holdOut: (held) => {
    const model = fit(shared.projects.filter((_, index) => index !== held));
    return measureProject(shared.projects[held], (file) => scoreRow(model, file.ranks));
  },
};

parentPort.on('message', async ({ index, input }) => {
  parentPort.postMessage({ index, result: await JOBS[job](input) });
});
