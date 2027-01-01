import fs from 'fs';
import path from 'path';
import { RepoScanner } from '../intelligence/scanner/repoScanner.js';
import { SAMPLE_FILES, SAMPLE_NAME, sampleHistory } from '../overview/sampleProject.js';
import { countSymbols } from './codeParts.js';
import { buildAnalysis } from './repositoryAnalysis.js';

export const SAMPLE_DIRECTORY = path.resolve(process.cwd(), 'scratch', 'sample-project');
/** The Docker image brings the finished analysis (prepareSample.js). Without it, the first visitor waits for it. */
const PREPARED = new URL('../../prepared/sample.json', import.meta.url);

function writeFiles(directory) {
  fs.rmSync(directory, { recursive: true, force: true });
  for (const [file, text] of Object.entries(SAMPLE_FILES)) {
    const target = path.join(directory, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text, 'utf-8');
  }
}

/** Writes the files of the sample project into `directory`, anew, and reads them like a scanned project. */
export function buildSample(directory) {
  writeFiles(directory);
  const history = sampleHistory();
  const scanResult = RepoScanner.scanDirectory(directory);
  return buildAnalysis({
    repositoryId: SAMPLE_NAME,
    cleanOwner: 'sample',
    cleanRepo: SAMPLE_NAME,
    fullName: SAMPLE_NAME,
    canonicalCloneUrl: '',
    scratchDir: directory,
    scanResult,
    counts: countSymbols(scanResult.files),
    gitMeta: {
      defaultBranch: 'main',
      totalCommits: history.commits.length,
      latestCommitHash: history.commits[0].hash,
      latestCommitMessage: history.commits[0].message,
      recentCommits: history.commits,
    },
    github: { commitsData: [], contribsData: [], languagesData: {}, branchesData: [] },
    sampleHistory: history,
  });
}

export function saveSample(directory, file = PREPARED) {
  fs.writeFileSync(file, JSON.stringify({ directory, savedAt: Date.now(), analysis: buildSample(directory) }));
}

/** The saved analysis, with its files written again and its dates moved to today. Null when there is none for `directory`. */
export function savedSample(directory, file = PREPARED) {
  if (!fs.existsSync(file)) return null;
  const text = fs.readFileSync(file, 'utf-8');
  const { savedAt, directory: madeFor } = JSON.parse(text);
  if (madeFor !== directory) return null;
  const age = Date.now() - savedAt;
  writeFiles(directory);
  return JSON.parse(text.replace(/"(\d{4}-\d\d-\d\dT[\d:.]+Z)"/g, (_, date) => JSON.stringify(new Date(Date.parse(date) + age)))).analysis;
}
