import { describe, it, expect } from 'vitest';
import { DependencyGraphBuilder } from './DependencyGraphBuilder.js';
import type { CrossLanguageEntity, CrossReference } from '../../types/crossLanguage.js';

function entity(id: string, name: string, opts: Partial<CrossLanguageEntity> = {}): CrossLanguageEntity {
  return {
    id,
    name,
    language: 'typescript',
    file: `src/${name}.ts`,
    type: 'function',
    signature: `function ${name}() {}`,
    parameters: [],
    calls: [],
    calledBy: [],
    purpose: '',
    context: '',
    searchTokens: [name],
    ...opts,
  };
}

/** The tight-coupling issue a default builder reports for this graph, if any. */
async function tightCoupling(entities: CrossLanguageEntity[], references: CrossReference[]) {
  const builder = new DependencyGraphBuilder();
  const health = await builder.analyzeDependencyHealth(await builder.buildGraph(entities, references));
  return health.issues.find(i => i.type === 'tight-coupling');
}

function ref(sourceId: string, targetId: string): CrossReference {
  return {
    sourceId,
    targetId,
    type: 'calls',
    sourceLanguage: 'typescript',
    targetLanguage: 'typescript',
    confidence: 0.7,
  };
}

describe('DependencyGraphBuilder.countStronglyConnectedComponents (Tarjan)', () => {
  it('reports real SCC counts, not a fabricated node/10 figure', async () => {
    // a ⇄ b form one 2-cycle (one SCC); c is an isolated singleton (one SCC).
    const entities = [
      entity('a', 'alpha'),
      entity('b', 'beta'),
      entity('c', 'gamma'),
    ];
    const references = [ref('a', 'b'), ref('b', 'a')];

    const builder = new DependencyGraphBuilder();
    const graph = await builder.buildGraph(entities, references);

    expect(graph.metrics.stronglyConnectedComponents).toBe(2);
  });

  it('counts every node as its own component in an acyclic graph', async () => {
    const entities = [entity('a', 'alpha'), entity('b', 'beta'), entity('c', 'gamma')];
    const references = [ref('a', 'b'), ref('b', 'c')];

    const builder = new DependencyGraphBuilder();
    const graph = await builder.buildGraph(entities, references);

    expect(graph.metrics.stronglyConnectedComponents).toBe(3);
  });
});

describe('DependencyGraphBuilder orphan detection', () => {
  it('does not flag exported entry points or unresolvable-name targets as orphaned', async () => {
    // a calls beta (resolved edge) and helper (unresolvable — no edge to helper).
    const entities = [
      // alpha is the exported caller (an unexported uncalled caller is itself an orphan).
      entity('a', 'alpha', { visibility: 'public', metadata: { callees: ['beta', 'helper'] } }),
      entity('b', 'beta', { visibility: 'private' }),
      entity('c', 'entrypoint', { visibility: 'public' }),       // exported → not orphaned
      entity('d', 'deadcode', { visibility: 'private' }),        // truly orphaned
      entity('e', 'helper', { visibility: 'private' }),          // referenced by name → not orphaned
    ];
    const references = [ref('a', 'b')];

    const builder = new DependencyGraphBuilder();
    const graph = await builder.buildGraph(entities, references);
    const health = await builder.analyzeDependencyHealth(graph);

    const orphaned = health.issues.find(i => i.type === 'orphaned-nodes');
    expect(orphaned).toBeDefined();
    expect(orphaned!.affectedNodes).toEqual(['d']);
  });

  it('does not flag a function its reader marks as a runtime entry point (the runtime calls it) as orphaned', async () => {
    // The reader decides which functions the runtime calls (Go: `main` in
    // package main, every `init`; go-main-package-orphan.spec.ts covers that
    // from source); the graph only honours the mark.
    const fn = (id: string, name: string, runtimeEntry: boolean) =>
      entity(id, name, { language: 'go', file: `p/${name}.go`, visibility: 'private', metadata: runtimeEntry ? { runtimeEntry } : {} });
    const entities = [
      fn('m', 'main', true), fn('i', 'init', true), fn('d', 'deadcode', false), entity('t', 'main', { visibility: 'private' }),
      fn('lm', 'main', false), fn('li', 'init', true),
    ];

    const builder = new DependencyGraphBuilder({ includeTestFiles: false });
    const graph = await builder.buildGraph(entities, []);
    const health = await builder.analyzeDependencyHealth(graph);

    const orphaned = health.issues.find(i => i.type === 'orphaned-nodes');
    // Go main (in package main) and init (in any package) are reached by the
    // runtime; an uncalled Go function, a `main` in a library package and a
    // TypeScript function that merely happens to be named `main` are still orphans.
    expect([...(orphaned?.affectedNodes ?? [])].sort()).toEqual(['d', 'lm', 't']);
  });

  it('does not flag type declarations (interfaces/structs) as orphaned — they are never call targets', async () => {
    // A private interface with no edges is not dead code: it is referenced via
    // type annotations/implements, which the call graph does not model.
    const entities = [
      entity('fn', 'alpha', { visibility: 'public', metadata: { callees: ['beta'] } }),
      entity('b', 'beta', { visibility: 'private' }),
      entity('iface', 'User', { visibility: 'private', type: 'interface' }),
      entity('st', 'Config', { visibility: 'private', type: 'struct' }),
    ];
    const references = [ref('fn', 'b')];

    const builder = new DependencyGraphBuilder();
    const graph = await builder.buildGraph(entities, references);
    const health = await builder.analyzeDependencyHealth(graph);

    const orphaned = health.issues.find(i => i.type === 'orphaned-nodes');
    // Only beta is a candidate but it has an incoming edge; nothing is orphaned.
    expect(orphaned?.affectedNodes ?? []).toEqual([]);
  });

  it('does not flag methods (class-prefixed names) as orphaned — receiver dispatch is invisible to the call graph', async () => {
    // `Client.formatter` is invoked via `this.formatter(...)`/`client.formatter(...)`,
    // which the bare-name reference resolver cannot model. It has no call edges and
    // is unexported, but "no call edges" is not evidence of dead code for a method.
    const entities = [
      entity('fn', 'alpha', { visibility: 'public', metadata: { callees: ['formatter'] } }),
      entity('method', 'Client.formatter', { visibility: 'private' }),
      entity('dead', 'deadcode', { visibility: 'private' }),
    ];
    const references = [ref('fn', 'method')];

    const builder = new DependencyGraphBuilder();
    const graph = await builder.buildGraph(entities, references);
    const health = await builder.analyzeDependencyHealth(graph);

    const orphaned = health.issues.find(i => i.type === 'orphaned-nodes');
    // Only deadcode (bare name, no edges, no reference) is orphaned; the method is skipped.
    expect(orphaned?.affectedNodes ?? []).toEqual(['dead']);
  });

  it('does not flag object-literal methods (bare name + isMethod) as orphaned', async () => {
    // `{ renameColumn() {} }` merged onto a prototype carries a bare name (no `.`
    // prefix), but `isMethod` marks it as receiver-dispatched — same invisibility.
    const entities = [
      entity('fn', 'alpha', { visibility: 'public' }),
      entity('obj', 'renameColumn', { visibility: 'private', metadata: { isMethod: true } }),
      entity('dead', 'deadcode', { visibility: 'private' }),
    ];
    const references: CrossReference[] = [];

    const builder = new DependencyGraphBuilder();
    const graph = await builder.buildGraph(entities, references);
    const health = await builder.analyzeDependencyHealth(graph);

    const orphaned = health.issues.find(i => i.type === 'orphaned-nodes');
    expect(orphaned?.affectedNodes ?? []).toEqual(['dead']);
  });
});

describe('DependencyGraphBuilder orphan detection — inbound edges only', () => {
  it('flags an unexported function whose only edges are outgoing, not its callee', async () => {
    const entities = [
      entity('main', 'main', { visibility: 'public' }),
      entity('h', 'helper', { visibility: 'private' }),
      entity('dc', 'deadCaller', { visibility: 'private' }),
    ];
    const references = [ref('main', 'h'), ref('dc', 'h')];
    const builder = new DependencyGraphBuilder();
    const health = await builder.analyzeDependencyHealth(await builder.buildGraph(entities, references));
    expect(health.issues.find(i => i.type === 'orphaned-nodes')?.affectedNodes ?? []).toEqual(['dc']);
  });

  it('does not count a self-edge (recursion) as a caller', async () => {
    const entities = [entity('r', 'recur', { visibility: 'private' })];
    const builder = new DependencyGraphBuilder();
    const health = await builder.analyzeDependencyHealth(await builder.buildGraph(entities, [ref('r', 'r')]));
    expect(health.issues.find(i => i.type === 'orphaned-nodes')?.affectedNodes ?? []).toEqual(['r']);
  });
});

describe('DependencyGraphBuilder rendered finding data (Spec 44 render)', () => {
  it('renders cycle paths into the circular-dependency description and details', async () => {
    // a → b → a is a 2-cycle; c → d → c is another 2-cycle.
    const entities = [
      entity('a', 'alpha'),
      entity('b', 'beta'),
      entity('c', 'gamma'),
      entity('d', 'delta'),
    ];
    const references = [ref('a', 'b'), ref('b', 'a'), ref('c', 'd'), ref('d', 'c')];

    const builder = new DependencyGraphBuilder();
    const graph = await builder.buildGraph(entities, references);
    const health = await builder.analyzeDependencyHealth(graph);

    const issue = health.issues.find(i => i.type === 'circular-dependency');
    expect(issue).toBeDefined();
    // The description names the loop, not just a count.
    expect(issue!.description).toMatch(/alpha → beta/);
    expect(issue!.description).toMatch(/gamma → delta/);
    // The structured details carry the same path.
    const cycles = issue!.details?.cycles as Array<{ path: string }>;
    expect(cycles.some(c => c.path.includes('alpha → beta'))).toBe(true);
  });

  it('renders orphan names', async () => {
    // deadcode is a private function with no edges and no name reference → orphaned.
    const entities = [
      entity('hub', 'hub', { visibility: 'public' }), // exported root: an uncalled private caller is an orphan
      ...Array.from({ length: 12 }, (_, i) => entity(`s${i}`, `sink${i}`, { visibility: 'private' })),
      entity('dead', 'deadcode', { visibility: 'private' }),
    ];
    const references = [
      ...Array.from({ length: 12 }, (_, i) => ref('hub', `s${i}`)),
      ...Array.from({ length: 11 }, (_, i) => ref(`s${i}`, `s${i + 1}`)),
    ];

    const builder = new DependencyGraphBuilder();
    const graph = await builder.buildGraph(entities, references);
    const health = await builder.analyzeDependencyHealth(graph);

    const orphan = health.issues.find(i => i.type === 'orphaned-nodes');
    expect(orphan).toBeDefined();
    expect(orphan!.description).toContain('deadcode');
    expect(orphan!.details).toEqual({ orphans: [{ id: 'dead', name: 'deadcode' }] });
  });
});

// ---------------------------------------------------------------------------
// Spec 53 R1 — mutation-survivor triage: tests that kill the surviving logic
// mutants in this file. Each test below targets a specific survivor whose guard
// had no distinguishing case in the prior suite.
// ---------------------------------------------------------------------------

describe('DependencyGraphBuilder.createEdges — invalid reference endpoints', () => {
  it('drops references whose source or target is not a graph node', async () => {
    // The edge filter requires BOTH endpoints to be nodes (`&&`). A reference to
    // an unresolvable name must not leak a phantom edge into the graph.
    const entities = [entity('a', 'alpha'), entity('b', 'beta')];
    const references = [
      ref('a', 'b'),        // valid
      ref('a', 'ghost'),    // target not a node
      ref('phantom', 'b'),  // source not a node
    ];

    const builder = new DependencyGraphBuilder();
    const graph = await builder.buildGraph(entities, references);

    expect(graph.edges.map(e => `${e.from}->${e.to}`)).toEqual(['a->b']);
  });
});

describe('DependencyGraphBuilder SCC — a singleton child beside a cycle', () => {
  it('counts the cycle and the singleton as two components', async () => {
    // alpha → beta (singleton child) and alpha → gamma → alpha (a 2-cycle).
    // Correct Tarjan pops beta's singleton off the stack alone, then completes
    // {alpha, gamma} as one component → 2 SCCs. A pop loop that over-pops (or
    // under-pops) the component corrupts the stack so gamma's back-edge to alpha
    // is missed and alpha/gamma/beta split into 3.
    const entities = [
      entity('alpha', 'alpha'),
      entity('beta', 'beta'),
      entity('gamma', 'gamma'),
    ];
    const references = [ref('alpha', 'beta'), ref('alpha', 'gamma'), ref('gamma', 'alpha')];

    const builder = new DependencyGraphBuilder();
    const graph = await builder.buildGraph(entities, references);

    expect(graph.metrics.stronglyConnectedComponents).toBe(2);
  });
});

describe('DependencyGraphBuilder tight-coupling', () => {
  it('flags two clusters whose mutual edges dominate their internal edges', async () => {
    // modA and modB are two distinct packages; every edge crosses the boundary
    // (4 cross, 0 internal) → coupling 1.0, above the 0.7 threshold.
    const entities = [
      entity('a1', 'alpha', { file: 'src/modA/a1.ts', metadata: { cluster: 'modA' } }),
      entity('a2', 'beta', { file: 'src/modA/a2.ts', metadata: { cluster: 'modA' } }),
      entity('b1', 'gamma', { file: 'src/modB/b1.ts', metadata: { cluster: 'modB' } }),
      entity('b2', 'delta', { file: 'src/modB/b2.ts', metadata: { cluster: 'modB' } }),
    ];
    const references = [ref('a1', 'b1'), ref('a1', 'b2'), ref('b1', 'a1'), ref('b2', 'a2')];

    const builder = new DependencyGraphBuilder();
    const graph = await builder.buildGraph(entities, references);
    const health = await builder.analyzeDependencyHealth(graph);

    const issue = health.issues.find(i => i.type === 'tight-coupling');
    expect(issue).toBeDefined();
    expect(issue!.affectedNodes.sort()).toEqual(['a1', 'a2', 'b1', 'b2']);
    expect(issue!.description).toContain('modA ↔ modB');
  });

  it('does not flag a single cohesive cluster (no cluster pair)', async () => {
    // All three nodes live in one package (cluster "modA") and only call each
    // other → this is cohesion (good design), not coupling. The old metric
    // flagged it; the pairwise metric has no pair to measure, so it must not.
    const entities = [
      entity('a', 'alpha', { file: 'src/modA/a.ts', metadata: { cluster: 'modA' } }),
      entity('b', 'beta', { file: 'src/modA/b.ts', metadata: { cluster: 'modA' } }),
      entity('c', 'gamma', { file: 'src/modA/c.ts', metadata: { cluster: 'modA' } }),
    ];
    const references = [ref('a', 'b'), ref('b', 'c'), ref('c', 'a')];

    expect(await tightCoupling(entities, references)).toBeUndefined();
  });

  it('does not flag a pair with fewer than 3 cross edges (a lone dependency)', async () => {
    // Two clusters with only two mutual edges (a single back-and-forth call) is
    // a dependency, not tight coupling; the guard is `cross < 3`.
    const entities = [
      entity('a', 'alpha', { file: 'src/modA/a.ts', metadata: { cluster: 'modA' } }),
      entity('b', 'beta', { file: 'src/modA/b.ts', metadata: { cluster: 'modA' } }),
      entity('c', 'gamma', { file: 'src/modB/c.ts', metadata: { cluster: 'modB' } }),
      entity('d', 'delta', { file: 'src/modB/d.ts', metadata: { cluster: 'modB' } }),
    ];
    const references = [ref('a', 'c'), ref('c', 'a')];

    expect(await tightCoupling(entities, references)).toBeUndefined();
  });

  it('does not flag a one-directional dependency (shared utility, not coupling)', async () => {
    // Three functions in modA all call `getDB` in modB, but modB never calls back
    // into modA — a popular dependency, not mutual coupling. Coupling requires
    // edges in both directions.
    const entities = [
      entity('a1', 'alpha', { file: 'src/modA/a1.ts', metadata: { cluster: 'modA' } }),
      entity('a2', 'beta', { file: 'src/modA/a2.ts', metadata: { cluster: 'modA' } }),
      entity('a3', 'gamma', { file: 'src/modA/a3.ts', metadata: { cluster: 'modA' } }),
      entity('db', 'getDB', { file: 'src/modB/db.ts', metadata: { cluster: 'modB' } }),
    ];
    const references = [ref('a1', 'db'), ref('a2', 'db'), ref('a3', 'db')];

    expect(await tightCoupling(entities, references)).toBeUndefined();
  });
});

describe('DependencyGraphBuilder cycle path — cycle not at the DFS root', () => {
  it('reports only the cycle members, not the prefix path', async () => {
    // a → b → c → b: the cycle is b ⇄ c. The reported path must be "beta → gamma",
    // not "alpha → beta → gamma" (alpha is not part of the cycle). This pins the
    // `pathIndex.get(neighbor) ?? 0` cycle-start lookup to the true cycle start.
    const entities = [entity('a', 'alpha'), entity('b', 'beta'), entity('c', 'gamma')];
    const references = [ref('a', 'b'), ref('b', 'c'), ref('c', 'b')];

    const builder = new DependencyGraphBuilder();
    const graph = await builder.buildGraph(entities, references);
    const health = await builder.analyzeDependencyHealth(graph);

    const issue = health.issues.find(i => i.type === 'circular-dependency');
    expect(issue).toBeDefined();
    expect(issue!.description).toContain('beta → gamma');
    expect(issue!.description).not.toContain('alpha → beta → gamma');
  });
});

describe('DependencyGraphBuilder circular-dependency — same-file recursion vs module cycle', () => {
  it('does not report same-file mutual recursion as a circular dependency', async () => {
    // alpha ⇄ beta live in the SAME file → mutual recursion, not a module cycle.
    const entities = [
      entity('a', 'alpha', { file: 'src/schema.ts' }),
      entity('b', 'beta', { file: 'src/schema.ts' }),
    ];
    const references = [ref('a', 'b'), ref('b', 'a')];

    const builder = new DependencyGraphBuilder();
    const graph = await builder.buildGraph(entities, references);
    const health = await builder.analyzeDependencyHealth(graph);

    expect(health.issues.find(i => i.type === 'circular-dependency')).toBeUndefined();
    // The recursion is still measured as one strongly connected component.
    expect(graph.metrics.stronglyConnectedComponents).toBe(1);
  });

  it('reports a cycle that crosses a file boundary as a circular dependency', async () => {
    // alpha (a.ts) ⇄ beta (b.ts) → a module-level cycle across two files.
    const entities = [
      entity('a', 'alpha', { file: 'src/a.ts' }),
      entity('b', 'beta', { file: 'src/b.ts' }),
    ];
    const references = [ref('a', 'b'), ref('b', 'a')];

    const builder = new DependencyGraphBuilder();
    const graph = await builder.buildGraph(entities, references);
    const health = await builder.analyzeDependencyHealth(graph);

    const issue = health.issues.find(i => i.type === 'circular-dependency');
    expect(issue).toBeDefined();
    expect(issue!.description).toContain('alpha → beta');
  });
});

describe('DependencyGraphBuilder orphan — metadata.isExported', () => {
  it('does not flag a metadata-exported entity as orphaned', async () => {
    // `visibility` is private, but `metadata.isExported` marks it an entry point.
    const entities = [
      entity('x', 'entry', { visibility: 'private', metadata: { isExported: true } }),
      entity('dead', 'deadcode', { visibility: 'private' }),
    ];
    const references: CrossReference[] = [];

    const builder = new DependencyGraphBuilder();
    const graph = await builder.buildGraph(entities, references);
    const health = await builder.analyzeDependencyHealth(graph);

    const orphaned = health.issues.find(i => i.type === 'orphaned-nodes');
    expect(orphaned?.affectedNodes ?? []).toEqual(['dead']);
  });
});

// ---------------------------------------------------------------------------
// The graph has no built-in test-file rule. Which files are left out is the
// project configuration's call alone (`excludePaths`, at file discovery); every
// entity the graph is handed is in it, whatever its name or location.
// ---------------------------------------------------------------------------

describe('DependencyGraphBuilder — no built-in test-file rule', () => {
  it.each([
    ['src/inspect.ts', 'src/a.spec.ts'],
    ['/home/u/latest/proj/src/inspect.ts', '/home/u/latest/proj/src/attestation.ts'],
    ['src/alpha.test.ts', 'src/__tests__/beta.ts'],
    ['test/alpha.ts', 'pkg/beta_test.go'],
  ])('keeps %s and %s in the graph and reports their cycle', async (fileA, fileB) => {
    const entities = [
      entity('i', 'inspect', { file: fileA }),
      entity('a', 'attest', { file: fileB }),
    ];
    const builder = new DependencyGraphBuilder();
    const graph = await builder.buildGraph(entities, [ref('i', 'a'), ref('a', 'i')]);
    expect(graph.nodes.map(n => n.name).sort()).toEqual(['attest', 'inspect']);
    const health = await builder.analyzeDependencyHealth(graph);
    const cycle = health.issues.find(i => i.type === 'circular-dependency');
    expect(cycle).toBeDefined();
    expect(cycle!.affectedNodes.slice().sort()).toEqual(['a', 'i']);
  });
});
