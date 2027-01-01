import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { API_BASE_URL } from '../../config/apiConfig';
import { serverFetch } from '../../services/server';
import { plural, simulatorLink, timeAgo } from '../../utils/format';
import { FilePath, Panel, PanelTitle, TEXT_LINK } from './shared';

const SOON = 3000;
const LATER = 5 * 60 * 1000;

const NOTES = {
  sample: 'The sample project has a made-up history, so there is nothing to rank. Connect your own repository to see this.',
  preparing: 'Reading the history of this repository. The first time can take a few minutes.',
  needs_scan: 'The files of this project are no longer on the server. Scan it again to see this list.',
  other_project: 'Another project has been opened in the meantime. Reload the page to see it.',
  not_enough_history: 'There is not enough history to rank files yet. It takes six months with 30 commits, 20 source files and 5 bug fixes.',
  unavailable: 'GitHub could not be reached, or this repository can no longer be read. It is tried again in a few minutes.',
  failed: 'This list could not be loaded. It is tried again in a few minutes.',
};

/** Asks again soon while the server is working, otherwise now and then, and only while the page is looked at. */
function useBugRisk({ isSample, fullName, scannedAt }) {
  const [data, setData] = useState(isSample ? { state: 'sample' } : null);
  useEffect(() => {
    if (isSample) return;
    const controller = new AbortController();
    let timer;
    let due = 0;
    let isAsking = false;
    const ask = async () => {
      clearTimeout(timer);
      if (document.hidden || isAsking) return;
      isAsking = true;
      let wait = LATER;
      try {
        const response = await serverFetch(`${API_BASE_URL}/bug-risk`, { credentials: 'include', signal: controller.signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const { data: next } = await response.json();
        // Another tab may have opened another project, or scanned this one again.
        if (next.fullName !== fullName || next.scannedAt !== scannedAt) setData((previous) => previous ?? { state: 'other_project' });
        else {
          setData(next);
          if (next.state === 'preparing' || next.isChecking) wait = SOON;
        }
      } catch {
        if (controller.signal.aborted) return;
        // What was loaded before stays.
        setData((previous) => previous ?? { state: 'failed' });
      }
      isAsking = false;
      due = Date.now() + wait;
      timer = setTimeout(ask, wait);
    };
    const resume = () => {
      if (document.hidden) return;
      clearTimeout(timer);
      timer = setTimeout(ask, Math.max(0, due - Date.now()));
    };
    document.addEventListener('visibilitychange', resume);
    ask();
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', resume);
    };
  }, [isSample, fullName, scannedAt]);
  return data;
}

/** Where the next bug fix is likely, ranked from the history GitHub has now. */
export const BugRisk = ({ isSample, fullName, scannedAt, onRescan }) => {
  const data = useBugRisk({ isSample, fullName, scannedAt });
  const isWaiting = !data || data.state === 'preparing';
  const files = data?.files ?? [];
  return (
    <Panel>
      <PanelTitle
        title="Where the next bug fix is likely"
        note={`Ranked by a model that learned from the history of public projects${files.length > 0 ? ` (version ${data.version})` : ''}. It is an order, not a prediction for a single file.`}
      />
      {data && NOTES[data.state] && <p className="mt-4 max-w-xl text-sm text-slate-300">{NOTES[data.state]}</p>}
      {data?.state === 'needs_scan' && (
        <button type="button" onClick={onRescan} className={`${TEXT_LINK} mt-2 text-sm`}>
          Scan again
        </button>
      )}
      {isWaiting && (
        <div role="status" aria-label="Loading the list" className="mt-4 space-y-3">
          {Array.from({ length: 8 }, (_, index) => (
            <div key={index} className="skeleton-shimmer h-12 rounded-lg" />
          ))}
        </div>
      )}
      {files.length > 0 && (
        <ol className="mt-4 divide-y divide-white/10 border-t border-white/10">
          {files.map((file, index) => (
            <li key={file.path} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 py-3">
              <div className="flex min-w-0 flex-[1_1_14rem] gap-3">
                <span className="w-4 shrink-0 text-right text-xs font-semibold tabular-nums text-slate-300">{index + 1}.</span>
                <div className="min-w-0">
                  <FilePath className="block text-[12px] text-slate-100">{file.path}</FilePath>
                  <p className="mt-1 text-xs leading-relaxed text-slate-400 first-letter:uppercase">{file.reasons.join(' · ') || 'No single count stands out for this file'}</p>
                </div>
              </div>
              <Link to={simulatorLink(file.path)} aria-label={`Simulate a change in ${file.path}`} className={`${TEXT_LINK} text-xs`}>
                Simulate a change
              </Link>
            </li>
          ))}
        </ol>
      )}
      {data?.checkedAt && (
        <div className="mt-4 space-y-1 text-xs leading-relaxed text-slate-400">
          <p className="[overflow-wrap:anywhere]">
            Checked {timeAgo(data.checkedAt)}.
            {data.latestCommit && ` Latest commit ${data.latestCommit.hash}, ${timeAgo(data.latestCommit.date)}: ${data.latestCommit.message}`}
          </p>
          {data.checkFailed && <p className="text-amber-300">The last check failed, so this may be out of date.</p>}
          {data.newCommits > 0 && (
            <p>
              {plural(data.newCommits, 'commit')} on GitHub {data.newCommits === 1 ? 'is' : 'are'} newer than this scan.{' '}
              <button type="button" onClick={onRescan} className={TEXT_LINK}>
                Scan again
              </button>{' '}
              to include {data.newCommits === 1 ? 'it' : 'them'}.
            </p>
          )}
        </div>
      )}
    </Panel>
  );
};
