import fs from 'fs';
import { bugFinder } from '../bugFinder/runner.js';
import { inTurn } from '../bugRisk/liveHistory.js';
import { prisma } from '../config/database.js';
import { forgetOpenProject, setOpenProject } from '../services/activeProject.js';
import { overviewOf } from '../services/overviewService.js';
import { toPublicAnalysis } from '../services/repositoryAnalysis.js';
import { ApiError } from '../middleware/error.middleware.js';
import { scanFolder } from '../services/scanFolder.js';
import { logger } from '../utils/logger.js';

/** What a list needs. The analysis itself can be several MB. */
const LISTED = {
  id: true, repoName: true, owner: true, fullName: true, repoUrl: true, defaultBranch: true, provider: true, healthGrade: true,
  maintainabilityScore: true, totalFiles: true, totalLoc: true, primaryLanguage: true, framework: true, techStack: true, scannedAt: true,
};

/**
 * Removes the account's copy of a deleted project, in turn with scans into the same folder. It stays when the account
 * has a project that uses it, such as one scanned again meanwhile.
 */
async function removeFiles(userId, { owner, repoName }) {
  try {
    const folder = scanFolder(userId, owner, repoName);
    await inTurn(folder, async () => {
      const others = await prisma.repositoryHistory.findMany({ where: { userId }, select: { owner: true, repoName: true } });
      const isUsed = others.some((other) => `${other.owner}/${other.repoName}`.toLowerCase() === `${owner}/${repoName}`.toLowerCase());
      if (!isUsed) await fs.promises.rm(folder, { recursive: true, force: true, maxRetries: 3 });
    });
  } catch (error) {
    logger.warn(`[History] The files of ${owner}/${repoName} could not be removed: ${error.message}`);
  }
}

/** The database cannot hold this character, so no project has such an id. */
const isImpossibleId = (id) => id.includes('\0');

export class HistoryController {
  /** The signed-in person's own scans. Nobody signed in means there is no history to show. */
  static async getHistory(req, res) {
    try {
      if (!req.user) return res.json({ success: true, data: [] });

      const history = await prisma.repositoryHistory.findMany({
        where: { userId: req.user.id },
        orderBy: { scannedAt: 'desc' },
        select: LISTED,
      });
      return res.json({ success: true, data: history });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  static async selectHistoryItem(req, res) {
    try {
      if (isImpossibleId(req.params.id)) return res.status(404).json({ success: false, error: 'History record not found' });

      const historyItem = await prisma.repositoryHistory.findFirst({
        where: { id: req.params.id, userId: req.user.id },
      });

      if (!historyItem) {
        return res.status(404).json({ success: false, error: 'History record not found' });
      }

      const analysis = historyItem.analysisData;
      setOpenProject(req.user.id, historyItem.id, analysis);

      return res.json({ success: true, data: { ...toPublicAnalysis(analysis), historyId: historyItem.id } });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  static async deleteHistoryItem(req, res) {
    try {
      if (isImpossibleId(req.params.id)) return res.status(404).json({ success: false, error: 'History record not found' });

      const row = await prisma.repositoryHistory.findFirst({
        where: { id: req.params.id, userId: req.user.id },
        select: { owner: true, repoName: true },
      });
      const { count } = await prisma.repositoryHistory.deleteMany({
        where: { id: req.params.id, userId: req.user.id },
      });
      if (count === 0) {
        return res.status(404).json({ success: false, error: 'History record not found' });
      }
      forgetOpenProject(req.user.id, req.params.id);
      bugFinder.stop(req.user.id, req.params.id);
      if (row) await removeFiles(req.user.id, row);
      return res.json({ success: true, message: 'History record deleted' });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }

  static async compareRepositories(req, res) {
    try {
      const { repoIdA, repoIdB } = req.body;
      // Anything but a text would be read by the database as a condition.
      if (![repoIdA, repoIdB].every((id) => typeof id === 'string' && id)) return res.status(400).json({ success: false, error: 'Name the two projects to compare' });
      if ([repoIdA, repoIdB].some(isImpossibleId)) return res.status(404).json({ success: false, error: 'One or both repository history snapshots not found' });
      const historyA = await prisma.repositoryHistory.findFirst({ where: { id: repoIdA, userId: req.user.id } });
      const historyB = await prisma.repositoryHistory.findFirst({ where: { id: repoIdB, userId: req.user.id } });

      if (!historyA || !historyB) {
        return res.status(404).json({ success: false, error: 'One or both repository history snapshots not found' });
      }

      // Both scores have to come from the same formula, so older projects get the current report first.
      const describe = async (row) => {
        const analysis = row.analysisData;
        const { health } = await overviewOf({ historyId: row.id, userId: req.user.id, analysis });
        return {
          id: row.id,
          fullName: row.fullName,
          maintainabilityScore: health.score,
          healthGrade: health.grade,
          checks: health.checks,
          totalFiles: row.totalFiles,
          totalLoc: row.totalLoc,
          primaryLanguage: row.primaryLanguage,
          scannedAt: row.scannedAt,
        };
      };
      const [repoA, repoB] = [await describe(historyA), await describe(historyB)];
      const comparable = repoA.maintainabilityScore !== null && repoB.maintainabilityScore !== null;
      const scoreDelta = comparable ? repoB.maintainabilityScore - repoA.maintainabilityScore : null;
      const [better, other] = (scoreDelta ?? 0) >= 0 ? [repoB, repoA] : [repoA, repoB];
      const reasons = comparable
        ? better.checks.filter((check, index) => check.status !== 'none' && other.checks[index].status !== 'none' && check.points > other.checks[index].points).sort((a, b) => b.points - a.points).map((check) => check.label.toLowerCase())
        : [];
      const verdict = !comparable
        ? 'At least one of these projects has no code that can be scored.'
        : scoreDelta === 0
        ? 'Both projects have the same health score.'
        : `${better.fullName} scores ${Math.abs(scoreDelta)} points higher than ${other.fullName}. It does better on: ${reasons.join(', ')}.`;

      return res.json({
        success: true,
        data: {
          repoA,
          repoB,
          comparison: {
            scoreDelta,
            locDelta: historyB.totalLoc - historyA.totalLoc,
            fileCountDelta: historyB.totalFiles - historyA.totalFiles,
            verdict,
          },
        },
      });
    } catch (err) {
      return res.status(err instanceof ApiError ? err.statusCode : 500).json({ success: false, error: err.message });
    }
  }
}
