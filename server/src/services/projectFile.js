import fs from 'fs';
import { ApiError } from '../middleware/error.middleware.js';
import { isSecretPath, resolveInside } from '../twin/impact/sourceFiles.js';
import { activeProjectDirectory } from './activeProject.js';

/** A file of the open project that may be shown. Everything else is "not found", whether it exists or not. */
export function openProjectFile(requested) {
  const root = activeProjectDirectory();
  const file = resolveInside(root, requested);
  if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile() || isSecretPath(file)) {
    throw new ApiError(404, 'File not found in this project');
  }
  return { root, file };
}
