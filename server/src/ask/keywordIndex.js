/** Words of a question that say nothing about the code. */
const STOP_WORDS = new Set(
  ('a an the and or but if then else of in on at to for from by with without into onto over under as is are was were be been being am do does did done doing have has had can could should would will shall may might must ' +
    'i we you he she it they me us them my our your his her its their this that these those there here what which who whom whose when where why how all any both each few more most other some such only own same so than too very just ' +
    'about someone somebody anyone people person much many long often exactly currently else tell show explain describe find give please want need know code file files project app application repo repository function functions happen happens work works working used use uses using get gets make made way thing things part place place located live lives implemented implement handled handle handles defined ' +
    'out off up down back away through again also anything something nothing everything').split(' ')
);

/** Different words developers use for the same idea. Only the question is widened, and with less weight than its own words. */
const RELATED = [
  ['login', 'signin', 'authenticate', 'auth', 'credential', 'session'],
  ['signup', 'register', 'registration', 'account'],
  ['logout', 'signout'],
  ['password', 'hash', 'bcrypt', 'salt'],
  ['permission', 'role', 'admin', 'authorize', 'forbidden', 'rbac', 'allowed'],
  ['token', 'jwt', 'bearer'],
  ['user', 'account', 'customer', 'member'],
  ['database', 'db', 'prisma', 'schema', 'sql', 'table', 'model'],
  ['delete', 'remove', 'destroy'],
  ['create', 'add', 'insert', 'new'],
  ['update', 'edit', 'modify', 'change', 'patch'],
  ['fetch', 'request', 'http', 'axios'],
  ['last', 'valid', 'expire', 'expiration', 'ttl', 'lifetime'],
  ['slug', 'url', 'permalink'],
  ['like', 'favorite', 'favourite', 'star'],
  ['price', 'cost', 'total', 'discount', 'amount', 'charge', 'fee'],
  ['delivery', 'shipping'],
  ['buy', 'purchase', 'order', 'checkout'],
  ['cart', 'basket'],
  ['stock', 'inventory', 'quantity', 'copies'],
  ['email', 'mail', 'receipt', 'smtp', 'inbox'],
  ['error', 'exception', 'failure', 'catch', 'fail'],
  ['config', 'configuration', 'setting', 'env', 'environment'],
  ['route', 'endpoint', 'api', 'url', 'path'],
  ['page', 'screen', 'view', 'route'],
  ['limit', 'throttle', 'ratelimit'],
  ['validate', 'validation', 'validator', 'check', 'verify'],
  ['log', 'logger', 'logging'],
  ['export', 'download', 'csv', 'spreadsheet', 'excel'],
  ['clone', 'git', 'import', 'pull'],
  ['zip', 'archive', 'extract', 'unzip'],
  ['search', 'query', 'filter', 'lookup'],
  ['cache', 'memo', 'store'],
  ['realtime', 'socket', 'websocket'],
  ['style', 'css', 'theme', 'color'],
  ['animation', 'motion', 'transition'],
  ['test', 'spec'],
];
/** Pairs of words that mean one thing together. */
const PHRASES = [[/\b(?:sign|log)(?:ed|ging|ing|s)?[\s-]*in\b/gi, ' login '], [/\b(?:sign|log)(?:ed|ging|ing|s)?[\s-]*(?:out|off)\b/gi, ' logout '], [/\bsign(?:ed|ing|s)?[\s-]*up\b/gi, ' signup '], [/\breal[\s-]time\b/gi, ' realtime '], [/\brate[\s-]limit/gi, ' ratelimit limit']];

/** Enough to match "orders" with "order" and "calculated" with "calculate"; not a dictionary. */
export function stem(word) {
  if (word.length <= 3 || /\d/.test(word)) return word;
  let root = word.replace(/(?:sses)$/, 'ss').replace(/ies$/, 'y');
  if (/[^su]s$/.test(root)) root = root.slice(0, -1);
  for (const ending of ['ization', 'ation', 'ating', 'ated', 'ator', 'ate', 'ition', 'ing', 'ed', 'er', 'ion', 'e']) {
    if (root.endsWith(ending) && root.length - ending.length >= 3) {
      root = root.slice(0, -ending.length);
      break;
    }
  }
  return root.replace(/([^aeiouls])\1$/, '$1');
}

/** `getUserById` counts as get, user, by, id and also as the whole name. */
export function words(text) {
  const found = [];
  for (const [identifier] of text.matchAll(/[\p{L}_$][\p{L}\p{N}_$]*/gu)) {
    const parts = identifier.replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1 $2').replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, '$1 $2').toLowerCase().split(/[\s_$]+/).filter((part) => part.length > 1);
    found.push(...parts);
    if (parts.length > 1) found.push(parts.join(''));
  }
  return found;
}

const RELATED_STEMS = new Map();
for (const group of RELATED) for (const word of group) RELATED_STEMS.set(stem(word), [...(RELATED_STEMS.get(stem(word)) ?? []), ...group.map(stem).filter((other) => other !== stem(word))]);

/** "works" and "worked" say as little as "work" does. */
const STOP_STEMS = new Set([...STOP_WORDS].map(stem));
const saysSomething = (word) => !STOP_WORDS.has(word) && !(word.length > 3 && STOP_STEMS.has(stem(word)));

/** The stems to look for and how much each one counts. */
export function questionTerms(question) {
  const text = PHRASES.reduce((current, [pattern, replacement]) => current.replace(pattern, replacement), question);
  const own = [...new Set(words(text).filter(saysSomething).map(stem))];
  const terms = new Map(own.map((term) => [term, 1]));
  for (const term of own) for (const other of RELATED_STEMS.get(term) ?? []) if (!terms.has(other)) terms.set(other, 0.3);
  return { own, terms };
}

const K1 = 1.2;
const B = 0.6;
/** Finding a word in the name or the path of a passage says more than finding it in its text. */
const FIELD_WEIGHT = { name: 4, path: 2.5, text: 1 };

/** BM25 over the name, path and text of every passage. */
export class KeywordIndex {
  constructor(chunks) {
    this.chunks = chunks;
    this.postings = new Map();
    this.lengths = [];
    chunks.forEach((chunk, id) => {
      const counts = new Map();
      let length = 0;
      for (const [field, value] of [['name', chunk.name], ['path', chunk.file.replace(/\.\w+$/, '')], ['text', chunk.text]]) {
        for (const word of words(value)) {
          const term = stem(word);
          counts.set(term, (counts.get(term) ?? 0) + FIELD_WEIGHT[field]);
          length++;
        }
      }
      this.lengths.push(length);
      for (const [term, count] of counts) {
        if (!this.postings.has(term)) this.postings.set(term, []);
        this.postings.get(term).push([id, count]);
      }
    });
    this.averageLength = this.lengths.reduce((sum, length) => sum + length, 0) / Math.max(1, chunks.length);
  }

  /** Tests repeat the words of the code they test; they only come first when the question is about tests. */
  kindFactor(chunk, question) {
    if (chunk.kind === 'test') return /\b(?:tests?|tested|testing|specs?)\b/i.test(question) ? 1 : 0.45;
    return chunk.kind === 'document' ? 0.7 : 1;
  }

  /** Words of the question that appear nowhere in the project, not even as a related word. */
  unknownWords(question) {
    const { own } = questionTerms(question);
    const known = (term) => this.postings.has(term) || (RELATED_STEMS.get(term) ?? []).some((other) => this.postings.has(other));
    const unknown = new Set(own.filter((term) => !known(term)));
    return [...new Set(question.match(/[\p{L}\p{N}_-]+/gu) ?? [])].filter((word) => words(word).some((part) => unknown.has(stem(part))));
  }

  rarity(term) {
    const found = this.postings.get(term)?.length ?? 0;
    return Math.log(1 + (this.chunks.length - found + 0.5) / (found + 0.5));
  }

  /** Best first. `coverage` is the share of the question's own words that the passage contains, rare words counting more. */
  search(question, limit = 20) {
    const { own, terms } = questionTerms(question);
    const scores = new Map();
    const covered = new Map();
    for (const [term, weight] of terms) {
      const rarity = this.rarity(term);
      for (const [id, count] of this.postings.get(term) ?? []) {
        const gain = (count * (K1 + 1)) / (count + K1 * (1 - B + (B * this.lengths[id]) / this.averageLength));
        scores.set(id, (scores.get(id) ?? 0) + weight * rarity * gain);
      }
    }
    // A related word covers a word of the question as well, but only partly.
    for (const term of own) {
      const rarity = this.rarity(term);
      const best = new Map();
      for (const [id] of this.postings.get(term) ?? []) best.set(id, 1);
      for (const other of RELATED_STEMS.get(term) ?? []) for (const [id] of this.postings.get(other) ?? []) if (!best.has(id)) best.set(id, 0.6);
      for (const [id, share] of best) covered.set(id, (covered.get(id) ?? 0) + share * rarity);
    }
    const wanted = own.reduce((sum, term) => sum + this.rarity(term), 0) || 1;
    return [...scores]
      .map(([id, score]) => {
        const chunk = this.chunks[id];
        const coverage = (covered.get(id) ?? 0) / wanted;
        return { chunk, coverage, score: score * this.kindFactor(chunk, question) * (0.5 + coverage) };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }
}
