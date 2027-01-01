/**
 * Recognises questions about changing the code, such as "What happens if I delete orderService.ts?", and takes them
 * apart. What the words name is looked up in the project afterwards (changeTarget.js); when they name nothing there,
 * the question was about something else, such as what the app does when a user deletes an order.
 */
const VERBS = {
  change: 'change|modify|edit|update|refactor|rewrite|alter|touch|replace',
  remove: 'delete|remove|drop|get rid of|take out',
  rename: 'rename',
};
const GERUNDS = {
  change: 'changing|modifying|editing|updating|refactoring|rewriting|altering|touching|replacing',
  remove: 'deleting|removing|dropping|getting rid of|taking out',
  rename: 'renaming',
};
const PARTICIPLES = { change: 'changed|modified|edited|updated|refactored|rewritten|altered|replaced', remove: 'deleted|removed|dropped', rename: 'renamed' };
const any = (words) => Object.values(words).join('|');
const operationOf = (word) => Object.keys(VERBS).find((name) => [VERBS, GERUNDS, PARTICIPLES].some((words) => words[name].split('|').includes(word.toLowerCase().replace(/\s+/g, ' '))));

const WHO = '(?:i|we|you|u|one|someone|somebody|anyone|a developer)';
const WILL = '(?:(?:would|will|were to|was to|want to|wanted to|decide to|have to|need to|just|completely|ever|accidentally|safely|also|now)\\s+)*';

/** The first group is the verb, the second everything after it. */
const ACTIVE = [
  new RegExp(`\\b(?:if|when|once|after)\\s+${WHO}\\s+${WILL}(${any(VERBS)})\\s+(.+)`, 'is'),
  new RegExp(`^(?:so |and |but |ok(?:ay)? |then )*(?:can|could|may|should)\\s+${WHO}\\s+${WILL}(${any(VERBS)})\\s+(.+)`, 'is'),
  new RegExp(`\\b(?:safe|risky|dangerous|ok|okay|fine)\\s+(?:for me\\s+)?to\\s+(${any(VERBS)})\\s+(.+)`, 'is'),
  new RegExp(`\\b(?:impact|effects?|consequences?|risks?|result|blast radius)\\s+of\\s+(${any(GERUNDS)})\\s+(.+)`, 'is'),
  new RegExp(`\\b(?:by|when|what about|how about|does|will|would|if|is)\\s+(${any(GERUNDS)})\\s+(.+)`, 'is'),
  new RegExp(`^(${any(GERUNDS)})\\s+(.+)`, 'is'),
];
/** Here the thing comes first: "if cancelOrder is deleted". */
const PASSIVE = new RegExp(`\\b(?:if|when|once|after)\\s+(.+?)\\s+(?:is|are|was|were|gets?|got|has been|would be|will be)\\s+(${any(PARTICIPLES)})\\b(.*)`, 'is');
const DEPENDS = /\b(?:what|who|which(?: \w+)?)(?: else)?\s+(?:depends?|relies|rely)\s+on\s+(.+)/is;
const IMPACT = /\b(?:impact|blast radius)\s+(?:of|for)\s+(.+)/is;

/** These ask how or where something is done, or for advice, not what it leads to. */
const OTHER = /^(?:so |and |but |ok(?:ay)? )*(?:how (?:do|can|could|should|would|to)\b|where\b|why\b|who (?:can|may)\b|when\b)|\b(?:what|which \w+) (?:should|must|do|can) (?:i|we|you) (?:do|have|need|use|check|remember)\b/i;

/** The sentence goes on, but no longer about what is changed. Not inside `backticks`. */
const REST = /[?!]|[.,;:](?=\s|$)|\s(?:to|so|because|since|then|will|would|what|which|who|does|do|did|is|are|should|can|could|how|without|with|before|after|now|today|please|completely|entirely|affect|affects|break|breaks|impact|have|has|from (?:the|this|my|our) (?:project|repo|repository|codebase|code|app)|in (?:the|this|my|our) (?:project|repo|repository|codebase|code|app))(?=[\s?!.,;:]|$)/i;

function clean(text) {
  const end = REST.exec(text)?.index ?? text.length;
  return text.slice(0, end).replace(/\s+/g, ' ').trim();
}

const NAME = '[`\'"“”]?([\\w$][\\w$./-]*[\\w$]|[\\w$])[`\'"“”]?';

/** `{ operation, phrase, newName }`, or null when the message does not ask what a change leads to. */
export function changeIn(message) {
  const text = message.replace(/[’‘]/g, "'").trim();
  if (OTHER.test(text)) return null;
  for (const pattern of ACTIVE) {
    const found = pattern.exec(text);
    if (!found) continue;
    const operation = operationOf(found[1]);
    const newName = operation === 'rename' ? new RegExp(`\\s(?:to|into|as)\\s+${NAME}`, 'i').exec(found[2])?.[1] : undefined;
    const phrase = clean(found[2].replace(/\s(?:into|as)\s.*$/is, ''));
    return phrase ? { operation, phrase, newName } : null;
  }
  const passive = PASSIVE.exec(text);
  if (passive) {
    const operation = operationOf(passive[2]);
    const newName = operation === 'rename' ? new RegExp(`^\\s+(?:to|into|as)\\s+${NAME}`, 'i').exec(passive[3])?.[1] : undefined;
    return { operation, phrase: passive[1].replace(/\s+/g, ' ').trim(), newName };
  }
  const phrase = clean((DEPENDS.exec(text) ?? IMPACT.exec(text))?.[1] ?? '');
  return phrase ? { operation: 'change', phrase, newName: undefined } : null;
}

/** "it" and "that file" stand for something said before. */
export const isPronoun = (phrase) => /^(?:it|this|that|them|these|those|(?:this|that|the same|the) (?:one|file|function|component|class|route|endpoint|module|method|model|service|controller|page|hook))$/i.test(phrase);
