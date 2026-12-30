import { Link } from 'react-router-dom';
import { ChevronDown } from 'lucide-react';
import { simulatorLink } from '../../utils/format';
import { FilePath, TEXT_LINK } from '../overview/shared';

const Code = ({ text, start }) => (
  <div className="max-h-96 overflow-auto border-t border-white/10 py-2 font-mono text-[11px] leading-5" tabIndex={0} role="region" aria-label="Code">
    {text.split('\n').map((line, index) => (
      <div key={index} className="flex min-w-max">
        <span aria-hidden="true" className="w-12 shrink-0 select-none pr-3 text-right text-slate-500">
          {start + index}
        </span>
        <span className="whitespace-pre pr-4 text-slate-200">{line || ' '}</span>
      </div>
    ))}
  </div>
);

/** The places an answer comes from. `openNumbers` holds the ones whose code is shown. */
export const SourceList = ({ sources, idOf, openNumbers, onToggle }) => (
  <ol className="space-y-2">
    {sources.map((source) => {
      const isOpen = openNumbers.has(source.number);
      return (
        <li key={source.number} id={idOf(source.number)} className="scroll-mt-20 overflow-hidden rounded-xl border border-white/10 bg-void-950">
          <button
            type="button"
            aria-expanded={isOpen}
            onClick={() => onToggle(source.number)}
            className="flex w-full items-center gap-3 px-3 py-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-cyber-cyan"
          >
            <span className="shrink-0 rounded bg-cyber-cyan/15 px-1.5 font-mono text-[11px] font-semibold text-cyber-cyan">{source.number}</span>
            <span className="min-w-0 flex-1">
              <FilePath className="text-slate-100">
                {source.file}:{source.start}
              </FilePath>
              {source.name && <FilePath className="block text-slate-400">{source.name}</FilePath>}
              {source.link && <span className="block text-xs text-slate-400 [overflow-wrap:anywhere]">Found through the code: {source.link}</span>}
            </span>
            <ChevronDown aria-hidden="true" className={`h-4 w-4 shrink-0 text-slate-400 ${isOpen ? 'rotate-180' : ''}`} />
          </button>
          {isOpen && (
            <>
              <Code text={source.text} start={source.start} />
              <div className="border-t border-white/10 px-3 py-2 text-xs">
                <Link to={simulatorLink(source.file)} className={TEXT_LINK}>
                  See what depends on this file
                </Link>
              </div>
            </>
          )}
        </li>
      );
    })}
  </ol>
);
