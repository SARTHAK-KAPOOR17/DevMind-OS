import { useEffect, useRef, useState } from 'react';
import { API_BASE_URL } from '../config/apiConfig';
import { serverFetch } from '../services/server';
import { useRepositoryContext } from '../context/RepositoryContext';
import { Answer } from '../components/ask/Answer';
import { PRIMARY, Panel, SECONDARY, Switch } from '../components/overview/shared';

const REPORT = 'Explain everything about this project';
const SAMPLE_QUESTIONS = [REPORT, 'What happens when someone places an order?', 'What happens if I delete orderService.ts?', 'How is the delivery price worked out?', 'How do we check that a user is signed in?'];
const QUESTIONS = [REPORT, 'How do I run this project?', 'How does signing in work?', 'Where is the data stored?', 'How are errors handled?'];
const MODES = [
  { id: 'answer', label: 'AI answer' },
  { id: 'search', label: 'Search only' },
];

/** The choice is kept per project, because sending its code to an AI model is a decision about that project. */
const storageKey = (project) => `devmind.ask.mode:${project}`;
const readMode = (project) => {
  try {
    return localStorage.getItem(storageKey(project));
  } catch {
    return null;
  }
};

/** What a follow-up can refer to. */
const isAboutCode = ({ kind }) => kind === 'question' || kind === 'change';

/** The last two answered questions, oldest first, so that "and where is it called?" can be understood. */
const historyOf = (results) =>
  results
    .filter((result) => result.answer && isAboutCode(result))
    .slice(0, 2)
    .reverse()
    .map(({ question, understoodAs, answer }) => ({ question: understoodAs ?? question, answer: answer.slice(0, 4000) }));

const request = async (options) => {
  const response = await serverFetch(`${API_BASE_URL}/ask`, { credentials: 'include', ...options }).catch(() => {
    throw new Error('The DevMind OS server is not answering. Check that it is running, then try again.');
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok || !json.success) throw new Error(json.errors?.[0]?.message || json.message || `The server answered with status ${response.status}.`);
  return json.data;
};

export const AskPage = () => {
  const { currentRepo } = useRepositoryContext();
  const projectKey = currentRepo ? `${currentRepo.historyId}:${currentRepo.scannedAt}` : '';
  // Another project starts with an empty page.
  return <AskProject key={projectKey} />;
};

const AskProject = () => {
  const [status, setStatus] = useState(null);
  const [mode, setMode] = useState(null);
  const [question, setQuestion] = useState('');
  const [waitingFor, setWaitingFor] = useState(null);
  const [needsChoice, setNeedsChoice] = useState(null);
  const [failure, setFailure] = useState(null);
  const [results, setResults] = useState([]);
  const [attempt, setAttempt] = useState(0);
  const inputRef = useRef(null);

  useEffect(() => {
    let isCurrent = true;
    request()
      .then((data) => {
        if (!isCurrent) return;
        setFailure(null);
        setStatus(data);
        setMode(!data.canWrite ? 'search' : (readMode(data.project) ?? (data.isSample ? 'answer' : null)));
      })
      .catch((error) => isCurrent && setFailure(error.message));
    return () => {
      isCurrent = false;
    };
  }, [attempt]);

  const chooseMode = (next) => {
    setMode(next);
    setNeedsChoice(null);
    try {
      localStorage.setItem(storageKey(status.project), next);
    } catch {
      // Without storage the choice lasts until the page is left.
    }
  };

  const ask = async (text, how = mode) => {
    const asked = text.trim();
    if (!asked || waitingFor) return;
    setFailure(null);
    setNeedsChoice(null);
    setWaitingFor(asked);
    try {
      // Before the choice only this server looks at the message. It answers small talk without one.
      const result = await request({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question: asked, write: how === 'answer', history: historyOf(results) }) });
      if (!how && result.kind !== 'chat') {
        setNeedsChoice(asked);
        return;
      }
      setResults((current) => [{ ...result, id: Date.now() }, ...current]);
      setQuestion('');
    } catch (error) {
      setFailure(error.message);
    } finally {
      setWaitingFor(null);
      inputRef.current?.focus();
    }
  };

  const choose = (next) => {
    const asked = needsChoice;
    chooseMode(next);
    ask(asked, next);
  };

  const examples = status?.isSample ? SAMPLE_QUESTIONS : QUESTIONS;

  return (
    <div className="mx-auto max-w-4xl select-text space-y-6 px-4 py-6 font-sans">
      <header className="max-w-3xl">
        <h1 className="text-3xl font-semibold tracking-tight text-white [overflow-wrap:anywhere]">Ask about {status?.project ?? 'this project'}</h1>
        <p className="mt-2 text-sm leading-relaxed text-slate-300">Ask in your own words. Every answer names the files and lines it comes from, so you can check it.</p>
      </header>

      <Panel>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            ask(question);
          }}
        >
          <label htmlFor="ask-question" className="text-sm font-medium text-white">
            Your question
          </label>
          <div className="mt-2 flex flex-col gap-3 sm:flex-row">
            <input
              id="ask-question"
              ref={inputRef}
              value={question}
              onChange={(event) => setQuestion(event.target.value)}
              maxLength={500}
              autoComplete="off"
              placeholder={mode === 'answer' && results.some((result) => result.answer && isAboutCode(result)) ? 'Ask a follow-up or something new' : examples[1]}
              className="min-w-0 flex-1 rounded-xl border border-white/15 bg-void-950 px-4 py-2.5 text-sm text-white placeholder:text-slate-500 outline-none focus-visible:ring-2 focus-visible:ring-cyber-cyan"
            />
            <button type="submit" disabled={!status || Boolean(waitingFor) || question.trim().length < 2} className={`${PRIMARY} justify-center disabled:cursor-not-allowed disabled:opacity-50`}>
              {waitingFor ? 'Looking…' : 'Ask'}
            </button>
          </div>
        </form>

        {results.every((result) => result.kind === 'chat') && !needsChoice && (
          <ul className="mt-4 flex flex-wrap gap-2" aria-label="Example questions">
            {examples.map((example) => (
              <li key={example}>
                <button type="button" disabled={!status || Boolean(waitingFor)} onClick={() => ask(example)} className="rounded-full border border-white/15 px-3 py-1.5 text-left text-xs text-slate-300 outline-none hover:border-white/30 hover:text-white focus-visible:ring-2 focus-visible:ring-cyber-cyan disabled:opacity-50">
                  {example}
                </button>
              </li>
            ))}
          </ul>
        )}

        {status?.canWrite && mode && (
          <div className="mt-4 flex flex-col items-start gap-3 border-t border-white/10 pt-4 sm:flex-row sm:items-center">
            <Switch label="Kind of answer" options={MODES} value={mode} onChange={chooseMode} />
            <p className="text-xs leading-relaxed text-slate-400">
              {mode === 'answer' ? 'Your question and the code of this project are sent to Google Gemini. Passwords and keys found in the code are hidden first.' : 'Your code stays on this server. You get the matching places, without a written answer.'}
            </p>
          </div>
        )}
        {status && !status.canWrite && <p className="mt-4 text-xs text-slate-400">No AI model is set up on this server, so you get the matching places in the code.</p>}
      </Panel>

      {needsChoice && (
        <Panel className="border-cyber-cyan/30">
          <h2 className="text-base font-semibold text-white">May the code of this project be sent to Google Gemini?</h2>
          <p className="mt-2 max-w-2xl text-sm leading-relaxed text-slate-300">
            To find code by its meaning, DevMind sends the code of {status.project} to Gemini once, and then only what changes. To write an answer, it sends your question and the best matching pieces. Passwords and keys it recognises are hidden first. On Google&apos;s free tier, Google may use what it receives to improve its products. You can change this later.
          </p>
          <div className="mt-4 flex flex-wrap gap-3">
            <button type="button" className={PRIMARY} onClick={() => choose('answer')}>
              Allow for this project
            </button>
            <button type="button" className={SECONDARY} onClick={() => choose('search')}>
              Search only
            </button>
          </div>
        </Panel>
      )}

      <div aria-live="polite" className="space-y-6">
        {failure && (
          <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/40 bg-void-900 p-4 text-sm text-amber-300">
            <p>{failure}</p>
            {!status && (
              <button type="button" className={SECONDARY} onClick={() => setAttempt((count) => count + 1)}>
                Try again
              </button>
            )}
          </div>
        )}
        {waitingFor && <p className="text-sm text-slate-300">Reading the code to answer “{waitingFor}”…</p>}
        {results.map((result) => (
          <Answer key={result.id} result={result} onAsk={ask} />
        ))}
      </div>
    </div>
  );
};
