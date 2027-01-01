import { answerQuestion } from '../ask/answer.js';
import { changeAnswer } from '../ask/changeAnswer.js';
import { hasGemini } from '../ask/gemini.js';
import { intentOf, replyTo } from '../ask/intent.js';
import { passagesOf } from '../ask/projectIndex.js';
import { reportAnswer } from '../ask/report.js';
import { countQuestion } from '../monitoring/metrics.js';
import { activeProject, activeProjectDirectory } from '../services/activeProject.js';
import { overviewOf } from '../services/overviewService.js';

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
      const { kind, talk, change } = intentOf(question);
      if (kind === 'chat') {
        const answer = replyTo(talk, activeProject().analysis.fullName);
        return res.status(200).json({ success: true, data: { kind, question: question.trim(), answer } });
      }
      const root = activeProjectDirectory();
      const asked = question.trim();
      let data = null;
      let notice = null;
      if (kind === 'report') data = { kind, ...(await reportAnswer(root, await overviewOf(activeProject()), asked, { write })) };
      if (kind === 'change') {
        const found = await changeAnswer(root, change, asked, { write, history });
        // "What happens if I delete an order?" names no code, so it is a question about what the app does.
        if (found?.failed) notice = 'The change simulator could not work through this project, so this answer comes from the closest code and may miss files.';
        else if (found) data = { kind, ...found };
      }
      data ??= { kind: 'question', ...(await answerQuestion(passagesOf(root), asked, { root, write, history })) };
      countQuestion(data);
      data.notice ??= notice;
      res.status(200).json({ success: true, data });
    } catch (error) {
      next(error);
    }
  }
}
