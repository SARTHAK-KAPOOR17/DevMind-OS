import { bugFinder } from '../bugFinder/runner.js';
import { ownsProject, saveConsent, setHidden } from '../bugFinder/store.js';
import { env } from '../config/env.js';
import { ApiError } from '../middleware/error.middleware.js';
import { activeProject } from '../services/activeProject.js';

/** A choice is about the project the page shows: one of the account's own that is still the open one. */
async function shownProject(req) {
  if (!env.BUG_FINDER) throw new ApiError(404, 'The search for bugs is not switched on for this server.');
  const project = activeProject();
  if (!project.historyId) throw new ApiError(409, 'Connect a repository of your own first.');
  if (req.body.projectId !== project.historyId || !(await ownsProject(req.user.id, project.historyId))) {
    throw new ApiError(409, 'Another project is open now, so nothing was changed.');
  }
  return project;
}

const answer = async (req, res, project = activeProject()) => res.status(200).json({ success: true, data: await bugFinder.view(req.user, project) });

export class BugFinderController {
  /** GET /api/v1/bugs/available: whether the menu shows the page. */
  static isAvailable(req, res) {
    res.status(200).json({ success: true, data: { available: env.BUG_FINDER } });
  }

  /** GET /api/v1/bugs: the possible bugs of the open project and how far the search is. */
  static async getBugs(req, res, next) {
    try {
      await answer(req, res);
    } catch (error) {
      next(error);
    }
  }

  /** POST /api/v1/bugs/consent: whether the code of the open project may be sent to Gemini to look for bugs. */
  static async setConsent(req, res, next) {
    try {
      const project = await shownProject(req);
      await saveConsent(req.user.id, project.historyId, req.body.enabled);
      if (!req.body.enabled) bugFinder.stop(req.user.id, project.historyId);
      await answer(req, res, project);
    } catch (error) {
      next(error);
    }
  }

  /** POST /api/v1/bugs/hide: "Not a bug", or bringing one back. */
  static async hide(req, res, next) {
    try {
      const project = await shownProject(req);
      await setHidden(req.user.id, project.historyId, req.body.id, req.body.hidden);
      await answer(req, res, project);
    } catch (error) {
      next(error);
    }
  }
}
