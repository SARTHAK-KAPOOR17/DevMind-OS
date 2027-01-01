import { changeIn } from './changeQuestion.js';

/**
 * What somebody wants from the Ask page. Everything is a question about the code unless the whole message is small
 * talk, asks for the whole project, or asks what a change leads to. Decided here, so it costs no request and nothing leaves the server.
 */
const TALK = [
  ['greeting', /^(?:h+i+|he+y+|hel+o+|hal+o+|yo|hola|namaste|greetings|good (?:morning|afternoon|evening|day)|hi there|hey there|hello there)$/],
  ['mood', /^(?:how (?:are|r) (?:you|u|ya)(?: doing| today| doing today)?|how(?: i|')s it going|how do you do|what(?: i|')?s up|whats up|sup|you ok|are you ok(?:ay)?)$/],
  ['fine', /^i(?: a|')?m (?:fine|good|ok(?:ay)?|great|well)(?: too)?$/],
  ['thanks', /^(?:thanks?(?: you)?(?: so much| very much| a lot| a ton)?|thx|ty|cheers|(?:very )?(?:nice|great|good|awesome|perfect|cool)(?: job| work| answer)?|well done|that helps(?: a lot)?|that helped)$/],
  ['goodbye', /^(?:(?:good ?)?bye(?: bye)?|see (?:you|ya)(?: later| soon)?|good ?night|later|take care)$/],
  ['about', /^(?:who (?:are|r) (?:you|u)|what (?:are|r) (?:you|u)|what(?: i|')s your name|what can (?:you|u|i)(?: do| ask)(?: here| for me| you)?|what do you do|how (?:can|do) you (?:help|work)(?: me)?|(?:can|could) you help(?: me)?|help(?: me)?|what is this|are you (?:a (?:bot|robot|human|person)|an ai|human|real))$/],
];
/** Fits next to small talk without changing what is meant. */
const FILLER = /^(?:there|bro|bhai|dude|man|mate|sir|friend|buddy|everyone|all|team|again|devmind(?: os)?|ok(?:ay)?|k+|please|yes|no|so|and|well|today|fine|you too)$/;
const LONGEST = 6;

/** The kinds of small talk in a message, or null when a part of it is something else. */
function talkIn(words) {
  const kinds = [];
  for (let at = 0; at < words.length; ) {
    let length = Math.min(LONGEST, words.length - at);
    for (; length > 0; length--) {
      const part = words.slice(at, at + length).join(' ');
      const kind = TALK.find(([, pattern]) => pattern.test(part))?.[0];
      if (kind) kinds.push(kind);
      if (kind || FILLER.test(part)) break;
    }
    if (length === 0) return null;
    at += length;
  }
  return kinds.length ? kinds : null;
}

const ASKS = /^(?:explain|describe|summari[sz]e|summary|overview|report|analy[sz]e|analysis|document|introduce|introduction|walk|tour|tell|show|understand|breakdown|explanation|description)$/;
const WHOLE = /^(?:everything|all|whole|entire|complete|completely|full|fully|total|overall|detailed|detail|details|architecture|structure|overview|summary|report|tour|breakdown)$/;
const PROJECT = /^(?:project|projects|codebase|repository|repo|app|application|code|program|software|system)$/;
const PLAIN = /^(?:a|an|the|this|that|my|our|your|of|on|about|in|for|to|me|us|with|and|its|it|is|please|can|could|would|will|you|i|we|want|need|like|give|get|make|create|write|generate|do|how|what|works?|built|through|here|now|thing|parts?|project's|depth|deep|kindly|simple|words|terms|from|start|end|does|high|level|general)$/;

/** Every word has to belong to such a request: "explain the complete login of this project" is about the login. */
function wantsReport(words) {
  if (!words.every((word) => ASKS.test(word) || WHOLE.test(word) || PROJECT.test(word) || PLAIN.test(word))) return false;
  const has = (pattern) => words.some((word) => pattern.test(word));
  return has(ASKS) && has(WHOLE) && (has(PROJECT) || words.includes('everything'));
}

/** `{ kind: 'chat', talk }`, `{ kind: 'report' }`, `{ kind: 'change', change }` or `{ kind: 'question' }`. */
export function intentOf(message) {
  const words = message
    .toLowerCase()
    .replace(/[’`]/g, "'")
    .replace(/[^\p{L}\p{N}']+/gu, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
  if (!words.length) return { kind: 'question' };
  const talk = talkIn(words);
  if (talk) return { kind: 'chat', talk };
  if (wantsReport(words)) return { kind: 'report' };
  const change = changeIn(message);
  return change ? { kind: 'change', change } : { kind: 'question' };
}

const REPLIES = [
  ['about', (project) => `I'm the assistant of DevMind OS. I read the code of ${project} and answer questions about it, and I name the file and line for everything I say. Ask how something works, where it is, or type “Explain everything about this project” for a full report.`],
  ['mood', (project) => `I'm doing well, thank you! I'm ready to look into ${project} with you. What would you like to know?`],
  ['goodbye', () => 'Goodbye! Come back whenever you have a question about your code.'],
  ['thanks', (project) => `You're welcome! Is there anything else you want to know about ${project}?`],
  ['fine', (project) => `Good to hear! What would you like to know about ${project}?`],
  ['greeting', (project) => `Hello! Ask me anything about ${project}, for example how a part of it works or where something is done.`],
];

export const replyTo = (talk, project) => REPLIES.find(([kind]) => talk.includes(kind))[1](project);
