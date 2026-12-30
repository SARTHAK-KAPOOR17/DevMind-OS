import { MEASURED } from '../src/bugRisk/features.js';

export const MEASURES = ['ap', 'auc', 'top20', 'precision10', 'lines20'];

/** Files with the same score, as groups from the highest score down. */
function tieGroups(scores, labels, lines) {
  const order = scores.map((_, index) => index).sort((a, b) => scores[b] - scores[a]);
  const groups = [];
  let previous;
  for (const index of order) {
    if (scores[index] !== previous) groups.push({ size: 0, positives: 0, lines: 0 });
    previous = scores[index];
    const group = groups.at(-1);
    group.size++;
    group.positives += labels[index];
    group.lines += lines[index];
  }
  return groups;
}

/**
 * Buggy files reached within a budget of files or of lines, taking the group that straddles the end at its average. A
 * file of which only a part fits counts as that part.
 */
function hitsIn(groups, budget, cost) {
  let left = budget;
  let hits = 0;
  for (const group of groups) {
    const taken = Math.min(group[cost], left);
    hits += group[cost] ? (group.positives * taken) / group[cost] : 0;
    left -= taken;
  }
  return hits;
}

/**
 * The measures of one snapshot. Where scores are equal the result is the average over every order of them, so a rule
 * that gives most files the same value is neither helped nor hurt by how they happen to be listed.
 */
export function measure(scores, labels, lines = labels.map(() => 1)) {
  const groups = tieGroups(scores, labels, lines);
  const positives = labels.reduce((sum, label) => sum + label, 0);
  const negatives = labels.length - positives;
  let above = 0;
  let found = 0;
  let precision = 0;
  let wins = 0;
  for (const group of groups) {
    const share = group.positives / group.size;
    const others = group.size > 1 ? (group.positives - 1) / (group.size - 1) : 0;
    for (let place = 1; place <= group.size; place++) precision += (share * (found + 1 + (place - 1) * others)) / (above + place);
    const clean = group.size - group.positives;
    const cleanBelow = negatives - (above - found) - clean;
    wins += group.positives * (cleanBelow + clean / 2);
    above += group.size;
    found += group.positives;
  }
  return {
    ap: precision / positives,
    auc: negatives ? wins / (positives * negatives) : 0.5,
    top20: hitsIn(groups, Math.ceil(labels.length * 0.2), 'size') / positives,
    precision10: hitsIn(groups, 10, 'size') / Math.min(10, labels.length),
    lines20: hitsIn(groups, 0.2 * lines.reduce((sum, value) => sum + value, 0), 'lines') / positives,
  };
}

export const average = (results) => Object.fromEntries(MEASURES.map((name) => [name, results.reduce((sum, item) => sum + item[name], 0) / results.length]));

const column = (name) => (file) => file.raw[MEASURED.indexOf(name)];

/** What someone would do without a model. Random is every file tied, which the measures turn into its expected value. */
export const RULES = {
  'most changed': column('commits'),
  'most changed recently': column('recentCommits'),
  'most past fixes': column('fixes'),
  'largest file': column('lines'),
  'size x changes': (file) => column('lines')(file) * (1 + column('commits')(file)),
  random: () => 0,
};

/** Averaged over the snapshots of one project. */
export const measureProject = ({ snapshots }, score) =>
  average(snapshots.map(({ files }) => measure(files.map(score), files.map((file) => file.label), files.map(column('lines')))));
