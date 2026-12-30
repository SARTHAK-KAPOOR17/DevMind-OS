import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

/**
 * The environment of the Git that talks to GitHub. Whoever runs the server may be signed in on that machine, in a
 * .netrc or an extra header in their Git settings. Nobody else may read through that, so Git gets no settings and no
 * home folder of the machine. Only what it needs to reach the network at all is carried over.
 */
const NETWORK_SETTINGS = /^http\.(?:sslbackend|sslcainfo|sslcapath|schannelcheckrevoke|schannelusesslcainfo|proxy|proxyauthmethod)$/i;
/** Tracing would print the headers; the others would let Git ask, sign in or look somewhere else. */
const REMOVED = /^(?:GIT_TRACE.*|GIT_CURL_VERBOSE|GIT_ASKPASS|SSH_ASKPASS|GIT_DIR|GIT_WORK_TREE|GIT_CONFIG.*)$/i;

let network;
let home;

const settingsOf = (scope) =>
  new Promise((resolve) => {
    execFile('git', ['config', scope, '--includes', '-z', '--list'], { windowsHide: true }, (error, output) => resolve(error ? [] : output.split('\0')));
  });

async function readNetworkSettings() {
  const listed = [...(await settingsOf('--system')), ...(await settingsOf('--global'))];
  return listed.map((entry) => entry.split('\n')).filter(([key, value]) => value !== undefined && NETWORK_SETTINGS.test(key));
}

/** A folder with nothing in it but an empty settings file. */
function emptyHome() {
  if (!home || !fs.existsSync(path.join(home, 'gitconfig'))) {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'devmind-git-'));
    fs.writeFileSync(path.join(home, 'gitconfig'), '');
  }
  return home;
}

/** The token travels in environment variables, so it is in no argument, no file of the clone and no message. */
export async function gitEnvironment(base, token) {
  const settings = [...(await (network ??= readNetworkSettings()))];
  if (token) settings.push([`http.${base}/.extraHeader`, `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`]);

  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !REMOVED.test(name)));
  const empty = emptyHome();
  Object.assign(env, {
    HOME: empty,
    USERPROFILE: empty,
    XDG_CONFIG_HOME: empty,
    GIT_CONFIG_GLOBAL: path.join(empty, 'gitconfig'),
    GIT_CONFIG_SYSTEM: path.join(empty, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GIT_NO_LAZY_FETCH: '1',
    GIT_CONFIG_COUNT: String(settings.length),
  });
  settings.forEach(([key, value], index) => Object.assign(env, { [`GIT_CONFIG_KEY_${index}`]: key, [`GIT_CONFIG_VALUE_${index}`]: value }));
  return env;
}
