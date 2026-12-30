import { fork } from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import { limiter } from '../bugRisk/limiter.js';
import { env } from '../config/env.js';
import { ApiError } from '../middleware/error.middleware.js';
import { ChangeInputError } from '../twin/impact/changeImpact.js';
import { TargetResolutionError } from '../twin/impactAnalyzer.js';
import { logger } from '../utils/logger.js';

/** Tests put a script of their own in its place. */
export const codeProcess = { script: fileURLToPath(new URL('./child.js', import.meta.url)) };

const MAX_WAITING = 20;
/** Everything else of the server's environment stays here, secrets above all. */
const PASSED_ON = /^(?:PATH|PATHEXT|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|TMP|TEMP|TMPDIR|SystemRoot|SystemDrive|windir|ComSpec|LANG|LC_ALL|LC_CTYPE|TZ|NODE_ENV|NODE_COMPILE_CACHE|NoDefaultCurrentDirectoryInExePath)$/i;
const TOO_LARGE = 'This project is too large for this server.';

const oneAtATime = limiter(1);
let waiting = 0;
/** Kept between jobs, so that the graph it built is there for the next question. */
let child = null;
let ended = Promise.resolve();
let idle;

/** Runs a task of child.js. `onProgress` gets what the task reports while it runs. */
export function inCodeProcess(task, args = [], { timeLimit = env.SCAN_TIME_LIMIT_S * 1000, onProgress } = {}) {
  if (waiting >= MAX_WAITING) return Promise.reject(new ApiError(503, 'The server is busy. Try again in a moment.'));
  return inQueue(() => run(task, args, timeLimit, onProgress));
}

/** Runs `job` while no code process does anything, or even exists. It takes its turn in the same queue. */
export function alone(job) {
  return inQueue(async () => {
    await endCodeProcess();
    return job();
  });
}

/** Ends the process, if there is one. Resolves once it is gone and its memory is free. */
export function endCodeProcess() {
  if (child) {
    const ending = child;
    child = null;
    ending.ref();
    ending.kill('SIGKILL');
    ended = ending.gone;
  }
  return ended;
}

process.on('exit', () => child?.kill('SIGKILL'));

function inQueue(job) {
  waiting++;
  return oneAtATime(async () => {
    waiting--;
    clearTimeout(idle);
    try {
      return await job();
    } finally {
      // A small server wants the memory back soon.
      if (!waiting) idle = setTimeout(endCodeProcess, env.SCAN_MEMORY_MB < 1024 ? 60_000 : 10 * 60_000).unref();
    }
  });
}

function start() {
  const passed = Object.entries(process.env).filter(([name]) => PASSED_ON.test(name));
  const started = fork(codeProcess.script, [], {
    serialization: 'advanced',
    // Tasks get whole paths. The process must not keep the server's working folder, or one below it, in use.
    cwd: path.dirname(fileURLToPath(import.meta.url)),
    // Only this flag: what the server itself was started with is not for this process.
    execArgv: [`--max-old-space-size=${env.SCAN_MEMORY_MB}`],
    env: { ...Object.fromEntries(passed), DEVMIND_CODE_PROCESS: '1', SCAN_MEMORY_MB: String(env.SCAN_MEMORY_MB) },
    stdio: ['ignore', 'inherit', 'pipe', 'ipc'],
  });
  let errorOutput = '';
  started.stderr.on('data', (data) => (errorOutput = (errorOutput + data).slice(-20_000)));
  started.gone = new Promise((resolve) => {
    const onGone = (code, signal) => {
      if (child === started) child = null;
      resolve();
      started.job?.reject(started.job.failure ?? endedBy(code, signal, errorOutput));
    };
    started.on('close', onGone);
    // It could not be started, or not be reached.
    started.on('error', (error) => {
      logger.error(`[CodeProcess] ${error.message}`);
      started.kill('SIGKILL');
      if (!started.pid) onGone(null, null);
    });
  });
  started.on('message', ({ progress, result, error }) => {
    if (progress) started.job?.onProgress?.(progress);
    else if (error) started.job?.reject(revived(error));
    else started.job?.resolve(result);
  });
  // An idle process keeps neither a script nor the server from ending. While a job runs, its timer does.
  started.unref();
  started.channel.unref();
  started.stderr.unref();
  return started;
}

function run(task, args, timeLimit, onProgress) {
  if (!child?.connected) child = start();
  const current = child;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      current.job.failure = tooLarge(`${TOO_LARGE} Reading it took too long.`);
      current.ref();
      if (child === current) child = null;
      current.kill('SIGKILL');
    }, Math.min(timeLimit, 2 ** 31 - 1));
    const done = (settle) => (value) => {
      clearTimeout(timer);
      current.job = null;
      settle(value);
    };
    current.job = { resolve: done(resolve), reject: done(reject), onProgress };
    try {
      current.send({ task, args });
    } catch (error) {
      current.job.reject(error);
    }
  });
}

const tooLarge = (message) => Object.assign(new ApiError(413, message), { code: 'PROJECT_TOO_LARGE' });

/** Why the process ended in the middle of a job. Running out of memory is told apart from a fault. */
function endedBy(code, signal, errorOutput) {
  const lines = errorOutput.split('\n').map((line) => line.trim()).filter(Boolean);
  const outOfMemory = lines.find((line) => /out of memory|allocation failed/i.test(line));
  // A fatal end of Node prints pages; one line of them is enough.
  logger.warn(`[CodeProcess] Ended during a job (${signal ?? `code ${code}`}): ${outOfMemory ?? lines.find((line) => /error/i.test(line)) ?? lines.at(-1) ?? 'no message'}`);
  if (outOfMemory || code === 134 || signal === 'SIGKILL' || signal === 'SIGABRT') return tooLarge(TOO_LARGE);
  return new Error(`Reading the code failed: the process ended (${signal ?? `code ${code}`}).`);
}

function revived({ type, message, stack, failure, statusCode, code, errors }) {
  let error;
  if (type === 'TargetResolutionError') error = new TargetResolutionError(failure);
  else if (type === 'ChangeInputError') error = new ChangeInputError(message);
  else if (type === 'ApiError') error = Object.assign(new ApiError(statusCode, message, errors), code && { code });
  else error = new Error(message);
  error.stack = stack;
  return error;
}
