import { RepoSummarizer } from '../intelligence/summary/repoSummarizer.js';
import { SemanticSearch } from '../intelligence/search/semanticSearch.js';
import { EmbeddingService } from '../intelligence/embeddings/embeddingService.js';
import { RepoScanner } from '../intelligence/scanner/repoScanner.js';
import { AstParser } from '../intelligence/ast/astParser.js';
import { ReasoningEngine } from '../intelligence/reasoning/reasoningEngine.js';
import { CodeExplainer } from '../intelligence/reasoning/codeExplainer.js';
import { DocGenerator } from '../intelligence/docs/docGenerator.js';
import { ApiError } from '../middleware/error.middleware.js';
import { activeProjectDirectory } from '../services/activeProject.js';
import { openProjectFile } from '../services/projectFile.js';

/** Longer texts are no question or name, and the answers repeat them. */
function limit(value, name, length) {
  if (value.length > length) throw new ApiError(400, `Bad Request: ${name} may have at most ${length} characters`);
}

export class ReasoningController {
  static async getSummary(req, res, next) {
    try {
      const summary = RepoSummarizer.summarize(activeProjectDirectory());
      res.status(200).json({
        success: true,
        data: summary,
      });
    } catch (error) {
      next(error);
    }
  }

  static async semanticSearch(req, res, next) {
    try {
      const { query } = req.body;
      if (typeof query !== 'string' || !query) {
        throw new ApiError(400, 'Bad Request: query parameter is required');
      }
      limit(query, 'query', 2000);

      const scan = RepoScanner.scanDirectory(activeProjectDirectory());
      const astResults = scan.files.slice(0, 30).map((f) => ({ ...AstParser.parseFile(f.absolutePath), filePath: f.relativePath }));
      const chunks = EmbeddingService.chunkAndEmbed(scan.files, astResults);
      const matches = SemanticSearch.search(query, chunks, 10);

      res.status(200).json({
        success: true,
        data: {
          query,
          totalMatches: matches.length,
          matches,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  static async askQuestion(req, res, next) {
    try {
      const { question } = req.body;
      if (typeof question !== 'string' || !question) {
        throw new ApiError(400, 'Bad Request: question is required');
      }
      limit(question, 'question', 2000);

      const answer = ReasoningEngine.answerQuestion(question, activeProjectDirectory());

      res.status(200).json({
        success: true,
        data: answer,
      });
    } catch (error) {
      next(error);
    }
  }

  static async explainCode(req, res, next) {
    try {
      const { targetPath, symbolName } = req.body;
      if (typeof targetPath !== 'string' || !targetPath || (symbolName !== undefined && typeof symbolName !== 'string')) {
        throw new ApiError(400, 'Bad Request: targetPath is required, and symbolName has to be a text');
      }
      limit(symbolName ?? '', 'symbolName', 500);
      const explanation = CodeExplainer.explainFileOrSymbol(openProjectFile(targetPath).file, symbolName);

      res.status(200).json({
        success: true,
        data: explanation,
      });
    } catch (error) {
      next(error);
    }
  }

  static async analyzeImpact(req, res, next) {
    try {
      const { targetFilePath } = req.body;
      if (typeof targetFilePath !== 'string' || !targetFilePath) {
        throw new ApiError(400, 'Bad Request: targetFilePath is required');
      }
      limit(targetFilePath, 'targetFilePath', 4096);

      const impact = ReasoningEngine.analyzeImpact(targetFilePath);

      res.status(200).json({
        success: true,
        data: impact,
      });
    } catch (error) {
      next(error);
    }
  }

  static async generateDocs(_req, res, next) {
    try {
      const docs = DocGenerator.generateDocs(activeProjectDirectory());
      res.status(200).json({
        success: true,
        data: docs,
      });
    } catch (error) {
      next(error);
    }
  }
}
