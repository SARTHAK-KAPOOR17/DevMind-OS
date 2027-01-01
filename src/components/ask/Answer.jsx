import { useId, useState } from 'react';
import { Panel } from '../overview/shared';
import { AnswerText } from './AnswerText';
import { Report } from './Report';
import { SourceList } from './SourceList';

const headingOf = ({ kind, answer, answerable, sources }) => {
  if (kind === 'change') return sources.length ? 'Where the explanation comes from' : null;
  if (answer && answerable) return 'Where this comes from';
  if (!sources.length) return null;
  return answer ? 'The closest places' : 'Best matching places';
};

export const Answer = ({ result, onAsk }) => (result.kind === 'chat' ? <Reply result={result} /> : <CodeAnswer result={result} onAsk={onAsk} />);

const Reply = ({ result }) => (
  <Panel>
    <h2 className="text-base font-semibold text-white [overflow-wrap:anywhere]">{result.question}</h2>
    <p className="mt-3 text-sm leading-relaxed text-slate-200 [overflow-wrap:anywhere]">{result.answer}</p>
  </Panel>
);

const CodeAnswer = ({ result, onAsk }) => {
  const id = useId();
  const [openNumbers, setOpenNumbers] = useState(() => new Set(result.answer ? [] : [result.sources[0]?.number]));
  const idOf = (number) => `${id}-source-${number}`;
  const heading = headingOf(result);

  const toggle = (number) =>
    setOpenNumbers((current) => {
      const next = new Set(current);
      if (!next.delete(number)) next.add(number);
      return next;
    });

  const showSource = (number) => {
    setOpenNumbers((current) => new Set(current).add(number));
    requestAnimationFrame(() => {
      const item = document.getElementById(idOf(number));
      item?.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'nearest' });
      item?.querySelector('button')?.focus({ preventScroll: true });
    });
  };

  return (
    <Panel>
      <h2 className="text-base font-semibold text-white [overflow-wrap:anywhere]">{result.question}</h2>
      {result.understoodAs && <p className="mt-1 text-xs text-slate-400 [overflow-wrap:anywhere]">Understood as: {result.understoodAs}</p>}
      {result.notice && <p className="mt-2 text-sm text-amber-300">{result.notice}</p>}
      {result.answer && (
        <div className="mt-3">
          <AnswerText text={result.answer} onCite={showSource} />
        </div>
      )}
      {result.choices?.length > 0 && (
        <ul className="mt-3 flex flex-wrap gap-2" aria-label="Choose one">
          {result.choices.map((choice) => (
            <li key={choice.question} className="min-w-0">
              <button type="button" onClick={() => onAsk(choice.question)} className="rounded-xl border border-white/15 px-3 py-1.5 text-left font-mono text-xs text-slate-200 outline-none [overflow-wrap:anywhere] hover:border-white/30 hover:text-white focus-visible:ring-2 focus-visible:ring-cyber-cyan">
                {choice.label}
              </button>
            </li>
          ))}
        </ul>
      )}
      {!result.answer && !result.report && result.sources.length === 0 && <p className="mt-2 text-sm text-slate-300">Nothing in this project matches these words. Try other words, or the name of a file or function.</p>}
      {!result.answer && result.sources.length > 0 && result.missing.length > 0 && (
        <p className="mt-2 text-sm text-slate-300">
          This project never mentions {result.missing.map((word) => `“${word}”`).join(', ')}, so these places may not be what you are looking for.
        </p>
      )}
      {result.reading && (
        <p className="mt-3 text-xs leading-relaxed text-slate-400">
          DevMind is still getting to know this project ({Math.floor((100 * result.reading.done) / result.reading.total)}% done), so this answer may miss something. Ask again later for a fuller one.
        </p>
      )}
      {result.kind === 'change' && result.report && <Report sections={result.report} />}
      {heading && (
        <>
          <h3 className="mb-2 mt-5 text-xs font-medium text-slate-400">{heading}</h3>
          <SourceList sources={result.sources} idOf={idOf} openNumbers={openNumbers} onToggle={toggle} />
        </>
      )}
      {result.kind !== 'change' && result.report && <Report sections={result.report} />}
    </Panel>
  );
};
