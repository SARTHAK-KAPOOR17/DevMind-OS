import { Link } from 'react-router-dom';
import { simulatorLink } from '../../utils/format';
import { FilePath, Panel, TEXT_LINK } from '../overview/shared';

const SEVERITY = {
  critical: { label: 'Critical', tone: 'border-rose-500/50 text-rose-400' },
  serious: { label: 'Serious', tone: 'border-amber-500/50 text-amber-400' },
  minor: { label: 'Minor', tone: 'border-white/20 text-slate-300' },
};

const Label = ({ children }) => <h4 className="mt-4 text-xs font-semibold uppercase tracking-wide text-slate-400">{children}</h4>;

const Reached = ({ title, group }) =>
  group.count > 0 && (
    <li className="[overflow-wrap:anywhere]">
      {title}: <FilePath>{group.names.join(', ')}</FilePath>
      {group.count > group.names.length && ` and ${group.count - group.names.length} more`}
    </li>
  );

export const BugCard = ({ bug, action, onAction, isBusy }) => {
  const { label, tone } = SEVERITY[bug.severity];
  const { impact } = bug;
  return (
    <li>
      <Panel>
        <article className="text-sm leading-relaxed text-slate-300 [overflow-wrap:anywhere]">
          <p className={`inline-block rounded-full border px-2.5 py-0.5 text-xs font-semibold ${tone}`}>{label}</p>
          <h3 className="mt-2 text-base font-semibold text-white">{bug.title}</h3>
          <p className="mt-1">
            <FilePath className="text-slate-200">
              {bug.file}:{bug.line}
            </FilePath>
          </p>
          <pre className="mt-2 whitespace-pre-wrap rounded-lg bg-void-950 px-3 py-2 font-mono text-[11px] text-slate-300 [overflow-wrap:anywhere]">{bug.quote}</pre>

          <Label>How it happens</Label>
          <ol className="mt-1 list-decimal space-y-1 pl-5">
            {bug.steps.map((step, index) => (
              <li key={index}>{step}</li>
            ))}
          </ol>

          {bug.origin && (
            <>
              <Label>When it happens</Label>
              <p className="mt-1">{bug.origin}</p>
            </>
          )}

          <Label>In production</Label>
          <p className="mt-1">{bug.consequence}</p>
          {impact && (impact.files > 0 || impact.routes.count > 0 || impact.screens.count > 0) && (
            <ul className="mt-1 space-y-0.5 text-xs text-slate-400">
              {impact.files > 0 && (
                <li>
                  {impact.files} other {impact.files === 1 ? 'file depends' : 'files depend'} on this code
                </li>
              )}
              <Reached title="API routes" group={impact.routes} />
              <Reached title="Screens" group={impact.screens} />
            </ul>
          )}

          {bug.fix && (
            <>
              <Label>Suggested fix</Label>
              <p className="mt-1">{bug.fix}</p>
            </>
          )}

          <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-white/10 pt-3 text-xs">
            <Link to={simulatorLink(bug.file)} className={TEXT_LINK}>
              Simulate a change
            </Link>
            <button type="button" disabled={isBusy} onClick={() => onAction(bug)} className={`${TEXT_LINK} disabled:opacity-50`}>
              {action}
            </button>
          </div>
        </article>
      </Panel>
    </li>
  );
};
