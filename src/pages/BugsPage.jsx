import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { BugCard } from '../components/bugs/BugCard';
import { PRIMARY, Panel, SECONDARY, Switch, TEXT_LINK } from '../components/overview/shared';
import { API_BASE_URL, BACKEND_URL } from '../config/apiConfig';
import { useAuth } from '../context/AuthContext';
import { useRepositoryContext } from '../context/RepositoryContext';
import { serverFetch } from '../services/server';
import { socketService } from '../services/socket';

const SEVERITIES = ['critical', 'serious', 'minor'];
const WORKING = ['preparing', 'running', 'paused'];
/** In case events do not arrive. */
const LOOK_AGAIN = 20_000;
const ON_OFF = [
  { id: 'on', label: 'On' },
  { id: 'off', label: 'Off' },
];

const request = async (path = '', body) => {
  const options = body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {};
  const response = await serverFetch(`${API_BASE_URL}/bugs${path}`, { credentials: 'include', ...options }).catch(() => {
    throw new Error('The DevMind OS server is not answering. Check that it is running, then try again.');
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok || !json.success) {
    const message = json.errors?.[0]?.message || json.message || `The server answered with status ${response.status}.`;
    throw Object.assign(new Error(message), { status: response.status });
  }
  return json.data;
};

const merge = (known, found) =>
  [...new Map([...known, ...found].map((bug) => [bug.id, bug])).values()].sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));

/** What the server knows, over HTTP first and after every reconnect; live events only add to it. */
function useBugs() {
  const { user } = useAuth();
  const [data, setData] = useState(null);
  const [failure, setFailure] = useState(null);
  const [announcement, setAnnouncement] = useState('');
  const [notice, setNotice] = useState(null);
  const latest = useRef(0);
  const projectId = useRef(null);

  const show = useCallback((next) => {
    projectId.current = next.project.id;
    setFailure(null);
    setData(next);
  }, []);

  const load = useCallback(async () => {
    const run = ++latest.current;
    try {
      let next = await request();
      // The short sign-in can have run out while the longer one still holds.
      if (next.state === 'signed_out' && user) {
        await serverFetch(`${BACKEND_URL}/auth/me`, { credentials: 'include' });
        next = await request();
      }
      if (run === latest.current) show(next);
    } catch (error) {
      if (run === latest.current) setFailure(error.message);
    }
  }, [user, show]);

  const send = useCallback(
    async (path, body) => {
      const run = ++latest.current;
      try {
        setNotice(null);
        const next = await request(path, { projectId: projectId.current, ...body });
        if (run === latest.current) show(next);
      } catch (error) {
        // The choice was made about a project that is no longer the open one.
        if (error.status !== 409) setFailure(error.message);
        else {
          await load();
          setNotice(`${error.message} This page now shows the open project.`);
        }
      }
    },
    [show, load]
  );

  useEffect(() => {
    load();
  }, [load]);

  // Without the search there is nothing to hear about, and an open connection keeps a small server awake.
  const isHere = Boolean(data) && data.state !== 'not_here';
  useEffect(() => {
    if (!isHere) return undefined;
    const socket = socketService.connect();
    const about = (handle) => (event) => event.projectId === projectId.current && handle(event);
    const onProgress = about(({ progress }) => setData((current) => current && { ...current, progress }));
    const onFound = about(({ bugs }) => {
      setData((current) => {
        if (!current) return current;
        const hidden = new Set(current.hidden.map((bug) => bug.id));
        return { ...current, bugs: merge(current.bugs, bugs.filter((bug) => !hidden.has(bug.id))) };
      });
      setAnnouncement(bugs.map((bug) => `Possible bug: ${bug.title}, in ${bug.file}.`).join(' '));
    });
    const onState = about(() => load());
    let renewed = false;
    const onReady = ({ signedIn }) => {
      if (!signedIn && user && !renewed) {
        renewed = true;
        socketService.renew();
      } else load();
    };
    socket.on('bugs:progress', onProgress);
    socket.on('bugs:found', onFound);
    socket.on('bugs:state', onState);
    socket.on('live:ready', onReady);
    // A socket that was opened before the sign-in belongs to nobody yet.
    if (socket.connected && user) socket.disconnect().connect();
    return () => {
      socket.off('bugs:progress', onProgress);
      socket.off('bugs:found', onFound);
      socket.off('bugs:state', onState);
      socket.off('live:ready', onReady);
    };
  }, [isHere, load, user]);

  const isWorking = WORKING.includes(data?.state);
  useEffect(() => {
    if (!isWorking) return undefined;
    const timer = setInterval(load, LOOK_AGAIN);
    return () => clearInterval(timer);
  }, [isWorking, load]);

  return { data, failure, notice, announcement, load, send };
}

export const BugsPage = () => {
  const { currentRepo } = useRepositoryContext();
  const { user } = useAuth();
  // Another project or account starts with an empty page.
  return <BugsOfProject key={`${user?.id}:${currentRepo?.historyId}:${currentRepo?.scannedAt}`} />;
};

const scope = ({ basis, fileCount }) => `${fileCount} ${basis === 'size' ? 'largest' : 'riskiest'} ${fileCount === 1 ? 'file' : 'files'}`;

const PAUSED = {
  account: 'This account has used its 200 requests to the AI model for today.',
  model: 'The daily limit of one of the AI models is reached.',
};
const ENDED = {
  key: 'The AI model refused the key of this server, so the check ended. Whoever runs the server has to look at GEMINI_API_KEY.',
  busy: 'The AI model kept refusing requests because it is busy, so the check ended early. It is tried again when you open this page later.',
};

const leftOf = ({ progress }) => (progress.deferred ? ` ${progress.deferred} ${progress.deferred === 1 ? 'part is' : 'parts are'} not checked yet; the next check continues with them.` : '');

function statusOf(data) {
  const { state, progress, until, reason, bugs } = data;
  if (ENDED[reason]) return `${ENDED[reason]}${bugs.length ? ` Found so far: ${bugs.length} possible ${bugs.length === 1 ? 'bug' : 'bugs'}.` : ''}${leftOf(data)}`;
  if (state === 'done') return `${resultOf(data)}${leftOf(data)}`;
  if (state === 'preparing') return 'Choosing the files and reading the code around them…';
  if (state === 'running') {
    const { current, checked, total, deferred, again } = progress;
    const planned = total - deferred;
    const now = current
      ? `Searching ${current.file}, part ${current.part} of ${current.of} (${checked + again} of ${planned} parts searched)`
      : again
        ? `Something was found in ${again} of ${planned} parts. A larger AI model now searches them without knowing what it was`
        : `${checked} of ${planned} parts checked`;
    return `${now}. A check can take half an hour.`;
  }
  if (state === 'paused') {
    return `${PAUSED[reason] ?? PAUSED.model} ${progress.checked} of ${progress.total} parts are checked. It goes on by itself on ${new Date(until).toLocaleString()}.`;
  }
  return 'The check did not work this time, so nothing is known about this code. It is tried again when you open this page later.';
}

function resultOf(data) {
  const { progress, notChecked, bugs, hidden } = data;
  if (bugs.length || hidden.length) return `Looked at the ${scope(data)}: ${bugs.length} possible ${bugs.length === 1 ? 'bug' : 'bugs'} to look at.`;
  if (!data.fileCount) return 'No source code was found to check.';
  if (notChecked.length) return `No possible bugs found in the parts that could be checked. Some parts could not be checked.`;
  if (progress.deferred) return 'No possible bugs found in the parts checked so far.';
  return `No possible bugs found in the ${scope(data)}. Other files were not looked at, and this check can miss bugs.`;
}

const BugsOfProject = () => {
  const { data, failure, notice, announcement, load, send } = useBugs();
  const [isBusy, setIsBusy] = useState(false);
  const [showHidden, setShowHidden] = useState(false);

  const act = async (path, body) => {
    setIsBusy(true);
    await send(path, body);
    setIsBusy(false);
  };
  const state = data?.state;
  const isOn = state && !['not_here', 'signed_out', 'sample', 'no_key', 'needs_consent', 'off'].includes(state);

  return (
    <div className="mx-auto max-w-4xl select-text space-y-6 px-4 py-6 font-sans">
      <header className="max-w-3xl">
        <h1 className="text-3xl font-semibold tracking-tight text-white [overflow-wrap:anywhere]">Bugs in {data?.project.fullName ?? 'this project'}</h1>
        <p className="mt-2 text-sm leading-relaxed text-slate-300">
          <span className="mr-2 inline-block rounded-full border border-amber-500/50 px-2.5 py-0.5 text-xs font-semibold text-amber-400">Experimental</span>
          Shows only what AI models of two sizes found independently and a further check confirmed. In a test with 54 real bugs it found 7, and 11 of its 25 reports were wrong or doubtful.
        </p>
      </header>

      <p role="status" className="sr-only">
        {announcement}
      </p>

      {notice && (
        <p role="alert" className="rounded-xl border border-amber-500/40 bg-void-900 p-4 text-sm text-amber-300">
          {notice}
        </p>
      )}

      {failure && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/40 bg-void-900 p-4 text-sm text-amber-300">
          <p>{failure}</p>
          <button type="button" className={SECONDARY} onClick={load}>
            Try again
          </button>
        </div>
      )}
      {!data && !failure && <p className="text-sm text-slate-300">Loading…</p>}

      {state === 'not_here' && (
        <Panel>
          <p className="text-sm text-slate-300">The search for bugs is not switched on for this server.</p>
        </Panel>
      )}
      {state === 'signed_out' && (
        <Panel>
          <p className="text-sm text-slate-300">
            <Link to="/login" className={TEXT_LINK}>
              Sign in
            </Link>{' '}
            and connect a repository to look for bugs in it.
          </p>
        </Panel>
      )}
      {state === 'sample' && (
        <Panel>
          <p className="text-sm text-slate-300">This is the built-in sample. Connect a repository of your own to look for bugs in it.</p>
        </Panel>
      )}
      {state === 'no_key' && (
        <Panel>
          <p className="text-sm text-slate-300">No AI model is set up on this server, so bugs cannot be looked for.</p>
        </Panel>
      )}

      {state === 'needs_consent' && (
        <Panel className="border-cyber-cyan/30">
          <h2 className="text-base font-semibold text-white">May the code of this project be sent to Google Gemini?</h2>
          <p className="mt-2 max-w-2xl text-sm leading-relaxed text-slate-300">
            To look for bugs in {data.project.fullName}, the up to 8 files with the highest bug risk (or the largest, if there is no ranking) are sent to Google Gemini completely, part by part, with related passages from other files of the project.
            Where something is found, the whole file goes to a larger Gemini model, and with what both found also the places elsewhere that use the same names.
            Passwords and keys that DevMind recognises are masked. Files of secret settings, such as .env, are never sent. With the free Gemini plan, Google may use what it receives to improve its products.
          </p>
          <p className="mt-2 max-w-2xl text-sm leading-relaxed text-slate-300">
            It starts again by itself after each new scan, for parts that changed or whose related code changed. One check covers at most 30 parts and an account sends at most 200 requests a day, so large files take several checks. Switching it off
            stops new requests. What was found stays stored until the project is removed, or until a later check replaces it.
          </p>
          <button type="button" disabled={isBusy} className={`${PRIMARY} mt-4 disabled:opacity-50`} onClick={() => act('/consent', { enabled: true })}>
            Allow and look for bugs
          </button>
        </Panel>
      )}

      {state === 'off' && (
        <Panel>
          <p className="text-sm text-slate-300">Looking for bugs is switched off for this project. Nothing is sent.</p>
          <p className="mt-2 text-xs text-slate-400">Switching it on sends code of this project to Google Gemini again, now and after each scan.</p>
          <button type="button" disabled={isBusy} className={`${SECONDARY} mt-4 disabled:opacity-50`} onClick={() => act('/consent', { enabled: true })}>
            Switch on
          </button>
        </Panel>
      )}

      {isOn && (
        <Panel>
          <div className="flex flex-col items-start justify-between gap-3 sm:flex-row sm:items-center">
            <p className="text-sm text-slate-200 [overflow-wrap:anywhere]">{state === 'needs_scan' ? 'The files of this project are no longer on the server. Scan it again to continue.' : statusOf(data)}</p>
            <Switch label="Look for bugs" options={ON_OFF} value="on" onChange={(value) => value === 'off' && act('/consent', { enabled: false })} />
          </div>
          {state === 'running' && data.progress.total > 0 && (
            <progress className="mt-3 h-1.5 w-full" value={data.progress.checked + data.progress.again} max={data.progress.total - data.progress.deferred} aria-label="Parts searched" />
          )}
        </Panel>
      )}

      {data?.notChecked.length > 0 && (
        <Panel className="border-amber-500/30">
          <h2 className="text-sm font-semibold text-amber-300">Not checked</h2>
          <p className="mt-1 text-xs text-slate-400">These parts were too long to be sent, or the AI model gave no usable answer. Nothing is known about them.</p>
          <ul className="mt-2 space-y-1 font-mono text-[11px] text-slate-300 [overflow-wrap:anywhere]">
            {data.notChecked.map((part) => (
              <li key={`${part.file}:${part.part}`}>
                {part.file}, part {part.part} of {part.of}
                {part.name ? ` (${part.name})` : ''}
              </li>
            ))}
          </ul>
        </Panel>
      )}

      {data?.bugs.length > 0 && (
        <ul className="space-y-4" aria-label="Possible bugs">
          {data.bugs.map((bug) => (
            <BugCard key={bug.id} bug={bug} isBusy={isBusy} action="Not a bug" onAction={({ id }) => act('/hide', { id, hidden: true })} />
          ))}
        </ul>
      )}

      {data?.hidden.length > 0 && (
        <section>
          <button type="button" aria-expanded={showHidden} onClick={() => setShowHidden((open) => !open)} className={`${TEXT_LINK} text-xs`}>
            {showHidden ? 'Close the hidden reports' : `Show ${data.hidden.length} hidden`}
          </button>
          {showHidden && (
            <ul className="mt-3 space-y-4 opacity-80" aria-label="Hidden reports">
              {data.hidden.map((bug) => (
                <BugCard key={bug.id} bug={bug} isBusy={isBusy} action="Bring back" onAction={({ id }) => act('/hide', { id, hidden: false })} />
              ))}
            </ul>
          )}
        </section>
      )}
    </div>
  );
};
