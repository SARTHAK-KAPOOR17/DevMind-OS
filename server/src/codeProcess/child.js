/**
 * The process that reads code for the server. Building the graph of a project can take more memory than the server
 * has; then only this process ends. It gets one job at a time and holds no secrets. Modules are loaded when first
 * needed, so that it starts quickly.
 */
const impact = async () => (await import('../twin/impactAnalyzer.js')).ImpactAnalyzer;

const TASKS = {
  /** Stages 5 to 7 of a scan. Only the analysis and the numbers go back, no file contents. */
  async analyze([input], report) {
    const { RepoScanner } = await import('../intelligence/scanner/repoScanner.js');
    const { buildAnalysis } = await import('../services/repositoryAnalysis.js');
    const { countSymbols } = await import('../services/codeParts.js');
    const scanResult = RepoScanner.scanDirectory(input.scratchDir);
    const { totalFiles, totalFolders, totalLOC } = scanResult;
    const scan = { totalFiles, totalFolders, totalLOC };
    report({ scan });
    if (totalFiles === 0) return { scan };
    const counts = countSymbols(scanResult.files);
    report({ counts });
    return { analysis: buildAnalysis({ ...input, scanResult, counts }), scan, counts };
  },
  sample: async ([directory]) => (await import('../services/sampleAnalysis.js')).buildSample(directory),
  overview: async ([root, project]) => (await import('../overview/buildOverview.js')).buildOverview(root, project),
  reportFacts: async ([root]) => (await import('../ask/report.js')).factsOf(root),
  fileChanges: async ([changes, root, mode]) => (await impact()).analyzeFileChanges(changes, root, mode),
  changeRequest: async ([input, root]) => (await impact()).analyzeChangeRequest(input, root),
  async connections([root, found, limit]) {
    const { passagesOf } = await import('../ask/projectIndex.js');
    const { connectedPassages } = await import('../ask/connections.js');
    return connectedPassages(root, passagesOf(root), found, limit);
  },
  changeFacts: async ([change, root]) => (await import('../ask/changeFacts.js')).changeFacts(change, root),
  twinGraph: async ([root]) => (await import('../twin/twinGraph.js')).TwinGraphGenerator.generateGraph(root),
};

/** What the server needs to make the same error of it again. */
const described = ({ constructor, message, stack, failure, statusCode, code, errors }) => ({
  type: constructor.name, message, stack, failure, statusCode, code, errors,
});

process.on('message', async ({ task, args }) => {
  try {
    process.send({ result: await TASKS[task](args, (progress) => process.send({ progress })) });
  } catch (error) {
    process.send({ error: described(error) });
  }
});
process.on('disconnect', () => process.exit(0));
