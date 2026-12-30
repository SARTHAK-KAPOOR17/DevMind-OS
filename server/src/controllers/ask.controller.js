import { answerQuestion } from '../ask/answer.js';
import { hasGemini } from '../ask/gemini.js';
import { passagesOf } from '../ask/projectIndex.js';
import { activeProject, activeProjectDirectory } from '../services/activeProject.js';

export class AskController {
  /** GET /api/v1/ask: what the page has to know before the first question. */
  static getStatus(_req, res) {
    const { analysis } = activeProject();
    res.status(200).json({ success: true, data: { project: analysis.fullName, isSample: Boolean(analysis.overview?.isSample), canWrite: hasGemini() } });
  }

  /** POST /api/v1/ask: an answer about the open project, with the places it comes from. */
  static async ask(req, res, next) {
    try {
      const { question, write, history } = req.body;
      const root = activeProjectDirectory();
      res.status(200).json({ success: true, data: await answerQuestion(passagesOf(root), question.trim(), { root, write, history }) });
    } catch (error) {
      next(error);
    }
  }
}
