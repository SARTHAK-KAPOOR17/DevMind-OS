import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';

/**
 * What the bug finder tests share: a stand-in for Gemini, a clock that can be turned, and projects written to a
 * temporary folder. Nothing is ever sent to the real Gemini: every request to it is stopped here.
 */
Object.assign(process.env, {
  NODE_ENV: 'test',
  GEMINI_API_KEY: 'stand-in',
  BUG_FINDER: 'on',
  JWT_SECRET: 'test-access-secret',
  JWT_EXPIRES_IN: '15m',
  REFRESH_TOKEN_SECRET: 'test-refresh-secret',
  REFRESH_TOKEN_EXPIRES_IN: '7d',
  FRONTEND_URL: 'http://web.test',
  CORS_ORIGIN: 'http://web.test',
  // Git reaches nothing either, so the ranking of a project never looks at GitHub.
  GIT_ALLOW_PROTOCOL: 'none',
});

const realFetch = globalThis.fetch;
/** Tests that go through the default client set what Gemini would have answered. */
export const network = { gemini: null };
globalThis.fetch = async (url, options) => {
  const address = new URL(url);
  if (['127.0.0.1', 'localhost'].includes(address.hostname)) return realFetch(url, options);
  if (address.hostname !== 'generativelanguage.googleapis.com' || !network.gemini) throw new Error(`A test tried to reach ${address.hostname}`);
  const body = JSON.parse(options.body);
  const answer = await network.gemini({ system: body.systemInstruction.parts[0].text, prompt: body.contents[0].parts[0].text, model: address.pathname.split('/').pop().split(':')[0], body: options.body });
  if (answer instanceof Response) return answer;
  const { value } = answer;
  return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(value) }] } }] }), { status: 200 });
};

export const onTestDatabase = () => {
  if (!process.env.TEST_DATABASE_URL) {
    console.error('Set TEST_DATABASE_URL to an empty PostgreSQL database that may be overwritten.');
    process.exit(1);
  }
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
};

export const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'devmind-bugs-'));

let failures = 0;
export async function test(name, run) {
  try {
    await run();
    console.log(`  ok  ${name}`);
  } catch (error) {
    failures++;
    console.error(`  FAIL ${name}\n`, error);
  }
}
export function finish() {
  // Windows does not remove the folder a process stands in.
  process.chdir(os.tmpdir());
  fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 3 });
  console.log(failures ? `${failures} failed` : 'All passed');
  process.exit(failures ? 1 : 0);
}

export function writeProject(name, files) {
  const root = path.join(temporary, name);
  fs.rmSync(root, { recursive: true, force: true });
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  return root;
}

/** The files of a project where the server looks for those of an account. The tests run in the temporary folder. */
export const writeScan = (userId, owner, name, files) => writeProject(path.join('scratch', 'repos', userId, owner, name), files);

/** A function of `lines` lines. A line saying BUG_ is what the stand-in reports. */
export const block = (name, lines, extra = []) =>
  [`export function ${name}(input) {`, ...extra.map((line) => `  ${line}`), ...Array.from({ length: Math.max(0, lines - 2 - extra.length) }, (_, index) => `  input.step${index} = '${name}';`), '}'].join('\n');

export const bug = (line, quote, more = {}) => ({
  line,
  quote,
  kind: 'crash',
  title: 'It crashes',
  steps: ['Send nothing', 'The value is missing'],
  consequence: 'The request fails.',
  fix: 'Check the value.',
  ...more,
});

export const partOf = (prompt) => prompt.split('\n\nRelated code')[0].split('\n\nThe claim:')[0];

export const isSecondSearch = ({ system }) => system.startsWith('You are an experienced engineer looking for real bugs in software that is in use');
export const isSecondCheck = ({ system }) => system.startsWith('You are the last reader');

/**
 * All searches report every line of the part with `BUG_<kind>` in it, and every check confirms it, unless the line says
 * REFUTE, UNSURE or CONTRIVED. The larger model leaves out lines that say SMALL_ONLY and refutes those with MISUSE.
 */
export function standIn() {
  const model = async ({ system, prompt, models }) => {
    model.requests.push({ system, prompt, model: models?.[0] });
    await model.before?.({ system, prompt, model: models?.[0] });
    if (system.startsWith('Somebody claims')) {
      const claim = prompt.split('\n\nThe claim:')[1];
      const verdict = claim.includes('REFUTE') ? 'refuted' : claim.includes('UNSURE') ? 'unclear' : 'holds';
      return { value: { origin: 'A request from a browser.', likelihood: claim.includes('CONTRIVED') ? 'contrived' : 'normal', reason: 'Looked at it.', verdict } };
    }
    if (isSecondSearch({ system })) {
      const tasks = prompt.split(/^===== TASK \d+$/m).slice(1);
      const bugs = tasks.flatMap((task, index) => {
        const [, start, end] = /^Lines to examine: (\d+) to (\d+)$/m.exec(task).map(Number);
        const lines = [...task.split('\n\nRelated code')[0].matchAll(/^(\d+)\| (.*BUG_(\w+?)\b.*)$/gm)].filter(([, line, text]) => Number(line) >= start && Number(line) <= end && !text.includes('SMALL_ONLY'));
        return lines.map(([, line, text, kind]) => ({ task: index + 1, ...bug(Number(line), text.trim(), { kind }) }));
      });
      return { value: { bugs } };
    }
    if (isSecondCheck({ system })) {
      const reports = [...prompt.matchAll(/^\[(\d+\.\d+)\] (.*)$/gm)].map(([, id, text]) => ({ id, origin: 'here', against: 'none', trace: 't', verdict: text.includes('MISUSE') ? 'misuse' : 'real' }));
      return { value: { reports } };
    }
    const bugs = [...partOf(prompt).matchAll(/^(\d+)\| (.*BUG_(\w+?)\b.*)$/gm)].map(([, line, text, kind]) => bug(Number(line), text.trim(), { kind }));
    return { value: { bugs } };
  };
  model.requests = [];
  model.finds = () => model.requests.filter((request) => request.prompt.startsWith('The part:') && !request.system.startsWith('Somebody claims'));
  model.seconds = () => model.requests.filter((request) => isSecondSearch(request) || isSecondCheck(request));
  return model;
}

/** Time passes only when something sleeps, at once, unless `hold` is set: then sleepers wait for `advance`. */
export function fakeClock(start = Date.parse('2026-03-02T12:00:00Z')) {
  const clock = {
    time: start,
    hold: false,
    slept: [],
    sleepers: [],
    now: () => clock.time,
    sleep(ms, signal) {
      clock.slept.push(ms);
      return new Promise((resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('woken')));
        if (clock.hold) clock.sleepers.push({ at: clock.time + ms, resolve });
        else {
          clock.time += ms;
          setImmediate(resolve);
        }
      });
    },
    advance(ms) {
      clock.time += ms;
      clock.sleepers = clock.sleepers.filter((sleeper) => sleeper.at > clock.time || void sleeper.resolve());
    },
  };
  return clock;
}

export async function until(condition, what = 'the condition') {
  for (let tries = 0; tries < 2000; tries++) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`Waited too long for ${what}`);
}
