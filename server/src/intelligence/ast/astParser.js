import fs from 'fs';
import path from 'path';
import { parse } from '@babel/parser';
import traverseModule from '@babel/traverse';

const traverse = traverseModule.default ?? traverseModule;

const SCRIPT = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
/** Read line by line: there is no syntax tree for them here. */
const OTHER_CODE = /\.(?:py|go|rs|java|kt|rb|php|cs|c|cc|cpp|h|hpp|swift|scala|vue|svelte)$/i;

const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'options', 'head', 'all']);
const ROUTER_NAME = /^(?:app|server|routes?)$|(?:app|routers?|routes)$/i;
const ROUTER_MAKER = /^(?:express|fastify|Router|Hono)$/;
/** Calls that return the function they are given in another form: `const Card = memo(() => ...)`. */
const WRAPPER = /memo|forwardRef|observer|useCallback|handler|async|wrap/i;
const SOCKET_NAME = /socket$|^io$/i;
/** Events every connection has. The others are messages of the project. */
const SOCKET_LIFECYCLE = new Set(['connect', 'connection', 'disconnect', 'disconnecting', 'connect_error', 'error', 'close', 'end', 'data', 'timeout', 'free']);

const nameOf = (node) => {
  if (!node) return '';
  if (node.type === 'Identifier' || node.type === 'PrivateName') return node.name ?? node.id?.name ?? '';
  if (node.type === 'StringLiteral') return node.value;
  if (node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression') return nameOf(node.property);
  if (node.type === 'CallExpression' || node.type === 'NewExpression') return nameOf(node.callee);
  if (node.type === 'AssignmentPattern') return nameOf(node.left);
  return '';
};
const isMember = (node) => node?.type === 'MemberExpression' || node?.type === 'OptionalMemberExpression';
const isFunction = (node) => /Function|^(?:Class|Object)(?:Private)?Method$/.test(node?.type ?? '');

/** The address of a route, or null: `cache.get('key')` and `app.get(setting)` are none. */
function addressOf(node) {
  if (node?.type === 'StringLiteral') return /^[/*]|^$/.test(node.value) ? node.value || '/' : null;
  if (node?.type === 'TemplateLiteral') {
    const text = node.quasis.map((part) => part.value.cooked).join(':x');
    return text.startsWith('/') || node.quasis[0].value.cooked === '' ? text : null;
  }
  if (node?.type === 'RegExpLiteral') return `/${node.pattern}/`;
  if (node?.type === 'ArrayExpression') return node.elements.map(addressOf).find(Boolean) ?? null;
  return null;
}

const paramNames = (node) => node.params.map((param) => nameOf(param).replace(/^_+/, '').toLowerCase());
const isRequest = (name) => name === 'req' || name === 'request';
const isResponse = (name) => name === 'res' || name === 'response' || name === 'reply';

/** What a function does for a web server: check or change a request on its way, or answer it. */
function roleOf(node, passesOn) {
  const names = paramNames(node);
  if (names.length === 4 && isRequest(names[1]) && isResponse(names[2])) return 'middleware';
  if (names[0] === 'ctx' && names[1] === 'next') return 'middleware';
  if (!isRequest(names[0]) || !isResponse(names[1])) return null;
  return passesOn ? 'middleware' : 'controller';
}

function readScript(filePath, content) {
  const isTypeScript = /\.[cm]?ts$/i.test(filePath);
  const isMarkup = /\.[jt]sx$/i.test(filePath);
  const isController = /controllers?\b/i.test(filePath);
  /** Stands for a default export without a name. */
  const fileName = path.basename(filePath).replace(/\..*$/, '');
  const tree = parse(content, {
    sourceType: 'unambiguous',
    // In a .ts file `<T>value` is a type, not an element.
    plugins: ['typescript', 'decorators-legacy', ...(isTypeScript ? [] : ['jsx'])],
    errorRecovery: true,
    allowReturnOutsideFunction: true,
  });

  const parts = [];
  const imports = [];
  const exports = [];
  const routers = new Set();
  const calls = [];
  const functions = new Map();
  const markup = new Set();
  const passingOn = new Set();
  let complexityScore = 1;
  const lineOf = (node) => node.loc?.start.line ?? 1;
  const add = (kind, name, node) => parts.push({ kind, name, line: lineOf(node) });

  /** The name a function is known by, or null for one that is only passed along. */
  const functionName = (at) => {
    const { node, parent } = at;
    if (/Method$/.test(node.type)) {
      if (node.kind === 'constructor' || (node.type === 'ObjectMethod' && !isNamedObject(at.parentPath))) return null;
      return nameOf(node.key) || null;
    }
    if (node.type === 'FunctionDeclaration') return node.id?.name ?? fileName;
    if (parent.type === 'VariableDeclarator') return nameOf(parent.id) || null;
    if (parent.type === 'AssignmentExpression' && parent.right === node) return nameOf(parent.left).replace(/^exports$/, '') || node.id?.name || null;
    if (parent.type === 'ClassProperty') return nameOf(parent.key) || null;
    if (parent.type === 'ObjectProperty' && parent.value === node) return isNamedObject(at.parentPath.parentPath) ? nameOf(parent.key) || null : null;
    if (parent.type === 'ExportDefaultDeclaration') return node.id?.name ?? fileName;
    if (parent.type === 'CallExpression' && parent.arguments[0] === node && WRAPPER.test(nameOf(parent.callee))) {
      const outer = at.parentPath.parent;
      if (outer.type === 'VariableDeclarator') return nameOf(outer.id) || null;
      if (outer.type === 'AssignmentExpression') return nameOf(outer.left) || null;
      if (outer.type === 'ObjectProperty') return isNamedObject(at.parentPath.parentPath.parentPath) ? nameOf(outer.key) || null : null;
      if (outer.type === 'ExportDefaultDeclaration') return node.id?.name ?? fileName;
      if (outer.type === 'CallExpression' && WRAPPER.test(nameOf(outer.callee))) return nameOf(at.parentPath.parentPath.parent.id) || null;
    }
    return null;
  };
  /** `const service = { load() {} }` and `module.exports = { load() {} }`, but not the options of a call. */
  const isNamedObject = (at) => {
    if (at?.node.type !== 'ObjectExpression') return false;
    const { type } = at.parent;
    return type === 'VariableDeclarator' || type === 'AssignmentExpression' || type === 'ExportDefaultDeclaration';
  };
  const functionAround = (at, fits) => at.findParent((parent) => isFunction(parent.node) && fits(parent.node))?.node;
  const branch = () => {
    complexityScore += 1;
  };

  traverse(tree, {
    // Names are not followed from here, and a file that declares one twice would stop the walk.
    noScope: true,
    Function(at) {
      functions.set(at.node, { name: functionName(at), outer: functionAround(at, () => true) ?? null, isMethod: /Method$/.test(at.node.type) || at.parent.type === 'ClassProperty', isUsed: at.parent.type === 'CallExpression' && nameOf(at.parent.callee) === 'use' });
    },
    'JSXElement|JSXFragment'(at) {
      const around = functionAround(at, (node) => functions.get(node)?.name);
      if (around) markup.add(around);
    },
    Class(at) {
      const { node } = at;
      const name = node.id?.name ?? (at.parent.type === 'VariableDeclarator' ? nameOf(at.parent.id) : '');
      if (!name) return;
      const parent = nameOf(node.superClass);
      const marks = (node.decorators ?? []).map((item) => nameOf(item.expression));
      add('class', name, node);
      if (/^(?:Pure)?Component$/.test(parent)) add('component', name, node);
      if (/^(?:Model|BaseEntity)$/.test(parent) || marks.some((mark) => /^(?:Entity|Table)$/.test(mark))) add('model', name, node);
      if (/Service$/.test(name)) add('service', name, node);
    },
    TSInterfaceDeclaration({ node }) {
      add('interface', node.id.name, node);
    },
    TSTypeAliasDeclaration({ node }) {
      add('type', node.id.name, node);
    },
    VariableDeclarator({ node }) {
      const maker = /^(?:Call|New)Expression$/.test(node.init?.type ?? '') ? nameOf(node.init) : '';
      if (ROUTER_MAKER.test(maker)) routers.add(nameOf(node.id));
      if (/Service$/.test(nameOf(node.id)) && node.init?.type === 'ObjectExpression') add('service', nameOf(node.id), node);
    },
    ImportDeclaration({ node }) {
      imports.push(`import from '${node.source.value}'`);
    },
    ExportNamedDeclaration({ node }) {
      const declared = node.declaration?.declarations?.map((item) => nameOf(item.id)) ?? [nameOf(node.declaration?.id)];
      const names = [...declared, ...node.specifiers.map((item) => nameOf(item.exported))].filter(Boolean);
      exports.push(...names.map((name) => `export ${name}`));
    },
    ExportDefaultDeclaration({ node }) {
      exports.push(`export ${nameOf(node.declaration?.id) || nameOf(node.declaration) || 'default'}`);
    },
    ExportAllDeclaration({ node }) {
      exports.push(`export * from '${node.source.value}'`);
    },
    CallExpression(at) {
      const { node } = at;
      const name = nameOf(node.callee);
      const [first] = node.arguments;
      if (node.callee.type === 'Import' || (name === 'require' && !isMember(node.callee))) {
        if (first?.type === 'StringLiteral') imports.push(`import from '${first.value}'`);
      } else if (name === 'next' && !isMember(node.callee)) {
        // next(error) hands over a failure, which functions that answer a request do as well.
        if (node.arguments.length === 0) passingOn.add(functionAround(at, (item) => paramNames(item).includes('next')));
      } else calls.push(node);
    },
    'IfStatement|ForStatement|ForInStatement|ForOfStatement|WhileStatement|DoWhileStatement|ConditionalExpression|CatchClause': branch,
    SwitchCase: branch,
  });

  for (const [node, { name, outer, isMethod, isUsed }] of functions) {
    if (name) {
      add(isMethod ? 'method' : 'function', name, node);
      if (/^[A-Z]/.test(name) && !isMethod && (isMarkup || markup.has(node))) add('component', name, node);
      if (/^use[A-Z]/.test(name) && !isMethod) add('hook', name, node);
    }
    const role = roleOf(node, passingOn.has(node) && !isController);
    // `requireRole('admin')` returns the function that checks, so the check is known by the outer name.
    const known = name ?? (role === 'middleware' ? (functions.get(outer)?.name ?? (isUsed ? 'app.use' : null)) : null);
    if (role && known) add(role, known, node);
  }

  for (const node of calls) {
    const name = nameOf(node.callee);
    const [first] = node.arguments;
    if (isMember(node.callee)) {
      const owner = node.callee.object;
      if (HTTP_METHODS.has(name)) {
        const chained = routeBefore(owner);
        const isRouter = owner.type !== 'CallExpression' && (routers.has(nameOf(owner)) || ROUTER_NAME.test(nameOf(owner)));
        const address = chained ?? (isRouter && node.arguments.length > 1 && node.arguments.at(-1).type !== 'ObjectExpression' ? addressOf(first) : null);
        if (address) add('route', `${name.toUpperCase()} ${address}`, node.callee.property);
      } else if (name === 'on' && first?.type === 'StringLiteral' && SOCKET_NAME.test(nameOf(owner))) {
        if (!SOCKET_LIFECYCLE.has(first.value)) add('socketEvent', first.value, node);
      }
    }
    if (first?.type === 'StringLiteral' && node.arguments.length > 1) {
      const isMongoose = name === 'model' && (!isMember(node.callee) || nameOf(node.callee.object) === 'mongoose');
      const isSequelize = name === 'define' && /^(?:sequelize|db)$/i.test(nameOf(node.callee.object));
      if (isMongoose || isSequelize || /^(?:pg|mysql|sqlite)Table$/.test(name)) add('model', first.value, node);
    }
  }
  return { parserEngine: 'BABEL_AST', parts: parts.sort((a, b) => a.line - b.line), imports, exports, complexityScore };
}

/** `router.route('/orders').get(list).post(create)`: the address stands at the start of the chain. */
function routeBefore(owner) {
  let node = owner;
  while (node?.type === 'CallExpression' && isMember(node.callee)) {
    if (nameOf(node.callee) === 'route') return addressOf(node.arguments[0]);
    node = node.callee.object;
  }
  return null;
}

function readLines(content, isPython) {
  const parts = [];
  const imports = [];
  const exports = [];
  let complexityScore = 1;
  content.split('\n').forEach((text, index) => {
    const line = text.trim();
    const add = (kind, name) => parts.push({ kind, name, line: index + 1 });
    if (/^(?:\/\/|#(?!\[)|\*|\/\*)/.test(line)) return;
    if (/\b(?:if|elif|for|while|switch|case|catch|except)\b/.test(line)) complexityScore++;
    if (/^(?:import|from|use|using|#include)\s/.test(line) || line.includes('require(')) imports.push(line);
    if (line.startsWith('export ')) exports.push(line);

    const name =
      /(?:\bfunction|\bdef|\bfn|\bfunc|\bfun)\s+(?:\([^)]*\)\s*)?([\w$]+)\s*[(<[]/.exec(line)?.[1] ??
      /\bconst\s+([\w$]+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[\w$]+)\s*=>/.exec(line)?.[1];
    if (name) add('function', name);
    const [, word, type] = /^(?:(?:export|public|private|protected|internal|abstract|final|sealed|static|data|pub(?:\([^)]*\))?|default)\s+)*(class|struct|interface|trait|protocol)\s+([\w$]+)/.exec(line) ?? [];
    if (type) add(/^(?:interface|trait|protocol)$/.test(word) ? 'interface' : 'class', type);
    const struct = /^type\s+(\w+)\s+(struct|interface)\b/.exec(line);
    if (struct) add(struct[2] === 'struct' ? 'class' : 'interface', struct[1]);
    if (!isPython) return;
    if (type && /\((?:[\w.]*\.)?(?:Model|Base|DeclarativeBase)\b/.test(line)) add('model', type);
    const [, method, address] = /^@\w+\.(get|post|put|patch|delete|route)\(\s*['"]([^'"]*)/.exec(line) ?? [];
    if (method) add('route', `${method === 'route' ? 'ANY' : method.toUpperCase()} ${address || '/'}`);
  });
  return { parserEngine: 'POLYGLOT_REGEX', parts, imports, exports, complexityScore };
}

const readModels = (content) => ({
  parserEngine: 'PRISMA_SCHEMA',
  parts: content.split('\n').flatMap((text, index) => {
    const name = /^\s*model\s+(\w+)\s*\{/.exec(text)?.[1];
    return name ? [{ kind: 'model', name, line: index + 1 }] : [];
  }),
  imports: [],
  exports: [],
  complexityScore: 1,
});

const NOTHING = { parserEngine: 'UNSUPPORTED_TEXT', parts: [], imports: [], exports: [], complexityScore: 1 };

function read(filePath) {
  let content;
  try {
    content = fs.readFileSync(filePath, 'utf-8');
  } catch {
    return NOTHING;
  }
  if (/\.prisma$/i.test(filePath)) return readModels(content);
  if (SCRIPT.test(filePath)) {
    try {
      return readScript(filePath, content);
    } catch {
      // Code that Babel cannot read, even with its repairs, is read line by line.
    }
  } else if (!OTHER_CODE.test(filePath)) return NOTHING;
  return readLines(content, /\.py$/i.test(filePath));
}

const SYMBOLS = new Set(['function', 'method', 'class', 'interface', 'type']);

export class AstParser {
  /** The parts a file is made of. `parts` has each with its kind and line, the lists below only their names. */
  static parseFile(filePath) {
    const { parserEngine, parts, imports, exports, complexityScore } = read(filePath);
    const names = (...kinds) => parts.filter((part) => kinds.includes(part.kind)).map((part) => part.name);
    return {
      filePath,
      parserEngine,
      parts,
      functions: names('function', 'method'),
      classes: names('class'),
      interfaces: names('interface'),
      components: names('component'),
      routes: names('route'),
      models: names('model'),
      controllers: names('controller'),
      services: names('service'),
      middleware: names('middleware'),
      hooks: names('hook'),
      socketEvents: names('socketEvent'),
      imports,
      exports,
      symbols: parts.filter((part) => SYMBOLS.has(part.kind)),
      complexityScore,
    };
  }
}
