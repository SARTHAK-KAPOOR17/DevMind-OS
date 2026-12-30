import { prisma } from '../config/database.js';
import { inCodeProcess } from '../codeProcess/client.js';
import { OVERVIEW_VERSION } from '../overview/types.js';
import { logger } from '../utils/logger.js';
import { projectDirectory } from './activeProject.js';

/** Builds that are under way, so that several requests for one project ask for one. */
const building = new WeakMap();

/** The stored report. Projects scanned before it existed, or before it last changed, get it built from their files. */
export async function overviewOf(project) {
  const { analysis } = project;
  if (analysis.overview?.version === OVERVIEW_VERSION) return analysis.overview;

  if (!building.has(analysis)) building.set(analysis, rebuild(project).finally(() => building.delete(analysis)));
  return building.get(analysis);
}

async function rebuild(project) {
  const { analysis, historyId } = project;
  const overview = await inCodeProcess('overview', [projectDirectory(project), {
    name: analysis.name,
    fullName: analysis.fullName,
    url: analysis.cloneUrl.replace(/\.git$/, ''),
    branch: analysis.defaultBranch,
    scannedAt: analysis.scannedAt,
    isSample: false,
  }]);
  Object.assign(analysis, { overview, maintainabilityScore: overview.health.score ?? 0, healthGrade: overview.health.grade ?? '–' });
  if (historyId) {
    try {
      await prisma.repositoryHistory.update({
        where: { id: historyId },
        data: { analysisData: analysis, maintainabilityScore: analysis.maintainabilityScore, healthGrade: analysis.healthGrade },
      });
    } catch (err) {
      logger.warn(`[Overview] The overview of ${analysis.fullName} could not be saved and will be built again next time: ${err.message}`);
    }
  }
  return overview;
}
