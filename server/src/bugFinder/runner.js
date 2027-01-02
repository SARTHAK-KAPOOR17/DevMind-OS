import { GeminiError, hasGemini } from '../ask/gemini.js';
import { env } from '../config/env.js';
import { publish as publishLive } from '../live/events.js';
import { projectDirectory } from '../services/activeProject.js';
import { logger } from '../utils/logger.js';
import { openToken } from '../utils/secrets.js';
import { findBugsInPart } from './findBugs.js';
import { Paused, createPacer, dayOf, isRefusedKey, nextMidnight, realClock } from './pace.js';
import { placesInWorker, prepareInWorker } from './prepare.js';
import { riskiestFiles } from './ranking.js';
import { bugsOf, bySeverity, planned, toFinding, withoutCode } from './report.js';
import { groupsOf, secondLook } from './secondLook.js';
import * as store from './store.js';

const LANES = 3;
/** After this long, opening the page tries the parts again that could not be checked. */
const RETRY_AFTER = 10 * 60 * 1000;
const MAX_RUNS = 200;
/** What a run and an account may cost. */
const PARTS_PER_RUN = 30;
const REQUESTS_PER_DAY = 200;
/** After this many parts in a row that the model refused for being busy, the rest is not tried. */
const REFUSED_IN_A_ROW = 3;
/** What a model answers when it is busy. */
const BUSY = [429, 503, 504];
const MAX_KEPT = 500;

class Stopped extends Error {}
/** The run gives up, but stays. */
class Halted extends Error {}

const ACTIVE = new Set(['preparing', 'running', 'paused']);

/** The parts to check now: the first unchecked one of each file in turn, riskiest file first. */
function inTurns(parts, files) {
  const waiting = files.map((file) => parts.filter((part) => part.file === file && !part.findings && !part.failed));
  const turns = Math.max(0, ...waiting.map((list) => list.length));
  return Array.from({ length: turns }, (_, turn) => waiting.flatMap((list) => list[turn] ?? [])).flat();
}

/**
 * Checks projects for bugs, one run per account and project, and keeps what the page shows. The options are for tests.
 */
export function createBugFinder({ generate, clock = realClock, publish = publishLive, risk, prepare = prepareInWorker, places = placesInWorker, context = true, canWrite = hasGemini, isOn = env.BUG_FINDER } = {}) {
  const send = createPacer({ generate, clock });
  const runs = new Map();
  /** Answers of parts that could not be finished, so that they are not asked for again. */
  const unfinished = new Map();
  const keyOf = (userId, projectId) => `${userId}:${projectId}`;

  const tell = (run, event, data) => publish(run.userId, event, { projectId: run.projectId, ...data });

  function setState(run, state, until = null) {
    if (run.stopped) return;
    Object.assign(run, { state, until });
    if (!ACTIVE.has(state)) Object.assign(run, { endedAt: clock.now(), parts: run.parts.map(withoutCode), queue: [], texts: {} });
    tell(run, 'bugs:state', { state, until });
  }

  const progressOf = (run) => {
    const current = run.current.at(-1);
    return {
      checked: run.parts.filter((part) => part.findings).length,
      total: run.parts.length,
      failed: run.parts.filter((part) => part.failed).length,
      deferred: run.parts.filter((part) => part.deferred && !part.findings).length,
      /** Parts in which the small models found something and that the larger one has not seen yet. */
      again: run.parts.filter((part) => part.suspects && !part.findings).length,
      current: current ? { file: current.file, part: current.number, of: current.of } : null,
    };
  };

  async function mayGo(run) {
    if (!run.stopped && (await store.consentOf(run.userId, run.projectId)) === true) return;
    run.stopped = true;
    if (runs.get(run.key) === run) runs.delete(run.key);
    throw new Stopped();
  }

  /** Counts a request against the account's day, right before it is sent. */
  async function count(run) {
    if (run.halted) throw new Halted();
    if (!(await store.takeRequest(run.userId, dayOf(clock.now()), REQUESTS_PER_DAY))) throw new Paused(nextMidnight(clock.now()), 'account');
    if (run.stopped) throw new Stopped();
  }

  function keptFor(key) {
    const kept = unfinished.get(key) ?? {};
    unfinished.set(key, kept);
    if (unfinished.size > MAX_KEPT) unfinished.delete(unfinished.keys().next().value);
    return kept;
  }

  const memoryOf = (run, part) => `${run.key}:${part.file}:${part.hash}`;
  const generateFor = (run) => (request) => send(run.userId, request, () => mayGo(run), () => count(run));

  /** Keeps the result of a part and tells the page about what was found in it. */
  async function keep(run, part, bugs) {
    const findings = bugs.map((bug) => toFinding(part, bug));
    await store.saveCheck(run.userId, run.projectId, part, findings);
    part.findings = findings;
    unfinished.delete(memoryOf(run, part));
    if (!findings.length) return;
    const hidden = await store.hiddenOf(run.userId, run.projectId);
    const shown = bugsOf(part).filter((item) => !hidden.has(item.id));
    if (shown.length && !run.stopped) tell(run, 'bugs:found', { bugs: shown });
  }

  /** What a failed request means for the run. True when it says something about the parts themselves. */
  function isAboutParts(run, error) {
    if (error instanceof Stopped || error instanceof Halted) return false;
    if (!(error instanceof Paused)) return true;
    // Without requests of the account nothing goes on. A model that is out only stops the parts that need it.
    if (error.reason === 'account') Object.assign(run, { pausedUntil: error.until, reason: error.reason });
    else run.modelOutUntil = error.until;
    return false;
  }

  async function checkPart(run, part) {
    run.current.push(part);
    tell(run, 'bugs:progress', { progress: progressOf(run) });
    try {
      const { bugs } = await findBugsInPart({ part, context: part.context, generate: generateFor(run), kept: keptFor(memoryOf(run, part)) });
      await mayGo(run);
      if (bugs.length) part.suspects = bugs;
      else await keep(run, part, []);
      run.refused = 0;
    } catch (error) {
      if (!isAboutParts(run, error)) return;
      part.failed = true;
      if (error instanceof GeminiError && isRefusedKey(error)) run.halted = 'key';
      else if (error.status === 429 && ++run.refused >= REFUSED_IN_A_ROW) run.halted ??= 'busy';
      logger.warn(`[BugFinder] ${part.file} part ${part.number} was not checked: ${error.message.split('\n')[0]}`);
    } finally {
      run.current.splice(run.current.indexOf(part), 1);
      if (!run.stopped) tell(run, 'bugs:progress', { progress: progressOf(run) });
    }
  }

  /** Has a larger model look at the parts in which the small ones found something. Only what it finds too is kept. */
  async function lookAgain(run, generation) {
    const mayGoOn = () => !run.stopped && !run.halted && !run.pausedUntil && !run.modelOutUntil && run.generation === generation;
    const waiting = run.queue.filter((part) => part.suspects && !part.findings && !part.failed);
    const items = waiting.map((part) => ({ part, context: part.context, lines: run.texts[part.file], bugs: part.suspects, kept: keptFor(memoryOf(run, part)) }));
    for (const group of groupsOf(items)) {
      if (!mayGoOn()) return;
      try {
        const results = await secondLook({ items: group, places: (wanted) => places(projectDirectory(run.project), wanted), generate: generateFor(run) });
        await mayGo(run);
        for (const [index, { part }] of group.entries()) await keep(run, part, results[index]);
      } catch (error) {
        if (!isAboutParts(run, error)) return;
        for (const { part } of group) part.failed = !part.findings;
        if (error instanceof GeminiError && isRefusedKey(error)) run.halted = 'key';
        else if (BUSY.includes(error.status)) run.halted ??= 'busy';
        logger.warn(`[BugFinder] ${group.length} parts got no second look: ${error.message.split('\n')[0]}`);
      }
      if (!run.stopped) tell(run, 'bugs:progress', { progress: progressOf(run) });
    }
  }

  /** Checks what is waiting, riskiest file first, until all is done or something ends the round. */
  async function checkWaiting(run, generation) {
    const isOpen = (part) => !part.findings && !part.failed;
    const waiting = run.queue.filter((part) => isOpen(part) && !part.suspects);
    run.modelOutUntil = 0;
    const lane = async () => {
      while (!run.stopped && !run.halted && !run.pausedUntil && run.generation === generation && waiting.length) await checkPart(run, waiting.shift());
    };
    await Promise.all(Array.from({ length: LANES }, lane));
    // A small model that is out for the day says nothing about the larger ones.
    const smallOutUntil = run.modelOutUntil;
    run.modelOutUntil = 0;
    await lookAgain(run, generation);
    run.modelOutUntil ||= smallOutUntil;
    // Every part has had its turn; what is still open waits for the model that is out.
    if (run.modelOutUntil && !run.pausedUntil && run.queue.some(isOpen)) Object.assign(run, { pausedUntil: run.modelOutUntil, reason: 'model' });
  }

  /** Reads the project and takes over what is already known about parts that did not change. */
  async function plan(run, generation) {
    let root;
    try {
      root = projectDirectory(run.project);
    } catch {
      setState(run, 'needs_scan');
      return false;
    }
    const ranked = await riskiestFiles(run.project, run.token, { clock, signal: run.wake.signal, risk });
    if (run.stopped || run.generation !== generation) return false;
    const { basis, files, parts, texts, sources = files } = await prepare({ root, ranked, context });
    if (run.stopped || run.generation !== generation) return false;

    const prepared = parts.map(planned);
    const known = await store.checksOf(run.userId, run.projectId);
    const stored = new Map(known.map((row) => [`${row.file}\0${row.hash}`, row.findings]));
    for (const part of prepared) part.findings = stored.get(`${part.file}\0${part.hash}`) ?? null;
    // Results of parts and files that no longer exist disappear.
    const current = new Set(prepared.map((part) => `${part.file}\0${part.hash}`));
    const chosen = new Set(files);
    const present = new Set(sources);
    await store.dropChecks(run.userId, run.projectId, known.filter((row) => !present.has(row.file) || (chosen.has(row.file) && !current.has(`${row.file}\0${row.hash}`))));
    const queue = inTurns(prepared, files);
    for (const part of queue.splice(PARTS_PER_RUN)) part.deferred = true;
    Object.assign(run, { basis, files, parts: prepared, texts, queue, halted: null, refused: 0 });
    if (!run.pausedUntil) run.reason = null;
    return true;
  }

  async function work(run) {
    let planFor = 0;
    for (;;) {
      if (run.stopped) return;
      const { generation } = run;
      try {
        if (planFor !== generation) {
          Object.assign(run, { parts: [], files: [], queue: [] });
          setState(run, 'preparing');
          if (!(await plan(run, generation))) {
            if (!run.stopped && run.generation !== generation) continue;
            return;
          }
          planFor = generation;
        }
        setState(run, 'running');
        await checkWaiting(run, generation);
      } catch (error) {
        if (run.stopped) return;
        if (run.generation !== generation) continue;
        logger.warn(`[BugFinder] ${run.project.analysis.fullName} could not be checked: ${error.message}`);
        setState(run, 'failed');
        return;
      }
      if (run.stopped) return;
      if (run.pausedUntil) {
        await store.savePause(run.userId, run.projectId, run.pausedUntil, run.reason);
        setState(run, 'paused', new Date(run.pausedUntil).toISOString());
        await clock.sleep(Math.max(0, run.pausedUntil - clock.now()), run.wake.signal).catch(() => {});
        Object.assign(run, { pausedUntil: 0, reason: null });
        continue;
      }
      if (run.generation !== generation) continue;
      for (const part of run.parts) part.deferred = !part.findings && !part.failed;
      run.reason = run.halted;
      await store.clearPause(run.userId, run.projectId);
      const nothing = !run.parts.some((part) => part.findings) && run.parts.some((part) => part.failed || part.deferred);
      setState(run, run.halted === 'key' || nothing ? 'failed' : 'done');
      return;
    }
  }

  function forgetOldest() {
    for (const [key, run] of runs) {
      if (runs.size <= MAX_RUNS) return;
      if (!ACTIVE.has(run.state)) runs.delete(key);
    }
  }

  const isLeft = (part) => part.deferred || (part.failed && !part.tooLong);
  /** Something is left to do, so opening the page starts the next run after a while. */
  const needsRetry = (run) => !ACTIVE.has(run.state) && (run.state === 'failed' || run.parts.some(isLeft)) && clock.now() - run.endedAt >= RETRY_AFTER;

  /** Starts the run of a project, or tells the running one about a new scan. Without consent nothing happens. */
  async function start({ userId, token }, opened, paused) {
    // The folder of the files depends on the account.
    const project = { ...opened, userId };
    const projectId = project.historyId;
    if (!isOn || !projectId || !canWrite() || (await store.consentOf(userId, projectId)) !== true) return;
    const key = keyOf(userId, projectId);
    const { scannedAt } = project.analysis;
    const known = runs.get(key);
    if (known && known.scannedAt === scannedAt && !needsRetry(known)) return;
    if (known && ACTIVE.has(known.state)) {
      Object.assign(known, { project, scannedAt, token, generation: known.generation + 1 });
      known.wake.abort();
      known.wake = new AbortController();
      setState(known, 'preparing');
      return;
    }
    const run = { key, userId, projectId, project, scannedAt, token, generation: 1, state: 'preparing', until: null, parts: [], files: [], texts: {}, basis: null, queue: [], current: [], pausedUntil: 0, reason: null, halted: null, refused: 0, stopped: false, wake: new AbortController() };
    if (paused && paused.until > clock.now()) Object.assign(run, { pausedUntil: paused.until, reason: paused.reason });
    runs.set(key, run);
    forgetOldest();
    run.finished = work(run).catch((error) => logger.error(`[BugFinder] ${error.message}`));
  }

  /** Takes up the runs that were waiting when the server stopped. */
  async function resume() {
    if (!isOn) return;
    for (const { userId, projectId, until, reason, project, user } of await store.pauses()) {
      await start({ userId, token: openToken(user.githubToken) || undefined }, { historyId: projectId, analysis: project.analysisData }, { until: until.getTime(), reason });
    }
  }

  /** Ends the run at once. Requests that are on their way cannot be called back; nothing more is sent. */
  function stop(userId, projectId) {
    if (!isOn) return;
    store.clearPause(userId, projectId).catch((error) => logger.warn(`[BugFinder] ${error.message}`));
    for (const key of unfinished.keys()) if (key.startsWith(`${keyOf(userId, projectId)}:`)) unfinished.delete(key);
    const run = runs.get(keyOf(userId, projectId));
    if (!run) return;
    run.stopped = true;
    run.wake.abort();
    runs.delete(run.key);
    tell(run, 'bugs:state', { state: 'off', until: null });
  }

  /** What the page shows. Opening it also starts a run that a restart of the server has ended. */
  async function view(user, project) {
    const { analysis, historyId } = project;
    const answer = {
      state: 'off',
      project: { id: historyId, fullName: analysis.fullName, scannedAt: analysis.scannedAt },
      basis: null,
      fileCount: 0,
      progress: { checked: 0, total: 0, failed: 0, again: 0, current: null },
      until: null,
      reason: null,
      notChecked: [],
      bugs: [],
      hidden: [],
    };
    const without = (state) => ({ ...answer, state });
    if (!isOn) return without('not_here');
    if (!user) return without('signed_out');
    if (!analysis.cloneUrl || analysis.overview?.isSample) return without('sample');
    if (!canWrite()) return without('no_key');
    if (!historyId) return without('needs_scan');
    const consent = await store.consentOf(user.id, historyId);
    if (consent === null) return without('needs_consent');
    if (!consent) return without('off');

    await start({ userId: user.id, token: user.githubToken || undefined }, project);
    const run = runs.get(keyOf(user.id, historyId));
    if (!run) return without('off');
    const hidden = await store.hiddenOf(user.id, historyId);
    const bugs = bySeverity(run.parts.flatMap(bugsOf));
    return {
      ...answer,
      state: run.state,
      basis: run.basis,
      fileCount: run.files.length,
      progress: progressOf(run),
      until: run.until,
      reason: run.reason,
      notChecked: run.parts.filter((part) => part.failed).map(({ file, number, of, name }) => ({ file, part: number, of, name })),
      bugs: bugs.filter((bug) => !hidden.has(bug.id)),
      hidden: bugs.filter((bug) => hidden.has(bug.id)),
    };
  }

  return {
    start,
    stop,
    view,
    resume,
    /** For tests. */
    inspect: (userId, projectId) => runs.get(keyOf(userId, projectId)),
    /** Resolves when the run of a project has ended. For tests. */
    finished: (userId, projectId) => runs.get(keyOf(userId, projectId))?.finished,
  };
}

export const bugFinder = createBugFinder();
