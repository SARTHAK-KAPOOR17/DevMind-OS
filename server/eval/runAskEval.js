import fs from 'fs';
import path from 'path';
import { chunkProject } from '../src/ask/chunker.js';
import { answerQuestion } from '../src/ask/answer.js';
import { meaningIndexOf } from '../src/ask/meaningIndex.js';
import { findPassages } from '../src/ask/search.js';
import { SAMPLE_FILES } from '../src/overview/sampleProject.js';
import { logger } from '../src/utils/logger.js';
import { PROJECTS } from './questions.js';

/**
 * Usage: node eval/runAskEval.js <folder with one checkout per project> [--set tuning|unseen] [--verbose]
 * Projects that are not in the folder are skipped; the bookshop sample needs no checkout.
 * With --answers the questions also go to Gemini, and an answer is right when it points at the expected place.
 */
const [folder, ...flags] = process.argv.slice(2);
const onlyProject = flags.includes('--project') ? flags[flags.indexOf('--project') + 1].split(',') : null;
const only = flags.includes('--set') ? flags[flags.indexOf('--set') + 1] : null;
const verbose = flags.includes('--verbose');
/** --save <file>: keeps every answer, to be read by a person. */
const saveTo = flags.includes('--save') ? path.resolve(flags[flags.indexOf('--save') + 1]) : null;
const record = saveTo ? [] : null;
const withAnswers = flags.includes('--answers');
/** --words: search by words alone, as v0.1 did. */
const byMeaning = !flags.includes('--words');
const AT_ONCE = withAnswers ? 2 : 4;
/** The free Gemini tier allows few questions a minute; the pause keeps below that, and a refusal is tried again. */
const PAUSE = 7_000;
const ATTEMPTS = 6;
const wait = (time) => new Promise((resolve) => setTimeout(resolve, time));
logger.silent = true;

const matches = (chunk, place) => {
  const [file, text] = [place.slice(0, place.indexOf('#')), place.slice(place.indexOf('#') + 1)];
  return (file.endsWith('/') ? chunk.file.startsWith(file) : chunk.file === file) && chunk.text.includes(text);
};
const percent = (part, whole) => `${part}/${whole} (${Math.round((100 * part) / Math.max(1, whole))}%)`;

const NOTHING = { questions: 0, first: 0, top3: 0, top5: 0, refusable: 0, answered: 0, rightPlace: 0, refusedRightly: 0, refusedWrongly: 0, noReply: 0, wordsOnly: 0 };

async function check(chunks, [question, ...places], count) {
  const isRight = (passage) => places.some((place) => matches(passage, place));
  const spot = (passage) => `${passage.file}:${passage.start} ${passage.name.slice(0, 25)}`;
  let { passages, usedMeaning } = await findPassages(chunks, question, 10, { byMeaning });
  for (let attempt = 1; byMeaning && !usedMeaning && attempt < ATTEMPTS; attempt++) {
    await wait(15_000);
    ({ passages, usedMeaning } = await findPassages(chunks, question, 10, { byMeaning }));
  }
  if (byMeaning && !usedMeaning) count.wordsOnly++;
  if (places.length) {
    const rank = passages.findIndex(isRight);
    count.questions++;
    if (rank === 0) count.first++;
    if (rank >= 0 && rank < 3) count.top3++;
    if (rank >= 0 && rank < 5) count.top5++;
    else if (verbose) console.log(`  not in the top 5${rank < 0 ? ' or 10' : ''}: ${question} -> ${passages.slice(0, 3).map(spot).join(' | ')}`);
  } else count.refusable++;
  if (!withAnswers) return;

  let reply;
  for (let attempt = 0; attempt < ATTEMPTS && (!reply || reply.notice); attempt++) {
    if (attempt) await wait(15_000);
    reply = await answerQuestion(chunks, question, { root: chunks.root });
    await wait(PAUSE);
  }
  if (record) record.push({ project: chunks.project, question, expected: places, answerable: reply.answerable, answer: reply.answer, sources: reply.sources.map(spot), model: reply.model });
  if (reply.notice) {
    count.noReply++;
    console.log(`  no reply: ${question} (${reply.notice})`);
  } else if (!places.length) {
    if (!reply.answerable) count.refusedRightly++;
    else console.log(`  should have refused: ${question} -> ${reply.answer}`);
  } else if (!reply.answerable) {
    count.refusedWrongly++;
    if (verbose) console.log(`  refused: ${question} -> ${reply.answer}`);
  } else {
    count.answered++;
    if (reply.sources.some(isRight)) count.rightPlace++;
    else if (verbose) console.log(`  other place: ${question} -> ${reply.answer} ${reply.sources.map(spot).join(' | ')}`);
  }
}

const report = (name, count) => {
  console.log(`${name}: search first ${percent(count.first, count.questions)}, top 3 ${percent(count.top3, count.questions)}, top 5 ${percent(count.top5, count.questions)}${count.wordsOnly ? `, ${count.wordsOnly} by words only` : ''}`);
  if (withAnswers) console.log(`${' '.repeat(name.length)}  answers from the right place ${percent(count.rightPlace, count.questions)}, answered from elsewhere ${count.answered - count.rightPlace}, refused wrongly ${count.refusedWrongly}, refused rightly ${percent(count.refusedRightly, count.refusable)}, no reply ${count.noReply}`);
};

const totals = {};
for (const [name, project] of Object.entries(PROJECTS)) {
  if ((only && project.set !== only) || (onlyProject && !onlyProject.includes(name))) continue;
  const root = path.resolve(folder ?? '.', name);
  if (project.sample) {
    for (const [file, text] of Object.entries(SAMPLE_FILES)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    }
  }
  if (!fs.existsSync(root)) {
    console.log(`${name}: skipped, no checkout at ${root}`);
    continue;
  }
  const chunks = Object.assign(chunkProject(root), { project: name, root });
  if (byMeaning) {
    const started = Date.now();
    const index = meaningIndexOf(chunks);
    await index.building;
    console.log(`${name}: ${index.done} of ${chunks.length} passages read by meaning in ${Math.round((Date.now() - started) / 1000)}s${index.failure ? ` (${index.failure.message.split('\n')[0]})` : ''}`);
  }
  for (const place of project.questions.flatMap(([, ...places]) => places)) {
    if (!chunks.some((chunk) => matches(chunk, place))) console.log(`  ! no passage for ${place}`);
  }
  const count = { ...NOTHING };
  const waiting = [...project.questions];
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    while (waiting.length) await check(chunks, waiting.shift(), count);
  }));
  report(`${name} (${project.set}, ${chunks.length} passages)`, count);
  totals[project.set] ??= { ...NOTHING };
  for (const key of Object.keys(count)) totals[project.set][key] += count[key];
}
for (const [set, total] of Object.entries(totals)) report(`TOTAL ${set}`, total);
if (saveTo) fs.writeFileSync(saveTo, JSON.stringify(record, null, 2));
// The database connection would keep the process open.
process.exit(0);
