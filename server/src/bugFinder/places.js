import { maskedLines } from './parts.js';

const COMMON = new Set(
  ('const let var return function async await this self null undefined true false none import from export default class extends if else for while new throw error string number object array value name data length type get set key keys result item index options config request response req res err body path file url push map filter join split replace call apply test then catch log debug info warn status message code calling when with without instead that than does into not are and the def elif except raise lambda').split(' ')
);
const DECLARES = /^\s{0,40}(?:(?:export|default|async|static|public|private|def|function\*?|const|get|set) ){0,6}([A-Za-z_$][\w$]*)\s{0,8}(?:=\s{0,8}(?:async\s{0,8})?(?:function|\()|\([^;]*[{:]\s*$|:\s{0,8}(?:async )?function)/;
const NOT_A_NAME = new Set(['switch', 'constructor']);
/** A name used in more places than this says nothing about one report. */
const TOO_COMMON = 60;
const EACH = 8;
const MAX_PLACES = 40;
const AROUND = 3;
const LONGEST_LINE = 400;
const SHOWN = 180;

const asWord = (name) => new RegExp(`(^|[^\\w$])${name.replaceAll('$', '\\$')}([^\\w$]|$)`);

/** The names the reports are about: words of the quoted line and the title that the part really has, and the function around. */
export function namesIn(part, lines, bugs) {
  const text = lines.slice(part.start - 1, part.end).join('\n');
  const names = new Set();
  for (const bug of bugs) {
    for (const word of `${bug.quote} ${bug.title}`.match(/[A-Za-z_$][\w$]{3,}/g) ?? []) if (!COMMON.has(word.toLowerCase()) && asWord(word).test(text)) names.add(word);
    for (let index = bug.line - 1; index >= 0; index--) {
      const name = lines[index]?.length <= LONGEST_LINE && DECLARES.exec(lines[index])?.[1];
      if (!name || COMMON.has(name.toLowerCase()) || NOT_A_NAME.has(name)) continue;
      names.add(name);
      break;
    }
  }
  return [...names];
}

/** Where else in the project those names come up, with the lines around each place. Passwords and keys are masked. */
export function placesFor(sources, { part, lines, bugs }) {
  const places = [];
  for (const name of namesIn(part, lines, bugs)) {
    if (places.length >= MAX_PLACES) break;
    const word = asWord(name);
    const hits = [];
    for (const source of sources) {
      if (source.path === part.file || !source.text.includes(name)) continue;
      source.raw ??= source.text.split(/\r\n?|\n/);
      source.raw.forEach((line, index) => line.length < LONGEST_LINE && word.test(line) && hits.push({ source, index }));
      if (hits.length > TOO_COMMON) break;
    }
    if (hits.length > TOO_COMMON) continue;
    for (const { source, index } of hits.slice(0, EACH)) {
      source.masked ??= maskedLines(source.text);
      const from = Math.max(0, index - AROUND);
      const around = source.masked.slice(from, index + AROUND + 1).map((line, offset) => `${from + offset + 1}| ${line.slice(0, SHOWN)}`);
      places.push(`${name} - ${source.path}:${index + 1}\n${around.join('\n')}`);
    }
  }
  return places.slice(0, MAX_PLACES);
}
