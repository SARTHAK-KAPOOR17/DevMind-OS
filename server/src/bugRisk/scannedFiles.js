import fs from 'fs';
import path from 'path';
import { isSecretFile, listProjectFiles, readText } from '../twin/impact/sourceFiles.js';
import { isSourcePath } from './features.js';

/**
 * The files as the project was last scanned. A link in a repository must not lead the reading somewhere else on this
 * server, so neither a file nor any folder above it may be one. Each folder is looked at once.
 */
export function scannedFiles(root) {
  const real = fs.realpathSync(root);
  const folders = new Map([['.', true]]);
  const isLink = (relative) => fs.lstatSync(path.join(real, relative)).isSymbolicLink();
  const isPlain = (folder) => {
    if (!folders.has(folder)) folders.set(folder, isPlain(path.posix.dirname(folder)) && !isLink(folder));
    return folders.get(folder);
  };
  return listProjectFiles(real)
    .filter((file) => isSourcePath(file) && !isSecretFile(file) && isPlain(path.posix.dirname(file)) && !isLink(file))
    .map((file) => ({ path: file, text: readText(path.join(real, file)) }));
}
