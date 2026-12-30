import { AsyncLocalStorage } from 'async_hooks';
import fs from 'fs';
import path from 'path';
import { prisma } from '../config/database.js';
import { ApiError } from '../middleware/error.middleware.js';
import { inCodeProcess } from '../codeProcess/client.js';
import { logger } from '../utils/logger.js';
import { SAMPLE_DIRECTORY, buildSample, savedSample } from './sampleAnalysis.js';
import { scanFolder } from './scanFolder.js';

/**
 * Which project a request is about. Every account has its own open project; people without a project, and people who
 * are not signed in, get the sample.
 */

const SELECTION_FILE = path.resolve(process.cwd(), 'scratch', 'open_projects.json');
/** An analysis can be several MB, so only the most recently used ones stay in memory. */
const MAX_CACHED = 20;

const currentRequest = new AsyncLocalStorage();
const openProjects = new Map();
let sample;

/** Set, and its files still there. */
const readySample = () => (sample && fs.existsSync(SAMPLE_DIRECTORY) ? sample : null);
const keepSample = (analysis) => (sample = { historyId: null, analysis });
let preparing;

/** Builds the sample here when it is not ready yet. Requests prepare it in the code process instead. */
export const getSampleProject = () => readySample() ?? keepSample(buildSample(SAMPLE_DIRECTORY));

/** The sample, built once however many ask for it at the same time. */
async function preparedSample() {
  if (readySample()) return sample;
  const saved = preparing ? null : savedSample(SAMPLE_DIRECTORY);
  if (saved) return keepSample(saved);
  preparing ??= inCodeProcess('sample', [SAMPLE_DIRECTORY])
    .then(keepSample)
    .finally(() => (preparing = undefined));
  return preparing;
}

/** userId -> id of the project opened last. Without it, the project scanned last is opened. */
function readSelections() {
  try {
    return JSON.parse(fs.readFileSync(SELECTION_FILE, 'utf-8'));
  } catch {
    return {};
  }
}

function remember(userId, historyId) {
  try {
    fs.mkdirSync(path.dirname(SELECTION_FILE), { recursive: true });
    fs.writeFileSync(SELECTION_FILE, JSON.stringify({ ...readSelections(), [userId]: historyId }), 'utf-8');
  } catch (err) {
    logger.warn(`[ActiveProject] Could not remember the open project: ${err.message}`);
  }
}

function cache(userId, project) {
  openProjects.delete(userId);
  openProjects.set(userId, project);
  if (openProjects.size > MAX_CACHED) openProjects.delete(openProjects.keys().next().value);
}

export function setOpenProject(userId, historyId, analysis) {
  cache(userId, { historyId, userId, analysis });
  if (historyId) remember(userId, historyId);
}

/** Call after a project is deleted: the account falls back to its next project, or to the sample. */
export function forgetOpenProject(userId, historyId) {
  if (openProjects.get(userId)?.historyId === historyId) openProjects.delete(userId);
}

export async function openProjectOf(userId) {
  if (!userId) return preparedSample();

  const cached = openProjects.get(userId);
  if (cached) {
    cache(userId, cached);
    return cached;
  }
  const selected = readSelections()[userId];
  const row =
    (selected && (await prisma.repositoryHistory.findFirst({ where: { id: selected, userId } }))) ||
    (await prisma.repositoryHistory.findFirst({ where: { userId }, orderBy: { scannedAt: 'desc' } }));
  if (!row) return preparedSample();

  const project = { historyId: row.id, userId, analysis: row.analysisData };
  cache(userId, project);
  return project;
}

/** Runs after the sign-in check. Everything the request does afterwards sees this account's project. */
export const withActiveProject = async (req, _res, next) => {
  try {
    currentRequest.run(await openProjectOf(req.user?.id), next);
  } catch (error) {
    next(error);
  }
};

export const activeProject = () => currentRequest.getStore() ?? getSampleProject();

/** A stored row may name anything, so only the account, owner and name decide. No account: only the sample. */
function folderOf({ analysis, userId }) {
  if (!userId) return analysis.scratchDir === SAMPLE_DIRECTORY ? SAMPLE_DIRECTORY : null;
  try {
    return scanFolder(userId, analysis.owner, analysis.name);
  } catch {
    return null;
  }
}

/** The files of a project. Hosts that clear their disk lose them, and then only a new scan brings them back. */
export function projectDirectory(project) {
  const folder = folderOf(project);
  if (!folder || !fs.existsSync(folder)) {
    throw new ApiError(409, `The files of ${project.analysis.fullName} are no longer on the server. Scan the project again to continue.`);
  }
  return folder;
}

export const activeProjectDirectory = () => projectDirectory(activeProject());
