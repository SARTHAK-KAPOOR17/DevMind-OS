import { getRepositoryGraph } from '../twin/impact/repositoryGraph.js';
import { listProjectFiles } from '../twin/impact/sourceFiles.js';

/** Building the graph of a larger project would make the visitor wait too long. */
const MAX_FILES = 1000;

/** An import line is part of the graph too, but it explains nothing. */
const hasLogic = ({ kind, snippet }) => kind !== 'module' && !/^(?:import|from)\b/.test(snippet);

const PHRASES = { in: 'uses', out: 'is used by' };

/**
 * Passages that the found ones call, or that call them, taken from the dependency graph. The search looks at every
 * passage on its own; this brings in the next step of a flow even when it shares no word and no meaning with the question.
 */
export function connectedPassages(root, chunks, found, limit) {
  let store;
  try {
    // Counted first, so that no graph is built only to be thrown away.
    if (listProjectFiles(root).length > MAX_FILES) return [];
    store = getRepositoryGraph(root).graph.store;
  } catch {
    return [];
  }
  const passageAt = (file, line) => chunks.find((chunk) => chunk.file === file && line >= chunk.start && line <= chunk.end);
  const isKnown = (chunk) => found.some((passage) => passage.file === chunk.file && passage.start === chunk.start);
  const candidates = new Map();

  found.forEach((passage, rank) => {
    const inside = (store.entitiesByFile.get(passage.file) ?? []).filter((entity) => hasLogic(entity) && entity.line >= passage.start && entity.line <= passage.end);
    for (const entity of inside) {
      const edges = [...(store.outgoing.get(entity.id) ?? []).map((edge) => [edge, edge.to, 'out']), ...(store.incoming.get(entity.id) ?? []).map((edge) => [edge, edge.from, 'in'])];
      for (const [edge, otherId, direction] of edges) {
        const other = store.entities.get(otherId);
        if (!other || other.isTest || other.typeOnly || !hasLogic(other) || edge.confidence === 'low') continue;
        const chunk = passageAt(other.file, direction === 'in' ? edge.line : other.line);
        if (!chunk || chunk.kind !== 'code' || isKnown(chunk)) continue;
        const candidate = candidates.get(chunk) ?? { chunk, weight: 0, link: `${other.name} ${PHRASES[direction]} ${entity.name}` };
        // Something close to a good match counts more, and so does something several matches lead to.
        // What half of the project uses, such as the database client, says little about this question.
        const users = store.incoming.get(direction === 'out' ? otherId : entity.id)?.length ?? 1;
        candidate.weight += 1 / (rank + 1) / Math.sqrt(users);
        candidates.set(chunk, candidate);
      }
    }
  });
  return [...candidates.values()]
    .sort((a, b) => b.weight - a.weight)
    .slice(0, limit)
    .map(({ chunk, link }) => ({ ...chunk, link }));
}
