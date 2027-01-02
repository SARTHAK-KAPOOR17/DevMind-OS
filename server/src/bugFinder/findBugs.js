import { GeminiError, generateJson } from '../ask/gemini.js';
import { maskSecrets } from '../overview/secrets.js';
import { CHECK, CHECK_SCHEMA, FIND, FIND_SCHEMA, FIND_THOROUGH, KINDS, claimPrompt, codePrompt } from './prompts.js';
import { cut } from './text.js';

/** Two small models that search on their own find far more than either of them, or than one asked twice. */
export const SEARCHERS = [
  { model: 'gemini-3.5-flash-lite', system: FIND },
  { model: 'gemini-3.1-flash-lite', system: FIND_THOROUGH },
];
const THINKING = { thinking: 'high', maxTokens: 20_000, timeout: 100_000 };
/** Reports of the two this many lines apart, with the same kind, mean the same fault. */
const NEARBY = 2;
const MAX_SUSPECTS = 5;
const MAX_STEPS = 5;
/** Far more reports than were asked for are not read. */
const MAX_REPORTS = 20;

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

/** Whether an answer has the shape that was asked for. One that has not says nothing about the code. */
export const isReadable = (value, schema) =>
  isObject(value) && schema.required.every((key) => (schema.properties[key].type === 'array' ? Array.isArray(value[key]) : typeof value[key] === 'string'));

const clean = (value, length) => (typeof value === 'string' ? cut(maskSecrets(value.slice(0, length * 2).replace(/\s+/g, ' ').trim()), length) : '');

/** Where the quoted text really is: the matching line nearest to the one that was named. Null when it is nowhere. */
export function locate(part, quote, claimed) {
  if (typeof quote !== 'string') return null;
  const wanted = quote.split('\n')[0].replace(/^\s*\d+\| ?/, '').trim();
  if (!/[\p{L}\p{N}]/u.test(wanted)) return null;
  const lines = part.text.split('\n').map((line) => line.trim());
  const matching = (test) => lines.flatMap((line, index) => (test(line) ? [part.start + index] : []));
  let found = matching((line) => line === wanted);
  // A piece of a line counts when it is long enough to mean that line.
  if (!found.length && wanted.length >= 12) found = matching((line) => line.includes(wanted));
  if (!found.length) return null;
  const near = Number.isFinite(claimed) ? claimed : part.start;
  const line = found.reduce((best, other) => (Math.abs(other - near) < Math.abs(best - near) ? other : best));
  return { line, quote: cut(lines[line - part.start], 300) };
}

/** A report the app can stand behind, or null. */
export function toBug(part, item) {
  if (!isObject(item) || !KINDS.includes(item.kind)) return null;
  const place = locate(part, item.quote, item.line);
  const steps = (Array.isArray(item.steps) ? item.steps : []).slice(0, MAX_STEPS).map((step) => clean(step, 400)).filter(Boolean);
  const [title, consequence, fix] = [clean(item.title, 160), clean(item.consequence, 600), clean(item.fix, 600)];
  if (!place || steps.length < 2 || !title || !consequence) return null;
  return { file: part.file, ...place, kind: item.kind, title, steps, consequence, fix };
}

/** One request to one model, without another one to fall back on: that the two are independent is the point. */
async function ask(generate, model, request) {
  const { value } = await generate({ ...request, ...THINKING, models: [model] });
  if (!isReadable(value, request.schema)) throw new GeminiError(502, 'Gemini sent an answer that could not be read.');
  return value;
}

/** Which of several failures says what to do about the part: the lowest one. */
function weight(error) {
  if (error instanceof GeminiError) return error.status >= 400 && error.status <= 403 ? 1 : 4;
  // A pause says until when; anything else means that the run must not go on with the part.
  if (!error.until) return 0;
  return error.reason === 'account' ? 2 : 3;
}

/** Waits for all of them, so that no answer is lost when one fails. */
async function all(promises) {
  const settled = await Promise.allSettled(promises);
  const failed = settled.filter((result) => result.status === 'rejected').map((result) => result.reason);
  if (failed.length) throw failed.sort((a, b) => weight(a) - weight(b))[0];
  return settled.map((result) => result.value);
}

/** The reports of one model that the app can stand behind, one for each line. */
function suspectsOf(part, found) {
  const places = new Map();
  let dropped = 0;
  for (const item of found.bugs.slice(0, MAX_REPORTS)) {
    const bug = toBug(part, item);
    if (!bug) dropped++;
    else if (!places.has(bug.line) && places.size < MAX_SUSPECTS) places.set(bug.line, bug);
  }
  return { suspects: [...places.values()], dropped };
}

/** Whether two reports mean the same fault. */
export const isSamePlace = (one, other) => one.line === other.line || (Math.abs(one.line - other.line) <= NEARBY && one.kind === other.kind);

/** What both found counts once, in the words of the first; `foundBy` says who reported it. */
function merged([first, second]) {
  const [one, other] = SEARCHERS.map((searcher) => searcher.model);
  const left = [...second];
  const together = first.map((bug) => {
    const distance = (match) => Math.abs(match.line - bug.line);
    const [match] = left.filter((match) => isSamePlace(match, bug)).sort((a, b) => distance(a) - distance(b));
    if (match) left.splice(left.indexOf(match), 1);
    return { ...bug, foundBy: match ? [one, other] : [one] };
  });
  return [...together, ...left.map((bug) => ({ ...bug, foundBy: [other] }))];
}

const passes = (check) => check.verdict === 'holds' && ['normal', 'rare'].includes(check.likelihood);

/**
 * Found by both: the first model checks it. Found by one: the other model checks it, and only if it holds there,
 * the one that found it does too.
 */
async function checkSuspect({ part, context, generate, kept }, bug) {
  const both = bug.foundBy.length > 1;
  const others = SEARCHERS.map((searcher) => searcher.model).filter((model) => model !== bug.foundBy[0]);
  const checks = [];
  for (const model of both ? [bug.foundBy[0]] : [...others, bug.foundBy[0]]) {
    // Counted from the start of the part, so that a part that only moved is recognised.
    const claim = `${model}\0${bug.line - part.start}\0${bug.kind}\0${bug.quote}`;
    if (!kept.checks.has(claim)) {
      const { origin, likelihood, reason, verdict } = await ask(generate, model, { system: CHECK, prompt: claimPrompt(part, context, bug), schema: CHECK_SCHEMA });
      kept.checks.set(claim, { model, origin: clean(origin, 600), likelihood, reason: clean(reason, 600), verdict });
    }
    checks.push(kept.checks.get(claim));
    if (!passes(checks.at(-1))) return { ...bug, checks };
  }
  return { ...bug, checks, holds: true };
}

/**
 * Possible bugs in one part of a file. Two models search it on their own, the app checks that each report quotes a real
 * line, and with `verify` further requests try to disprove it; only what holds is returned in `bugs`. `checked` has every
 * suspect with what was found out. Nothing but `generate` reaches outside, and what it throws is passed on once all other
 * requests have answered. Answers are kept in `kept`: given the same object again, only what is missing is asked.
 */
export async function findBugsInPart({ part, context = [], generate = generateJson, verify = true, kept = {} }) {
  kept.found ??= new Map();
  kept.checks ??= new Map();
  const found = await all(
    SEARCHERS.map(async ({ model, system }) => {
      if (!kept.found.has(model)) kept.found.set(model, await ask(generate, model, { system, prompt: codePrompt(part, context), schema: FIND_SCHEMA }));
      return suspectsOf(part, kept.found.get(model));
    })
  );
  const suspects = merged(found.map((result) => result.suspects));
  const dropped = found[0].dropped + found[1].dropped;
  if (!verify) return { bugs: suspects, checked: [], dropped };

  const confirmed = ({ checks, holds: _holds, foundBy: _foundBy, ...bug }) => ({ ...bug, origin: checks[0].origin });
  const checked = await all(suspects.map((suspect) => checkSuspect({ part, context, generate, kept }, suspect)));
  return { bugs: checked.filter((result) => result.holds).map(confirmed), checked, dropped };
}
