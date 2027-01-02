import { parentPort, workerData } from 'worker_threads';
import { chunkFile } from '../ask/chunker.js';
import { getRepositoryGraph } from '../twin/impact/repositoryGraph.js';
import { listProjectFiles } from '../twin/impact/sourceFiles.js';
import { contextFor } from './context.js';
import { impactsIn } from './impact.js';
import { cutParts, maskedLines, readSources } from './parts.js';

/**
 * Reads the project, cuts the files to check into parts and collects what belongs to each. It only reads: nothing from
 * the folder is run.
 */
const FILES = 8;
const MAX_GRAPH_FILES = 1000;
const MAX_CHUNKS = 20_000;

/** Null when the project is too large for the graph, or the graph cannot be built. */
function graphOf(root) {
  if (listProjectFiles(root).length > MAX_GRAPH_FILES) return null;
  try {
    return getRepositoryGraph(root).graph.store;
  } catch {
    return null;
  }
}

async function prepare({ root, ranked, context }) {
  const sources = readSources(root);
  const bySource = new Map(sources.map((file) => [file.path, file]));
  let files = (ranked ?? []).filter((file) => bySource.has(file)).slice(0, FILES);
  const basis = files.length ? 'risk' : 'size';
  // Without a ranking the largest files are the ones with the most room for faults.
  if (!files.length) files = [...sources].sort((a, b) => b.lines - a.lines || a.path.localeCompare(b.path)).slice(0, FILES).map((file) => file.path);

  const chunks = [];
  for (const file of sources) {
    if (chunks.length >= MAX_CHUNKS) break;
    chunks.push(...chunkFile(file.path, file.text));
  }
  const store = graphOf(root);
  const parts = [];
  const texts = {};
  for (const file of files) {
    texts[file] = maskedLines(bySource.get(file).text);
    const cut = cutParts(file, bySource.get(file).text);
    const impacts = impactsIn(store, file);
    for (const [index, part] of cut.entries()) {
      // A part that is too long to be sent needs no context.
      const related = await contextFor(part, { root, chunks, enabled: context && !part.tooLong, graph: Boolean(store) });
      parts.push({ ...part, number: index + 1, of: cut.length, impacts, context: related });
    }
  }
  return { basis, files, parts, texts, sources: [...bySource.keys()] };
}

parentPort.postMessage(await prepare(workerData));
