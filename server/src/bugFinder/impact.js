import { PRISMA_EXTENSIONS, PYTHON_EXTENSIONS, TS_EXTENSIONS } from '../twin/impact/sourceFiles.js';

const SHOWN = 4;
const MANY_FILES = 5;
/** Kinds of graph entries that are no place a fault can be in. */
const NOT_CODE = new Set(['import', 'type', 'interface', 'style', 'package']);

/** Everything that depends on an entity, directly or through others. Tests do not run in production. */
function dependentsOf(store, start) {
  const seen = new Map([[start.id, start]]);
  const queue = [start];
  for (let next = 0; next < queue.length; next++) {
    for (const edge of store.incoming.get(queue[next].id) ?? []) {
      const user = store.entities.get(edge.from);
      if (!user || seen.has(user.id) || user.isTest || user.typeOnly || edge.confidence === 'low') continue;
      seen.set(user.id, user);
      queue.push(user);
    }
  }
  return [...seen.values()];
}

const listed = (names) => ({ count: names.size, names: [...names].slice(0, SHOWN) });

function reachOf(store, entity) {
  const reached = dependentsOf(store, entity);
  const files = new Set(reached.map((other) => other.file).filter((file) => file !== entity.file));
  const routes = new Set(reached.filter((other) => other.kind === 'route').map((route) => (route.routePaths?.length ? `${route.httpMethod} ${route.routePaths[0]}` : route.name)));
  let screens = reached.filter((other) => other.kind === 'ui_route').map((screen) => screen.name.replace(/^page /, ''));
  if (!screens.length) screens = reached.filter((other) => other.kind === 'component' && /(^|\/)(?:pages|screens|views)\//.test(other.file)).map((screen) => screen.name);
  return { files: files.size, routes: listed(routes), screens: listed(new Set(screens)) };
}

/** What a fault in each stretch of a file would reach. Empty when the graph does not read the file. */
export function impactsIn(store, file) {
  if (![TS_EXTENSIONS, PYTHON_EXTENSIONS, PRISMA_EXTENSIONS].some((known) => known.test(file))) return [];
  return (store?.entitiesByFile.get(file) ?? [])
    .filter((entity) => !NOT_CODE.has(entity.kind) && !entity.typeOnly)
    .map((entity) => ({ start: entity.line, end: entity.endLine ?? entity.line, impact: reachOf(store, entity) }));
}

/** The smallest stretch around a line, or null. */
export function impactAt(impacts, line) {
  const around = impacts.filter((item) => item.start <= line && line <= item.end).sort((a, b) => a.end - a.start - (b.end - b.start));
  return around[0]?.impact ?? null;
}

export const SEVERITIES = ['critical', 'serious', 'minor'];

/**
 * The whole rule. Critical: security, data loss, or a race that reaches an API route or many files. Serious: a crash, any other race,
 * an unhandled error, a wrong result, or anything else that reaches an API route. Minor: the rest.
 */
export function severityOf(kind, impact) {
  const reachesRoute = Boolean(impact?.routes.count);
  if (kind === 'security' || kind === 'data_loss' || (kind === 'race' && (reachesRoute || impact?.files >= MANY_FILES))) return 'critical';
  if (['crash', 'unhandled_error', 'wrong_result', 'race'].includes(kind) || reachesRoute) return 'serious';
  return 'minor';
}
