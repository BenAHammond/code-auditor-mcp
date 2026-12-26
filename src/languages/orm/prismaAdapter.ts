/**
 * Prisma ORM Adapter — Spec 15 R2
 *
 * Extracts table references and schema definitions from Prisma ORM code:
 *
 *   Schema:  model User { ... } blocks in schema.prisma files
 *   Queries:  prisma.user.findMany(), prisma.user.create(...),
 *             prisma.user.update(...), prisma.user.delete(...)
 */

import type { OrmAdapter, OrmTableReference } from './types.js';
import type { AST, LanguageAdapter } from '../types.js';

// ---------------------------------------------------------------------------
// Prisma CRUD operation → usage type mapping
// ---------------------------------------------------------------------------

const PRISMA_OPERATIONS: Record<string, OrmTableReference['type']> = {
  findUnique: 'select',
  findFirst: 'select',
  findMany: 'select',
  findFirstOrThrow: 'select',
  findUniqueOrThrow: 'select',
  count: 'select',
  aggregate: 'select',
  groupBy: 'select',
  create: 'insert',
  createMany: 'insert',
  upsert: 'insert',
  update: 'update',
  updateMany: 'update',
  delete: 'delete',
  deleteMany: 'delete',
};

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

/**
 * Prisma adapter.
 */
export class PrismaAdapter implements OrmAdapter {
  readonly name = 'prisma';
  readonly fileExtensions = ['.ts', '.tsx', '.js', '.jsx', '.prisma'];

  /**
   * Supports file.
   * @param filePath
   * @returns
   * @param adapter
   * @param ast
   * @param sourceCode
   * @returns
   */
  supportsFile(filePath: string): boolean {
    const base = filePath.split('/').pop() ?? filePath;
    // Content-based detection for schema files
    if (base === 'schema.prisma' || filePath.endsWith('.prisma')) {
      return true;
    }
    const ext = filePath.split('.').pop()?.toLowerCase() ?? '';
    return this.fileExtensions.includes(`.${ext}`);
  }

  // ── Table references from Prisma client calls ───────────────────────────

  /**
   * Extract table references.
   * @param ast
   * @param adapter
   * @param sourceCode
   * @returns
   */
  extractTableReferences(
    ast: AST,
    adapter: LanguageAdapter,
    sourceCode: string,
  ): OrmTableReference[] {
    // Prisma schema files (.prisma) don't contain query calls — skip
    if (ast.filePath.endsWith('.prisma')) return [];

    const references: OrmTableReference[] = [];

    // Find all call nodes
    const calls = adapter.findNodes(ast, { custom: (n) => adapter.callTarget(n) !== null });
    for (const call of calls) {
      const ref = this.extractPrismaCall(call, adapter, sourceCode);
      if (ref) references.push(ref);
    }

    return references;
  }

  /**
   * Extract table + operation from prisma.modelName.operation() calls.
   * @param adapter
   * @param ast
   * @param sourceCode
   * @returns
   */
  private extractPrismaCall(
    node: any,
    adapter: LanguageAdapter,
    sourceCode: string,
  ): OrmTableReference | null {
    const text = adapter.getNodeText(node, sourceCode);

    // Match prisma.modelName.operation(...) as this call's own callee
    // (`ctx.prisma.user.findMany(…)` too): not a `prisma.user…` inside a
    // string argument, and not again in each call that encloses it.
    const match = text.match(/^(?:[\w$]+\s*\.\s*)*prisma\s*\.\s*(\w+)\s*\.\s*(\w+)\s*\(/);
    if (!match) return null;

    const modelName = match[1]; // e.g. "user"
    const operation = match[2]; // e.g. "findMany"

    // Only handle known CRUD operations
    const usageType = PRISMA_OPERATIONS[operation];
    if (!usageType) return null;

    return {
      table: modelName,
      type: usageType,
      location: node.location.start,
      context: match[0],
    };
  }
}
