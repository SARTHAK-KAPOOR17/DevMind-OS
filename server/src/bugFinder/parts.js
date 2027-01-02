import { createHash } from 'crypto';
import { chunkFile } from '../ask/chunker.js';
import { describeFiles } from '../bugRisk/features.js';
import { scannedFiles } from '../bugRisk/scannedFiles.js';
import { maskSecrets } from '../overview/secrets.js';
import { cut } from './text.js';

const MAX_LINES = 200;
const MAX_CHARACTERS = 16_000;
/** A line that opens a block of the flow is no part of the name of a function. */
const FLOW = /^(?:if|else|for|while|switch|case|default|try|catch|finally|do|return|with|elif|except|await)\b/;

/** The written source code of a scanned project: no tests, secret files, build output or links out of it. */
export function readSources(root) {
  const files = scannedFiles(root);
  const written = new Map(describeFiles({ files, commits: [] }).map((file) => [file.path, file.raw.lines]));
  return files.filter((file) => written.has(file.path)).map((file) => ({ ...file, lines: written.get(file.path) }));
}

/** The lines of a file as they may be sent: numbered like the original, with passwords and keys masked. */
export const maskedLines = (source) => maskSecrets(source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')).split('\n');

/**
 * The passages of a file as ranges that share no line and leave none out. A long function comes from the chunker in
 * overlapping pieces; those stay one unit.
 */
function unitsOf(chunks, lineCount) {
  const units = [];
  let covered = 0;
  for (const chunk of chunks) {
    if (chunk.end <= covered) continue;
    const segment = { start: covered + 1, end: chunk.end };
    if (chunk.start <= covered) {
      const unit = units.at(-1);
      unit.end = chunk.end;
      unit.segments.push(segment);
    } else units.push({ ...segment, name: chunk.name, segments: [segment] });
    covered = chunk.end;
  }
  if (units.length) {
    units.at(-1).end = lineCount;
    units.at(-1).segments.at(-1).end = lineCount;
  }
  return units;
}

/**
 * For every line, what tells it apart from others of the same text: the headers of the blocks around it, which the
 * indentation shows in every language, and how often the line came up there before. Neighbours change neither.
 */
function placesOf(lines) {
  const open = [];
  const seen = new Map();
  return lines.map((line) => {
    const text = line.trim();
    // A closing line leaves the blocks as they are: the next line with code closes them.
    if (!text || /^(?:[)\]}]|\/\/|\/\*|\*|#)/.test(text)) return '';
    const indent = line.length - line.trimStart().length;
    while (open.length && open.at(-1).indent >= indent) open.pop();
    const place = [...open.filter((block) => !FLOW.test(block.text)).map((block) => block.text), text].join('\n');
    open.push({ indent, text });
    seen.set(place, (seen.get(place) ?? 0) + 1);
    return createHash('sha1').update(`${place}\0${seen.get(place)}`).digest('hex');
  });
}

/**
 * Cuts a file into parts of at most about 200 lines and 16,000 characters, on function borders. Passwords and keys are
 * already masked. `units` says which function each line of a part belongs to. A part with a single line that is longer
 * than that is marked `tooLong`.
 */
export function cutParts(file, source) {
  const chunks = chunkFile(file, source);
  if (!chunks.length) return [];
  const lines = [];
  for (const chunk of chunks) chunk.text.split('\n').forEach((line, index) => (lines[chunk.start - 1 + index] = line));
  const lineCount = source.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n').length;
  const all = Array.from({ length: lineCount }, (_, index) => lines[index] ?? '');
  const before = [0];
  for (const line of all) before.push(before.at(-1) + line.length + 1);
  const size = (start, end) => before[end] - before[start - 1] - 1;
  const places = placesOf(all);

  const groups = [];
  let group = null;
  const add = (range, unit, isWhole) => {
    if (!group || range.end - group.start + 1 > MAX_LINES || size(group.start, range.end) > MAX_CHARACTERS) {
      group = { start: range.start, end: range.end, units: [] };
      groups.push(group);
    }
    group.end = range.end;
    const known = !isWhole && group.units.at(-1);
    if (known && known.name === unit.name) known.end = range.end;
    else group.units.push({ start: range.start, end: range.end, name: unit.name });
  };
  for (const unit of unitsOf(chunks, lineCount)) {
    // Only a unit that is longer than a part by itself is cut.
    if (unit.end - unit.start < MAX_LINES && size(unit.start, unit.end) <= MAX_CHARACTERS) add(unit, unit, true);
    else {
      for (const segment of unit.segments) {
        if (size(segment.start, segment.end) <= MAX_CHARACTERS) add(segment, unit, false);
        else for (let line = segment.start; line <= segment.end; line++) add({ start: line, end: line }, unit, false);
      }
    }
  }

  return groups.map(({ start, end, units }) => ({
    file,
    start,
    end,
    name: cut([...new Set(units.map((unit) => unit.name).filter(Boolean))].join(', '), 120),
    text: all.slice(start - 1, end).join('\n'),
    units,
    places: places.slice(start - 1, end),
    ...(size(start, end) > MAX_CHARACTERS ? { tooLong: true } : {}),
  }));
}
