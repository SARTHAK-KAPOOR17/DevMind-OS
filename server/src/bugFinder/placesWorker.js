import { parentPort, workerData } from 'worker_threads';
import { readSources } from './parts.js';
import { placesFor } from './places.js';

/** Looks up where the names of some reports come up in the project. It only reads. */
const sources = readSources(workerData.root);
parentPort.postMessage(workerData.items.map((item) => placesFor(sources, item)));
