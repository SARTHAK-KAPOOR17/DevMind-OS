import fs from 'fs';
import { DAY, FEATURES, LOOK_BACK_DAYS, RECENT_DAYS, describeFiles } from './features.js';
import { scoreRow } from './model.js';

const MODEL_FILE = new URL('./model.json', import.meta.url);
const HIGH_SHARE = 0.1;
const MEDIUM_SHARE = 0.2;
const ENOUGH = { commits: 30, files: 20, fixes: 5, days: 180 };
/** From here on the known history is called two years. */
const ABOUT_TWO_YEARS = 700;
const MONTH = 30.44;

let saved;
export const loadModel = () => (saved ??= JSON.parse(fs.readFileSync(MODEL_FILE, 'utf8')));

const count = (value, one, many = `${one}s`) => `${value} ${value === 1 ? one : many}`;

/**
 * The stretch of the past that counts and reasons speak of. A shorter history is cut to whole months, so that a count
 * is right for the period named beside it.
 */
function periodOf(knownDays) {
  if (knownDays >= ABOUT_TWO_YEARS) return { days: LOOK_BACK_DAYS, name: 'in 2 years' };
  const months = Math.floor(knownDays / MONTH);
  if (months >= 2) return { days: months * MONTH, name: `in the last ${months} months` };
  const days = Math.max(0, Math.floor(knownDays));
  return { days, name: `in the last ${count(days, 'day')}` };
}

const changed = (times) => `changed ${count(times, 'time')}`;

/** What can be said about each feature. Complexity is a score without a unit, so there is no number to show for it. */
const REASONS = {
  commits: (raw, period) =>
    raw.commits > 1 && `${changed(raw.commits)} ${period.name}${raw.fixes > 0 ? `, ${count(raw.fixes, 'time')} to fix a bug` : ''}`,
  weightedChanges: (raw, period) =>
    raw.recentCommits > 0 && `${changed(raw.recentCommits)} ${period.days > RECENT_DAYS ? `in the last ${RECENT_DAYS} days` : period.name}`,
  lines: (raw) => count(raw.lines, 'line'),
  complexity: () => false,
};

/**
 * A feature pushes a file up when its score would be lower with a middle value in that place. Only a value above the
 * middle is worth naming: "changed once" is no reason.
 */
function reasonsFor(model, file, row, score, period) {
  const pushes = FEATURES.map((name, index) => ({ name, push: score - scoreRow(model, row.with(index, 0.5)) }))
    .filter(({ name, push }) => push > 0.01 && file.ranks[name] > 0.5)
    .sort((a, b) => b.push - a.push);
  return [...new Set(pushes.map(({ name }) => REASONS[name](file.raw, period)).filter(Boolean))].slice(0, 3);
}

function hasEnoughHistory(files, commits, knownDays) {
  return (
    knownDays >= ENOUGH.days &&
    commits.length >= ENOUGH.commits &&
    files >= ENOUGH.files &&
    commits.filter((commit) => commit.isFix).length >= ENOUGH.fixes
  );
}

/**
 * What any model needs to know about a project: the commits that count, and what is measured about each source file.
 * `since` is where the known history starts. Without it the oldest commit given is taken, which can only understate it.
 */
export function describeProject({ files, commits, since, now = Date.now(), model = loadModel() }) {
  if (model.features.join() !== FEATURES.join()) throw new Error('The saved bug-risk model was trained on other features. Train it again.');
  const moment = new Date(now).getTime();
  const start = since === undefined ? commits.reduce((oldest, commit) => Math.min(oldest, commit.time), moment) : new Date(since).getTime();
  const knownDays = (moment - start) / DAY;
  const period = periodOf(knownDays);
  const known = commits.filter((commit) => commit.time <= moment && commit.time >= start && commit.time >= moment - period.days * DAY);
  const described = describeFiles({ files, commits: known, now: moment });
  return { model, moment, period, commits: known, files: described, enoughHistory: hasEnoughHistory(described.length, known, knownDays) };
}

/**
 * Source files ordered by how likely a bug fix is to touch them soon. The score is for ordering, it is not a chance.
 * The order is that of `answer`, from the model service, when there is one, and of the built-in model otherwise.
 */
export function orderFiles({ model, period, files, enoughHistory }, answer) {
  const scored = files.map((file) => {
    const row = FEATURES.map((name) => file.ranks[name]);
    return { file, row, score: scoreRow(model, row) };
  });
  const byPath = new Map(scored.map((entry) => [entry.file.path, entry]));
  const ranked = answer
    ? answer.files.map(({ path, score }) => ({ ...byPath.get(path), answered: score }))
    : scored.sort((a, b) => b.score - a.score || (a.file.path < b.file.path ? -1 : 1));
  const high = Math.ceil(ranked.length * HIGH_SHARE);
  const medium = high + Math.ceil(ranked.length * MEDIUM_SHARE);
  return {
    version: answer?.version ?? model.version,
    enoughHistory,
    files: ranked.map(({ file, row, score, answered }, index) => {
      const place = index < high ? 'high' : index < medium ? 'medium' : 'low';
      return {
        path: file.path,
        score: answered ?? score,
        level: place === 'high' && file.raw.commits === 0 ? 'medium' : place,
        // What is worth naming about a file does not depend on who ordered the files.
        reasons: reasonsFor(model, file, row, score, period),
      };
    }),
  };
}

/** The ranking of the built-in model. */
export const rankFiles = (input) => orderFiles(describeProject(input));
