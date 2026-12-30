import { bugRiskOf } from '../bugRisk/bugRiskService.js';
import { activeProject } from '../services/activeProject.js';

export class BugRiskController {
  /** GET /api/v1/bug-risk: the files of the open project where a bug fix is likely next. */
  static async getBugRisk(req, res, next) {
    try {
      res.status(200).json({ success: true, data: bugRiskOf(activeProject(), req.user?.githubToken || undefined) });
    } catch (error) {
      next(error);
    }
  }
}
