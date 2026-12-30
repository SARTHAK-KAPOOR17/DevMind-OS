import assert from 'assert';
import childProcess, { execFileSync } from 'child_process';
import fs from 'fs';
import { syncBuiltinESMExports } from 'module';
import path from 'path';
import { DAY, NOW, base, commit, finish, folder, git, hub, logged, names, publish, source, temporary, test, usual } from './bugRiskHub.js';

const { removeUnused, settleBackground, withHistory } = await import('../bugRisk/liveHistory.js');

const history = (name, more = {}) => withHistory('me', name, { base, folder, ...more }, async ({ directory, since }) => ({ directory, since, head: git(directory, ['rev-parse', 'HEAD']) }));
const headOf = (repository, branch = 'main') => git(repository, ['rev-parse', branch]);
const stored = () => (fs.existsSync(folder) ? fs.readdirSync(folder).sort() : []);
/** The header a Git was given through its environment, as [key, value]. */
const headerOf = ({ options: { env } }) => {
  const index = Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_, at) => at).find((at) => /extraHeader/i.test(env[`GIT_CONFIG_KEY_${at}`]));
  return index === undefined ? undefined : [env[`GIT_CONFIG_KEY_${index}`], env[`GIT_CONFIG_VALUE_${index}`]];
};

/** Watches every Git the history code starts. `change` may alter the arguments before it does. */
async function watching(run, change = (args) => args) {
  const real = childProcess.spawn;
  const calls = [];
  childProcess.spawn = (file, args, options) => {
    calls.push({ file, args, options });
    return real(file, change(args, options), options);
  };
  syncBuiltinESMExports();
  try {
    await run();
  } finally {
    childProcess.spawn = real;
    syncBuiltinESMExports();
  }
  return calls;
}
const verbs = (calls) => calls.map(({ args }) => args.find((arg) => ['clone', 'fetch', 'ls-remote'].includes(arg))).filter(Boolean);

console.log('Histories');
const app = publish('app', usual());
await test('the first download takes the recent history and no file contents', async () => {
  const result = await history('app');
  assert.strictEqual(result.head, headOf(app));
  assert.ok(Math.abs(result.since - (NOW - 760 * DAY)) < DAY, 'since');
  assert.deepStrictEqual(stored(), ['me_app.git']);
  assert.ok(Number(git(result.directory, ['rev-list', '--count', 'HEAD'])) === 50, 'older commits are left behind');
  assert.match(git(result.directory, ['rev-list', '--objects', '--missing=print', 'HEAD']), /^\?/m);
});
await test('with nothing new, GitHub is only asked', async () => {
  const calls = await watching(() => history('app'));
  assert.deepStrictEqual(verbs(calls), ['ls-remote']);
  for (const { args, options } of calls) assert.ok(options.cwd === undefined && !args.includes('-C'), args.join(' '));
});
await test('new commits are fetched into the same clone', async () => {
  commit(app, [{ age: 2, files: { [names[1]]: source(90) } }]);
  let result;
  const calls = await watching(async () => (result = await history('app')));
  assert.deepStrictEqual(verbs(calls), ['ls-remote', 'fetch']);
  assert.strictEqual(result.head, headOf(app));
});
await test('a force-push is followed', async () => {
  commit(app, [{ age: 1, message: 'Rewritten', files: { [names[2]]: source(91) } }], { from: git(app, ['rev-parse', 'main~3']) });
  assert.strictEqual((await history('app')).head, headOf(app));
});
await test('a renamed default branch leads to a new clone', async () => {
  git(app, ['branch', '-m', 'main', 'trunk']);
  git(app, ['symbolic-ref', 'HEAD', 'refs/heads/trunk']);
  const result = await history('app');
  assert.strictEqual(git(result.directory, ['symbolic-ref', 'HEAD']), 'refs/heads/trunk');
  git(app, ['branch', '-m', 'trunk', 'main']);
  git(app, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
});
await test('a damaged clone is cloned again, without looking for another repository around it', async () => {
  // The histories of the app lie inside its own checkout, which Git would find from a broken one.
  git(temporary, ['init', '-q']);
  for (const damage of ['HEAD', 'objects']) {
    const { directory } = await history('app');
    fs.rmSync(path.join(directory, damage), { recursive: true, force: true });
    assert.strictEqual((await history('app')).head, headOf(app), damage);
  }
  fs.rmSync(path.join(temporary, '.git'), { recursive: true, force: true });
});
await test('nothing recent is not enough history, not an error', async () => {
  publish('quiet', [{ age: 1500, files: { 'a.js': source(1) } }, { age: 1400, files: { 'a.js': source(2) } }]);
  assert.deepStrictEqual(await history('quiet'), { isShort: true });
  assert.deepStrictEqual(stored(), ['me_app.git']);
});
await test('a young repository is known from its first commit', async () => {
  publish('young', [{ age: 40, files: { 'a.js': source(1) } }, { age: 30, files: { 'a.js': source(2) } }]);
  assert.ok(Math.abs((await history('young')).since - (NOW - 40 * DAY)) < 2000);
});
await test('an unreachable repository is an error and leaves nothing', async () => {
  const before = stored();
  await assert.rejects(history('gone'), /fatal/);
  await assert.rejects(history('..'), /not a repository/);
  await assert.rejects(withHistory('me/x', 'app', { base, folder }, () => {}), /not a repository/);
  assert.deepStrictEqual(stored(), before);
});
await test('a broken download does not count as a history', async () => {
  publish('broken', usual());
  await assert.rejects(
    watching(() => history('broken'), (args) => (args.includes('clone') ? [...args.slice(0, -2), `${base}/me/none.git`, args.at(-1)] : args))
  );
  assert.ok(!stored().some((name) => name.startsWith('me_broken')));
});
await test('the token is only in the environment, and only after a try without it', async () => {
  publish('private', usual());
  const token = 'ghp_secretsecretsecret';
  const encoded = Buffer.from(`x-access-token:${token}`).toString('base64');
  // Without the token the repository "does not exist", as a private one on GitHub.
  const calls = await watching(
    () => history('private', { token }),
    (args, options) => (args.includes('ls-remote') && !headerOf({ options }) ? args.map((arg) => arg.replace('private.git', 'hidden.git')) : args)
  );
  assert.deepStrictEqual(verbs(calls), ['ls-remote', 'ls-remote', 'clone']);
  assert.strictEqual(headerOf(calls[0]), undefined);
  assert.deepStrictEqual(headerOf(calls[2]), [`http.${base}/.extraHeader`, `Authorization: Basic ${encoded}`]);
  const error = await history('gone', { token }).catch((reason) => reason);
  const seen = [JSON.stringify(calls.map((call) => call.args)), fs.readFileSync(path.join(folder, 'me_private.git', 'config'), 'utf8'), error.message, ...logged].join('\n');
  assert.ok(!seen.includes(token) && !seen.includes(encoded));
});
await test('one job at a time for each repository', async () => {
  const order = [];
  const use = async () => {
    order.push('in');
    await new Promise((resolve) => setTimeout(resolve, 100));
    order.push('out');
  };
  await Promise.all([1, 2, 3].map(() => withHistory('me', 'app', { base, folder }, use)));
  assert.deepStrictEqual(order, ['in', 'out', 'in', 'out', 'in', 'out']);
});
await test('histories unused for a month are removed', async () => {
  const unused = path.join(folder, 'me_young.git');
  const past = new Date(NOW - 31 * DAY);
  fs.utimesSync(unused, past, past);
  await removeUnused(folder, NOW);
  assert.ok(!fs.existsSync(unused) && fs.existsSync(path.join(folder, 'me_app.git')));
});

await test('empty and one-commit repositories are too little history, not errors', async () => {
  publish('empty');
  assert.deepStrictEqual(await history('empty'), { isShort: true });
  publish('single', [{ age: 3, files: { 'a.js': source(1) } }]);
  assert.ok(Math.abs((await history('single')).since - (NOW - 3 * DAY)) < 2000);
  publish('ancient', [{ age: 2000, files: { 'a.js': source(1) } }]);
  assert.deepStrictEqual(await history('ancient'), { isShort: true });
});
await test('a download that takes too long is stopped and leaves nothing', async () => {
  publish('slow', usual());
  await assert.rejects(history('slow', { cloneLimit: 1 }), /took longer/);
  assert.ok(!stored().some((name) => name.startsWith('me_slow')));
});
await test('a history with many packs is cloned again behind the answer', async () => {
  const packed = publish('packed', usual());
  const { directory } = await history('packed');
  for (const number of [1, 2]) {
    commit(packed, [{ age: 3 - number, files: { [names[1]]: source(number) } }]);
    await history('packed', { maxPacks: 2 });
  }
  const packs = () => fs.readdirSync(path.join(directory, 'objects', 'pack')).filter((name) => name.endsWith('.pack')).length;
  await settleBackground();
  assert.ok(packs() <= 1, `${packs()} packs`);
  assert.strictEqual(git(directory, ['rev-parse', 'HEAD']), headOf(packed));
  assert.ok(!stored().some((name) => name.includes('.tmp-')));
});
await test('when space runs out, the histories unused the longest go, but not one in use', async () => {
  const room = path.join(temporary, 'room');
  const make = (name, age) => {
    fs.mkdirSync(path.join(room, name), { recursive: true });
    fs.writeFileSync(path.join(room, name, 'pack'), 'x'.repeat(1000));
    const time = new Date(NOW - age * DAY);
    fs.utimesSync(path.join(room, name), time, time);
  };
  [['me_a.git', 3], ['me_b.git', 2], ['me_c.git', 1]].forEach(([name, age]) => make(name, age));
  await removeUnused(room, NOW, 2500);
  assert.deepStrictEqual(fs.readdirSync(room).sort(), ['me_b.git', 'me_c.git']);
  let release;
  const reading = withHistory('me', 'app', { base, folder }, () => new Promise((resolve) => (release = resolve)));
  while (!release) await new Promise((resolve) => setTimeout(resolve, 20));
  await removeUnused(folder, NOW, 0);
  assert.deepStrictEqual(stored(), ['me_app.git']);
  release();
  await reading;
});

console.log('Windows');
if (process.platform !== 'win32') console.log('  skipped: only Windows looks for programs in the working directory');
else {
  await test('a git.exe planted in a repository is not started', () => {
    const planted = path.join(temporary, 'planted');
    fs.mkdirSync(planted);
    fs.copyFileSync(path.join(process.env.SystemRoot, 'System32', 'whoami.exe'), path.join(planted, 'git.exe'));
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== 'nodefaultcurrentdirectoryinexepath'));
    /** What `git --version` says for each way the app starts Git with a working directory, in a fresh process. */
    const ask = (setUp) => {
      const script = `
        const { exec, execFileSync } = await import('child_process');
        ${setUp}
        const { simpleGit } = await import(${JSON.stringify(import.meta.resolve('simple-git'))});
        const cwd = ${JSON.stringify(planted)};
        const said = async (run) => { try { return String(await run()); } catch { return 'something else'; } };
        const answers = [
          await said(() => execFileSync('git', ['--version'], { cwd, stdio: 'pipe' })),
          await said(() => new Promise((resolve, reject) => exec('git --version', { cwd }, (error, out) => (error ? reject(error) : resolve(out))))),
          await said(async () => (await simpleGit({ baseDir: cwd }).raw(['--version']))),
        ];
        console.log(JSON.stringify(answers.map((answer) => answer.startsWith('git version'))));`;
      return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: temporary, env, encoding: 'utf8' }).trim().split('\n').at(-1));
    };
    assert.deepStrictEqual(ask(''), [false, false, false], 'without the setting the planted program is what starts');
    assert.deepStrictEqual(ask(`await import(${JSON.stringify(new URL('../config/env.js', import.meta.url).href)});`), [true, true, true]);
  });
}

await finish();
