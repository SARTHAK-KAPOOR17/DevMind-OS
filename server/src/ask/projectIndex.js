import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { listProjectFiles } from '../twin/impact/sourceFiles.js';
import { chunkProject } from './chunker.js';

const MAX_CACHED = 5;
const cache = new Map();

function fingerprint(root) {
  const hash = createHash('sha1');
  for (const file of listProjectFiles(root)) {
    const { size, mtimeMs } = fs.statSync(path.join(root, file));
    hash.update(`${file}\0${size}\0${mtimeMs}\n`);
  }
  return hash.digest('hex');
}

/** The passages of a project, cut again only after its files changed. */
export function passagesOf(root) {
  const key = path.resolve(root);
  const version = fingerprint(key);
  const cached = cache.get(key);
  const entry = cached?.version === version ? cached : { version, chunks: chunkProject(key) };
  cache.delete(key);
  cache.set(key, entry);
  if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value);
  return entry.chunks;
}
