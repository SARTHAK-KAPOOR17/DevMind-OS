import { createHash } from 'crypto';
import { SEVERITIES, impactAt, severityOf } from './impact.js';
import { PROMPT_VERSION } from './prompts.js';

const sha256 = (...values) => createHash('sha256').update(values.join('\0')).digest('hex');

/** Everything about a part that the model gets to see, except where in the file it stands. */
export const hashOf = (part, context) =>
  sha256(PROMPT_VERSION, part.file, part.text.trim(), ...context.map((passage) => `${passage.file}\n${passage.text}`).sort());

/** Lines are counted from the first one with text, so that a part that only moved keeps its results. */
const firstLine = (part) => part.start + Math.max(0, part.text.split('\n').findIndex((line) => line.trim()));

/** What is kept of a bug: no code but the quoted line. */
export const toFinding = (part, { line, quote, kind, title, steps, consequence, fix, origin }) => ({
  offset: line - firstLine(part),
  quote,
  kind,
  title,
  steps,
  consequence,
  fix,
  origin,
});

/** The findings of a part as the page shows them. */
export function bugsOf(part) {
  return (part.findings ?? []).map(({ offset, ...finding }) => {
    const line = part.first + offset;
    const impact = impactAt(part.impacts, line);
    // The file, where in it the line stands, the kind and the line's text: the report stays the same one when lines move.
    const id = sha256(part.file, part.places[line - part.start] ?? '', finding.kind, finding.quote);
    return { id, file: part.file, line, ...finding, severity: severityOf(finding.kind, impact), impact };
  });
}

/** What a run keeps of a prepared part. */
export const planned = (part) => ({ ...part, hash: hashOf(part, part.context), first: firstLine(part), findings: null, suspects: null, failed: Boolean(part.tooLong), deferred: false });

/** The same part without its code, which a run that has ended has no use for. */
export const withoutCode = ({ text: _text, context: _context, suspects: _suspects, ...part }) => part;

export const bySeverity = (bugs) => [...new Map(bugs.map((bug) => [bug.id, bug])).values()].sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));
