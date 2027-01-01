import { Link } from 'react-router-dom';
import { simulatorLink } from '../../utils/format';
import { FilePath, TEXT_LINK } from '../overview/shared';
import { Inline } from './AnswerText';

const Section = ({ title, text, items, more }) => (
  <section>
    <h3 className="text-sm font-semibold text-white">{title}</h3>
    {text && (
      <p className="mt-1.5 text-sm leading-relaxed text-slate-200 [overflow-wrap:anywhere]">
        <Inline text={text} />
      </p>
    )}
    {items.length > 0 && (
      <ul className="mt-2 list-disc space-y-1.5 pl-5 text-sm leading-relaxed text-slate-200 marker:text-slate-500">
        {items.map((item, index) => (
          <li key={index} className="[overflow-wrap:anywhere]">
            <Inline text={item.text} />
            {item.file && (
              <>
                {' '}
                <Link to={simulatorLink(item.file)} title="Open in the change simulator" className={TEXT_LINK}>
                  <FilePath>
                    {item.file}
                    {item.line ? `:${item.line}` : ''}
                  </FilePath>
                </Link>
              </>
            )}
          </li>
        ))}
      </ul>
    )}
    {more > 0 && <p className="mt-1.5 pl-5 text-xs text-slate-400">and {more} more</p>}
  </section>
);

/** A report on the project, or on what a change affects. Everything in it was read from the code and names its place. */
export const Report = ({ sections }) => (
  <div className="mt-5 space-y-6 border-t border-white/10 pt-5">
    {sections.map((section) => (
      <Section key={section.title} {...section} />
    ))}
  </div>
);
