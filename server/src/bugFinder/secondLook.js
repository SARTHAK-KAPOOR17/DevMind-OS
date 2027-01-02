import { isSamePlace, toBug } from './findBugs.js';
import { CHECK_AGREED, CHECK_AGREED_SCHEMA, FIND_WHOLE, FIND_WHOLE_SCHEMA, agreedPrompt, tasksPrompt, wholePrompt } from './prompts.js';

/**
 * The larger models, each tried when the ones before it are busy or out for the day. The free tier allows about 20
 * requests a day for each, so several parts share one request.
 */
const SEARCHERS = ['gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3-flash-preview', 'gemini-3.6-flash', 'gemini-3.5-flash'];
const CHECKERS = ['gemini-3.6-flash', 'gemini-3.7-flash', 'gemini-3.8-flash', 'gemini-3.5-flash', 'gemini-3-flash-preview'];
/** They are often busy for a minute; `pauses` are the waits before another try. */
const THINKING = { thinking: 'high', maxTokens: 50_000, timeout: 280_000, pauses: [60_000] };
const PARTS_AT_ONCE = 4;
/** About 110,000 tokens, well below what the free tier takes in a minute. */
const CHARACTERS_AT_ONCE = 400_000;
const MAX_REPORTS = 4;

/** Parts that are looked at in one request. */
export function groupsOf(items) {
  const groups = [];
  let size = 0;
  for (const item of items) {
    const length = wholePrompt(item).length;
    if (!groups.length || groups.at(-1).length === PARTS_AT_ONCE || size + length > CHARACTERS_AT_ONCE) {
      groups.push([]);
      size = 0;
    }
    groups.at(-1).push(item);
    size += length;
  }
  return groups;
}

/**
 * Looks again at parts in which the two small models found something: a larger model searches the whole file without
 * knowing what they found, and what both report goes through one more check, which also sees where the names in question
 * come up elsewhere. Each item is `{ part, context, lines, bugs, kept }`: `lines` is the whole file, `bugs` what the small
 * models found, and `kept` keeps the answer of the search in case the check fails. `places` finds those places for
 * several items. Returns the bugs to show for each item.
 */
export async function secondLook({ items, places, generate }) {
  const toSearch = items.filter((item) => !item.kept?.whole);
  if (toSearch.length) {
    const { value } = await generate({ system: FIND_WHOLE, prompt: tasksPrompt(toSearch.map(wholePrompt)), schema: FIND_WHOLE_SCHEMA, models: SEARCHERS, ...THINKING });
    toSearch.forEach((item, index) => {
      item.kept ??= {};
      item.kept.whole = value.bugs.filter((found) => found?.task === index + 1).map((found) => toBug(item.part, found)).filter(Boolean).slice(0, MAX_REPORTS);
    });
  }

  const agreed = items.map((item) => ({
    ...item,
    bugs: item.kept.whole.flatMap((found) => {
      const same = item.bugs.find((bug) => isSamePlace(found, bug));
      return same ? [{ ...found, origin: same.origin }] : [];
    }),
  }));
  const toCheck = agreed.filter((item) => item.bugs.length);
  if (!toCheck.length) return items.map(() => []);

  const found = await places(toCheck);
  const prompt = tasksPrompt(toCheck.map((item, index) => agreedPrompt(item, found[index], index + 1)));
  const { value } = await generate({ system: CHECK_AGREED, prompt, schema: CHECK_AGREED_SCHEMA, models: CHECKERS, ...THINKING });
  const real = new Set(value.reports.filter((report) => report?.verdict === 'real').map((report) => String(report.id).replace(/[[\]\s]/g, '')));
  return agreed.map((item) => {
    const task = toCheck.indexOf(item) + 1;
    return item.bugs.filter((_bug, index) => real.has(`${task}.${index + 1}`));
  });
}
