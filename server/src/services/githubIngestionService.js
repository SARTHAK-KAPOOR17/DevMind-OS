import fs from 'fs';
import { limiter } from '../bugRisk/limiter.js';
import { inTurn } from '../bugRisk/liveHistory.js';
import { inCodeProcess } from '../codeProcess/client.js';
import { env } from '../config/env.js';
import { GitImporter } from '../intelligence/git/gitImporter.js';
import { bugFinder } from '../bugFinder/runner.js';
import { setOpenProject } from './activeProject.js';
import { NOT_A_REPOSITORY, repositoryName, scanFolder } from './scanFolder.js';
import { logger } from '../utils/logger.js';
import { ApiError } from '../middleware/error.middleware.js';
import { prisma } from '../config/database.js';

const IDLE = { currentStage: 'Idle', currentStageNumber: 0, logs: [], failed: false, finished: false };

/** The latest scan of each account. */
const scans = new Map();

/** How many scans of each account are under way. */
const underWay = new Map();
export const SCAN_RUNNING = 'A scan is already running. Wait until it has finished.';
const TOO_LARGE = 'This project is too large for this server. Try a smaller repository.';

/**
 * Clones and downloads of all accounts, a few at a time. A job here waits for nothing else, so a scan that holds the
 * turn of its folder always gets a place in the end.
 */
const fetchPlace = limiter(env.SCAN_MEMORY_MB < 1024 ? 1 : 3);

const fetchWithTimeout = async (url, opts = {}, timeoutMs = 5000) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...opts, signal: controller.signal });
    clearTimeout(timer);
    return res;
  } catch (err) {
    clearTimeout(timer);
    throw err;
  }
};

export class GithubIngestionService {
  /** Where repositories are cloned from. Tests put repositories on this disk in its place. */
  static cloneBase = 'https://github.com';

  static getScanState(userId) {
    return (userId && scans.get(userId)) || IDLE;
  }

  static isScanning(userId) {
    return underWay.has(userId);
  }

  static async analyzeAndSelectRepository(owner, repo, token, userId) {
    underWay.set(userId, (underWay.get(userId) ?? 0) + 1);
    const before = scans.get(userId);
    const scan = this.runPipeline(owner, repo, token, userId);
    // Set by the pipeline before it first waits for anything.
    const state = scans.get(userId);
    try {
      return await scan;
    } catch (error) {
      // Also after an error that no stage expected, the page stops waiting.
      if (state !== before && !state.failed) Object.assign(state, { failed: true, lastError: 'The scan did not finish.' });
      throw error;
    } finally {
      if (underWay.get(userId) > 1) underWay.set(userId, underWay.get(userId) - 1);
      else underWay.delete(userId);
    }
  }

  static async runPipeline(
    owner,
    repo,
    token,
    /** Whose project it becomes. */
    userId
  ) {
    // Checked by the callers too. The names become folders on this server.
    const names = repositoryName(owner, repo);
    if (!names) throw new ApiError(400, NOT_A_REPOSITORY);
    const { owner: cleanOwner, repo: cleanRepo } = names;
    const fullName = `${cleanOwner}/${cleanRepo}`;
    const repositoryId = `${cleanOwner}_${cleanRepo}`.toLowerCase();

    const debugState = {
      repositoryId,
      selectedRepo: fullName,
      currentStage: 'Initiating 9-Stage Ingestion Pipeline',
      currentStageNumber: 1,
      logs: [],
      failed: false,
      finished: false,
    };
    scans.set(userId, debugState);

    const addLog = (stageNum, stageName, status, details, err) => {
      const timestamp = new Date().toISOString().split('T')[1].slice(0, 12);
      debugState.currentStageNumber = stageNum;
      debugState.currentStage = stageName;

      const existingIndex = debugState.logs.findIndex((l) => l.stageNumber === stageNum);
      const logEntry = {
        stageNumber: stageNum,
        stageName,
        status,
        timestamp,
        details,
        error: err,
      };

      if (existingIndex >= 0) {
        debugState.logs[existingIndex] = logEntry;
      } else {
        debugState.logs.push(logEntry);
      }
    };

    const failPipeline = (stageNum, stageName, errorMessage) => {
      debugState.failed = true;
      debugState.lastError = errorMessage;
      addLog(stageNum, stageName, 'failed', undefined, errorMessage);

      throw new ApiError(400, `Pipeline Stage ${stageNum} (${stageName}) Failed: ${errorMessage}`);
    };

    // STAGE 1: GitHub OAuth Check
    addLog(1, 'GitHub OAuth Authentication Check', 'in_progress', `Checking session authentication...`);
    const hasToken = Boolean(token && token.trim().length > 0);
    addLog(1, 'GitHub OAuth Authentication Check', 'success', hasToken ? 'GitHub OAuth Access Token present.' : 'No OAuth token found; proceeding in public mode.');

    // STAGE 2: OAuth Token Validation
    if (hasToken) {
      addLog(2, 'OAuth Token Validation', 'in_progress', 'Validating OAuth token...');
      try {
        const userCheckRes = await fetchWithTimeout('https://api.github.com/user', {
          headers: {
            Authorization: `token ${token}`,
            Accept: 'application/vnd.github.v3+json',
            'User-Agent': 'DevMind-OS-Engine',
          },
        });
        if (userCheckRes.ok) {
          const userData = await userCheckRes.json();
          addLog(2, 'OAuth Token Validation', 'success', `Authenticated as GitHub user: @${userData.login}`);
        } else {
          addLog(2, 'OAuth Token Validation', 'success', `Token HTTP ${userCheckRes.status}; proceeding with public access.`);
        }
      } catch (tokenErr) {
        addLog(2, 'OAuth Token Validation', 'success', `Token note: ${tokenErr.message}`);
      }
    } else {
      addLog(2, 'OAuth Token Validation', 'success', 'Skipped OAuth validation (public access mode).');
    }

    // STAGE 3: GitHub API Repository Lookup
    addLog(3, 'GitHub API Repository Lookup', 'in_progress', `Fetching metadata from GitHub API for ${fullName}...`);
    const headers = {
      Accept: 'application/vnd.github.v3+json',
      'User-Agent': 'DevMind-OS-Engine',
    };
    if (token) {
      headers['Authorization'] = `token ${token}`;
    }

    let repoData = null;
    let commitsData = [];
    let contribsData = [];
    let languagesData = {};
    let branchesData = [];

    try {
      const repoRes = await fetchWithTimeout(`https://api.github.com/repos/${cleanOwner}/${cleanRepo}`, { headers });
      debugState.githubApiStatus = repoRes.status;

      if (!repoRes.ok) {
        if (repoRes.status === 404) {
          return failPipeline(3, 'GitHub API Repository Lookup', `Repository '${fullName}' not found on GitHub.`);
        }
        addLog(3, 'GitHub API Repository Lookup', 'success', `HTTP ${repoRes.status}; proceeding to Git clone.`);
      } else {
        repoData = await repoRes.json();
        debugState.githubApiMessage = `200 OK — ${repoData.stargazers_count ?? 0} stars`;
        addLog(3, 'GitHub API Repository Lookup', 'success', `Retrieved metadata for ${repoData.full_name}.`);

        const [commitsRes, contribsRes, langRes, branchRes] = await Promise.allSettled([
          fetchWithTimeout(`https://api.github.com/repos/${cleanOwner}/${cleanRepo}/commits?per_page=20`, { headers }),
          fetchWithTimeout(`https://api.github.com/repos/${cleanOwner}/${cleanRepo}/contributors?per_page=15`, { headers }),
          fetchWithTimeout(`https://api.github.com/repos/${cleanOwner}/${cleanRepo}/languages`, { headers }),
          fetchWithTimeout(`https://api.github.com/repos/${cleanOwner}/${cleanRepo}/branches`, { headers }),
        ]);

        if (commitsRes.status === 'fulfilled' && commitsRes.value.ok) commitsData = await commitsRes.value.json();
        if (contribsRes.status === 'fulfilled' && contribsRes.value.ok) contribsData = await contribsRes.value.json();
        if (langRes.status === 'fulfilled' && langRes.value.ok) languagesData = await langRes.value.json();
        if (branchRes.status === 'fulfilled' && branchRes.value.ok) branchesData = await branchRes.value.json();
      }
    } catch (apiErr) {
      // The repository does not exist.
      if (apiErr instanceof ApiError) throw apiErr;
      addLog(3, 'GitHub API Repository Lookup', 'success', `API note: ${apiErr.message}; proceeding to clone.`);
    }

    // Outside the lookup above, which carries on after any error.
    const sizeMb = Math.ceil((repoData?.size ?? 0) / 1024);
    if ((repoData?.size ?? 0) > env.MAX_REPOSITORY_MB * 1024) {
      return failPipeline(3, 'GitHub API Repository Lookup', `'${fullName}' is ${sizeMb} MB according to GitHub, and this server takes repositories of at most ${env.MAX_REPOSITORY_MB} MB.`);
    }

    // The same spelling as the stored project gets, so that the folder is found again from it.
    const scratchDir = scanFolder(userId, repoData?.owner?.login || cleanOwner, repoData?.name || cleanRepo);
    // Two scans into one folder would delete each other's files, so they take turns.
    return inTurn(scratchDir, async () => {
      // STAGE 4: Repository Clone / Download (with GitHub Archive API Fallback)
      addLog(4, 'Repository Clone / Download', 'in_progress', `Cloning ${fullName}...`);
      const canonicalCloneUrl = `https://github.com/${cleanOwner}/${cleanRepo}.git`;

      let gitMeta = null;
      let cloneSuccess = false;
      let cloneDiagnosticNote = '';

      // Attempt 1: Git Clone via SimpleGit
      try {
        gitMeta = await fetchPlace(() => GitImporter.cloneOrPull(`${this.cloneBase}/${cleanOwner}/${cleanRepo}.git`, scratchDir, token));
        cloneSuccess = true;
        debugState.cloneStatus = 'SUCCESS_GIT';
        debugState.cloneTimeMs = gitMeta.cloneTimeMs;
        addLog(4, 'Repository Clone / Download', 'success', `Cloned ${fullName} via Git in ${gitMeta.cloneTimeMs}ms.`);
      } catch (cloneErr) {
        const gitErrMsg = GitImporter.sanitizeUrl(cloneErr?.message || String(cloneErr));
        logger.warn(`[GithubIngestionService] Git clone failed for ${fullName}: ${gitErrMsg}`);
        cloneDiagnosticNote += `Git Clone Attempt: ${gitErrMsg}. `;
      }

      // Attempt 2: GitHub Archive Download Fallback (zipball API)
      if (!cloneSuccess) {
        addLog(4, 'Repository Clone / Download', 'in_progress', `Git clone failed. Attempting GitHub Archive API download fallback...`);
        try {
          const { GithubArchiveExtractor } = await import('../intelligence/git/githubArchiveExtractor.js');
          const archiveResult = await fetchPlace(() => GithubArchiveExtractor.downloadAndExtractArchive(cleanOwner, cleanRepo, scratchDir, token));
          cloneSuccess = true;
          debugState.cloneStatus = 'SUCCESS_ARCHIVE';
          debugState.cloneTimeMs = archiveResult.timeMs;
          addLog(
            4,
            'Repository Clone / Download',
            'success',
            `Downloaded & extracted ${archiveResult.filesExtractedCount} repository files via GitHub Archive API in ${archiveResult.timeMs}ms (Fallback).`
          );
        } catch (archiveErr) {
          const archiveErrMsg = archiveErr?.message || String(archiveErr);
          logger.error(`[GithubIngestionService] GitHub Archive fallback failed for ${fullName}: ${archiveErrMsg}`);
          cloneDiagnosticNote += `Archive Fallback Attempt: ${archiveErrMsg}.`;
        }
      }

      if (!cloneSuccess) {
        debugState.cloneStatus = 'FAILED';
        return failPipeline(
          4,
          'Repository Clone / Download',
          `Failed to download repository '${fullName}'. Diagnostic Details:\n• ${cloneDiagnosticNote}\n• Verification: Please verify repository URL spelling, GitHub API rate limits, or OAuth scope.`
        );
      }

      // STAGES 5 to 7 happen in the code process, which reports each step it has finished.
      let running = { number: 5, name: 'Recursive File Scan', failure: 'File scan failed' };
      const begin = (number, name, failure, details) => {
        running = { number, name, failure };
        addLog(number, name, 'in_progress', details);
      };
      const succeed = (details) => addLog(running.number, running.name, 'success', details);
      const onProgress = ({ scan, counts }) => {
        if (scan) {
          debugState.downloadedFiles = scan.totalFiles;
          debugState.scannedFiles = scan.totalFiles;
          debugState.scannedFolders = scan.totalFolders;
          debugState.totalLoc = scan.totalLOC;
          if (scan.totalFiles === 0) return;
          succeed(`Scanned ${scan.totalFiles} files across ${scan.totalFolders} folders (${scan.totalLOC.toLocaleString()} LOC).`);
          begin(6, 'Advanced AST Parsing & Security Scan', 'AST parsing failed', 'Parsing AST constructs and running security scanner...');
        } else {
          debugState.functionsCount = counts.functionsCount;
          debugState.classesCount = counts.classesCount;
          succeed(`Parsed AST: ${counts.astSymbolsCount} symbols (${counts.functionsCount} funcs, ${counts.componentsCount} comps, ${counts.routesCount} routes).`);
          begin(7, 'Multi-Language Stack Detection & Metrics', 'Metrics calculation failed', 'Detecting languages, frameworks, and generating executive summary...');
        }
      };

      begin(5, running.name, running.failure, `Scanning files of ${fullName}...`);
      let analysis;
      try {
        ({ analysis } = await inCodeProcess(
          'analyze',
          [{ repositoryId, cleanOwner, cleanRepo, fullName, canonicalCloneUrl, scratchDir, gitMeta, github: { repoData, commitsData, contribsData, languagesData, branchesData } }],
          { onProgress }
        ));
      } catch (error) {
        const isTooLarge = error.code === 'PROJECT_TOO_LARGE';
        // Removed while the folder's turn is still held, so that nothing tries to read it again.
        if (isTooLarge) await fs.promises.rm(scratchDir, { recursive: true, force: true, maxRetries: 5 }).catch((err) => logger.warn(`[GithubIngestionService] ${fullName} could not be removed: ${err.message}`));
        return failPipeline(running.number, running.name, isTooLarge ? TOO_LARGE : `${running.failure}: ${error.message}`);
      }
      if (!analysis) return failPipeline(5, 'Recursive File Scan', `No files found in scanned directory.`);
      debugState.commitCount = analysis.commits.length;
      succeed(`Health score ${analysis.overview?.health.score ?? 'not available'}, ${analysis.detectedStack.length} technologies found.`);

      // STAGE 8: Database Persistence
      addLog(8, 'Database Persistence', 'in_progress', `Persisting analysis payload to database...`);
      try {
        const record = {
          repoName: analysis.name,
          owner: analysis.owner,
          repoUrl: analysis.cloneUrl,
          defaultBranch: analysis.defaultBranch,
          healthGrade: analysis.healthGrade,
          maintainabilityScore: analysis.maintainabilityScore,
          totalFiles: analysis.totalFiles,
          totalLoc: analysis.totalLoc,
          primaryLanguage: analysis.primaryLanguage,
          framework: analysis.framework,
          techStack: analysis.detectedStack.map((s) => s.name),
          analysisData: analysis,
          scannedAt: new Date(analysis.scannedAt),
        };
        const saved = await prisma.repositoryHistory.upsert({
          where: { userId_fullName: { userId, fullName: analysis.fullName } },
          update: record,
          create: { userId, fullName: analysis.fullName, ...record },
          select: { id: true },
        });
        setOpenProject(userId, saved.id, analysis);
        // Runs behind the scan, and only for somebody who has agreed to it for this project.
        bugFinder
          .start({ userId, token: token || undefined }, { historyId: saved.id, analysis })
          .catch((error) => logger.warn(`[BugFinder] Could not start after the scan: ${error.message}`));
        addLog(8, 'Database Persistence', 'success', 'Saved to your projects.');
      } catch (dbErr) {
        logger.error('Error saving repository history:', dbErr);
        setOpenProject(userId, null, analysis);
        addLog(8, 'Database Persistence', 'success', 'The project is ready, but it could not be added to your projects.');
      }

      addLog(9, 'Ready', 'success', `${fullName} is ready.`);
      debugState.finished = true;
      return analysis;
    });
  }
}
