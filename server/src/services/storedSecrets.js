import fs from 'fs';
import path from 'path';
import { prisma } from '../config/database.js';
import { logger } from '../utils/logger.js';
import { reposDirectory } from './scanFolder.js';
import { hashToken, sealToken } from '../utils/secrets.js';

const lstat = (file) => fs.lstatSync(file, { throwIfNoEntry: false });

/** A clone made with the token in its address keeps it in its config. Only the user part of the address is removed. */
function removeTokensFromClones() {
  const repos = reposDirectory();
  if (!fs.existsSync(repos)) return;
  for (const name of fs.readdirSync(repos)) {
    // Neither the folder nor what leads to the file may be a link.
    const git = path.join(repos, name, '.git');
    const config = path.join(git, 'config');
    try {
      if (!lstat(path.join(repos, name))?.isDirectory() || !lstat(git)?.isDirectory() || !lstat(config)?.isFile()) continue;
      const text = fs.readFileSync(config, 'utf8');
      const clean = text.replace(/(\bhttps?:\/\/)[^/\s"]*@/gi, '$1');
      if (clean !== text) fs.writeFileSync(config, clean, 'utf8');
    } catch (error) {
      logger.warn(`[StoredSecrets] The config of a clone could not be cleaned: ${error.code || error.name}`);
    }
  }
}

/**
 * Seals GitHub tokens and hashes refresh tokens that are stored as plain text. The old value is part of each update,
 * so a sign-in or a second server doing the same at this moment is not overwritten.
 */
export async function protectStoredSecrets() {
  removeTokensFromClones();
  const users = await prisma.user.findMany({
    where: { githubToken: { not: null }, NOT: { githubToken: { startsWith: 'enc:v1:' } } },
    select: { id: true, githubToken: true },
  });
  for (const { id, githubToken } of users) {
    if (githubToken) await prisma.user.updateMany({ where: { id, githubToken }, data: { githubToken: sealToken(githubToken) } });
  }
  // A token has dots, a hash has none.
  const sessions = await prisma.session.findMany({ where: { refreshToken: { contains: '.' } }, select: { id: true, refreshToken: true } });
  for (const { id, refreshToken } of sessions) {
    await prisma.session.updateMany({ where: { id, refreshToken }, data: { refreshToken: hashToken(refreshToken) } });
  }
}
