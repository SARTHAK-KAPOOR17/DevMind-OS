export class KnowledgeGraphBuilder {
  static buildGraph(files, astResults) {
    const nodes = [];
    const edges = [];
    const nodeSet = new Set();

    // 1. File Nodes
    for (const file of files) {
      const nodeId = `file:${file.relativePath}`;
      if (!nodeSet.has(nodeId)) {
        nodeSet.add(nodeId);
        nodes.push({
          id: nodeId,
          name: file.relativePath.split('/').pop() || file.relativePath,
          type: 'file',
          path: file.relativePath,
          metadata: { loc: file.linesOfCode, size: file.sizeBytes },
        });
      }
    }

    // 2. AST Symbol Nodes & Import Edges
    for (const ast of astResults) {
      const sourceFileNodeId = `file:${ast.filePath}`;

      // Import Edges
      for (const imp of ast.imports) {
        const targetNodeId = imp.startsWith('.') ? `file:${imp}` : `dep:${imp}`;
        if (!nodeSet.has(targetNodeId)) {
          nodeSet.add(targetNodeId);
          nodes.push({
            id: targetNodeId,
            name: imp,
            type: imp.startsWith('.') ? 'file' : 'dependency',
          });
        }
        edges.push({
          source: sourceFileNodeId,
          target: targetNodeId,
          relationship: 'imports',
        });
      }

      // Component Nodes
      for (const comp of ast.components) {
        const compNodeId = `comp:${ast.filePath}:${comp}`;
        if (!nodeSet.has(compNodeId)) {
          nodeSet.add(compNodeId);
          nodes.push({
            id: compNodeId,
            name: comp,
            type: 'component',
            path: ast.filePath,
          });
          edges.push({
            source: sourceFileNodeId,
            target: compNodeId,
            relationship: 'exports',
          });
        }
      }

      // Function Nodes
      for (const fn of ast.functions) {
        const fnNodeId = `fn:${ast.filePath}:${fn}`;
        if (!nodeSet.has(fnNodeId)) {
          nodeSet.add(fnNodeId);
          nodes.push({
            id: fnNodeId,
            name: fn,
            type: 'function',
            path: ast.filePath,
          });
          edges.push({
            source: sourceFileNodeId,
            target: fnNodeId,
            relationship: 'exports',
          });
        }
      }
    }

    return {
      nodes,
      edges,
    };
  }
}
