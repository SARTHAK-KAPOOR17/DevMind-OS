import path from 'path';
import { ApiError } from '../middleware/error.middleware.js';

/** Where the files of a scan are kept: every account has its own copy. */
const NAME = /^[\w.-]+$/;
const MAX_NAME = 100;
/** Names Windows gives to devices, with or without an ending. */
const DEVICE = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/;
export const NOT_A_REPOSITORY = 'That is not a GitHub repository. Use a link such as https://github.com/owner/name.';

const isName = (part) => typeof part === 'string' && part.length <= MAX_NAME && NAME.test(part) && !/^\.+$/.test(part);

/** Owner and name of a repository as clean texts, or null when they are not names on GitHub. */
export function repositoryName(owner, repo) {
  if (typeof owner !== 'string' || typeof repo !== 'string') return null;
  const names = { owner: owner.trim(), repo: repo.trim().replace(/\.git$/i, '') };
  return isName(names.owner) && isName(names.repo) ? names : null;
}

/**
 * GitHub does not tell upper from lower case, and neither does the Windows disk. Some valid names cannot be folder
 * names; they get a `~`, which no name on GitHub has, so that they stay different from every other one.
 */
function folderName(part) {
  if (!isName(part)) throw new ApiError(400, NOT_A_REPOSITORY);
  let name = part.toLowerCase();
  if (DEVICE.test(name) || name === '.git') name = `~${name}`;
  return name.endsWith('.') ? `${name}~` : name;
}

/** Below the folder the server runs in. */
export const reposDirectory = () => path.resolve(process.cwd(), 'scratch', 'repos');

export function scanFolder(userId, owner, name) {
  if (typeof userId !== 'string' || !/^[\w-]+$/.test(userId)) throw new Error('A scan belongs to an account.');
  const repos = reposDirectory();
  const folder = path.resolve(repos, userId, folderName(owner), folderName(name));
  if (path.relative(repos, folder).split(path.sep).length !== 3) throw new ApiError(400, NOT_A_REPOSITORY);
  return folder;
}
