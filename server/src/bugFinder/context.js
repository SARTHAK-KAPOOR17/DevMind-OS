import { connectedPassages } from '../ask/connections.js';
import { findPassages } from '../ask/search.js';

const MAX_PASSAGES = 12;
const MAX_CHARACTERS = 20_000;
const CONNECTED = 8;
const NAMES = 40;
/** Words before a bracket that say nothing about which code belongs together. */
const EVERYWHERE = new Set(
  ('if for while switch catch function return await async new typeof super constructor require import def print len range str int list dict set map filter reduce forEach push pop join split slice then resolve reject log error warn get has add find some every includes test format append isArray parse stringify String Number Boolean Object Array Promise Error Date Math JSON Set Map').split(' ')
);

/** The names a part declares, imports and calls. */
export function importantNames(part) {
  const declared = part.units.flatMap((unit) => unit.name.match(/[\p{L}_$][\p{L}\p{N}_$]{2,}/gu) ?? []);
  // Every repetition has a bound: without one, a long stretch of spaces would hang these searches.
  const imported = [...part.text.matchAll(/^[ \t]{0,40}(?:import[ \t]{1,8}([^'"]{0,1000}?)\s{1,8}from\b|from[ \t]{1,8}[\w.]{1,200}[ \t]{1,8}import[ \t]{1,8}(.{1,400}))/gm)].flatMap((match) => (match[1] ?? match[2]).match(/[A-Za-z_$][\w$]{2,}/g) ?? []);
  const called = [...part.text.matchAll(/([\p{L}_$][\p{L}\p{N}_$]{2,100})\s{0,8}\(/gu)].map((match) => match[1]);
  return [...new Set([...declared, ...imported, ...called].filter((name) => !EVERYWHERE.has(name)))].slice(0, NAMES);
}

const overlaps = (a, b) => a.file === b.file && a.start <= b.end && b.start <= a.end;

/**
 * Other code of the project that helps to judge a part: what it calls and what calls it, and passages that share its
 * important names. `chunks` are the passages of the written source code; `graph: false` leaves out the dependency graph.
 */
export async function contextFor(part, { root, chunks, enabled = true, graph = true }) {
  if (!enabled) return [];
  const own = chunks.filter((chunk) => overlaps(chunk, part));
  const connected = graph && root ? connectedPassages(root, chunks, own, CONNECTED) : [];
  const names = importantNames(part);
  const similar = names.length ? (await findPassages(chunks, names.join(' '), MAX_PASSAGES * 2)).passages : [];

  const chosen = [];
  let characters = 0;
  for (const passage of [...connected, ...similar]) {
    if (chosen.length >= MAX_PASSAGES) break;
    if (overlaps(passage, part) || chosen.some((other) => overlaps(other, passage)) || characters + passage.text.length > MAX_CHARACTERS) continue;
    const { file, start, end, name, text, link } = passage;
    chosen.push({ file, start, end, name, text, ...(link ? { link } : {}) });
    characters += text.length;
  }
  return chosen;
}
