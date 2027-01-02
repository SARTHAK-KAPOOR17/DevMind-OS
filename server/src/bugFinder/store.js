import { prisma } from '../config/database.js';

/** What is kept about the bug finder. Everything belongs to one account and one of its projects. */
export const consentOf = async (userId, projectId) => (await prisma.bugFinderConsent.findUnique({ where: { userId_projectId: { userId, projectId } } }))?.enabled ?? null;

export const saveConsent = (userId, projectId, enabled) =>
  prisma.bugFinderConsent.upsert({
    where: { userId_projectId: { userId, projectId } },
    update: { enabled, changedAt: new Date() },
    create: { userId, projectId, enabled },
  });

export const ownsProject = async (userId, id) => Boolean(await prisma.repositoryHistory.findFirst({ where: { id, userId }, select: { id: true } }));

/** Counts one request of an account on a day, unless the day's are used up. One statement, so none slips past. */
export async function takeRequest(userId, day, limit) {
  const add = async () => (await prisma.bugDayCount.updateMany({ where: { userId, day, requests: { lt: limit } }, data: { requests: { increment: 1 } } })).count === 1;
  if (await add()) return true;
  // The first request of the day has no row yet.
  await prisma.bugDayCount.createMany({ data: [{ userId, day }], skipDuplicates: true });
  return add();
}

/** Runs that wait for a day's limit, so that they go on after a restart. */
export const savePause = (userId, projectId, until, reason) =>
  prisma.bugPause.upsert({
    where: { userId_projectId: { userId, projectId } },
    update: { until: new Date(until), reason },
    create: { userId, projectId, until: new Date(until), reason },
  });

export const clearPause = (userId, projectId) => prisma.bugPause.deleteMany({ where: { userId, projectId } });

export const pauses = () => prisma.bugPause.findMany({ include: { project: { select: { analysisData: true } }, user: { select: { githubToken: true } } } });

export const checksOf = (userId, projectId) => prisma.bugPartCheck.findMany({ where: { userId, projectId } });

export const saveCheck = (userId, projectId, { file, name, hash }, findings) =>
  prisma.bugPartCheck.upsert({
    where: { userId_projectId_file_hash: { userId, projectId, file, hash } },
    update: { part: name, findings, checkedAt: new Date() },
    create: { userId, projectId, file, hash, part: name, findings },
  });

export const dropChecks = (userId, projectId, rows) =>
  rows.length && prisma.bugPartCheck.deleteMany({ where: { userId, projectId, OR: rows.map(({ file, hash }) => ({ file, hash })) } });

export const hiddenOf = async (userId, projectId) => new Set((await prisma.hiddenBug.findMany({ where: { userId, projectId } })).map((row) => row.fingerprint));

export const setHidden = (userId, projectId, fingerprint, hidden) =>
  hidden
    ? prisma.hiddenBug.upsert({ where: { userId_projectId_fingerprint: { userId, projectId, fingerprint } }, update: {}, create: { userId, projectId, fingerprint } })
    : prisma.hiddenBug.deleteMany({ where: { userId, projectId, fingerprint } });
