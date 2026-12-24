/**
 * Schema-rule regression cases: when the table catalog is trustworthy enough
 * to call a reference unknown, and when it is not.
 */
import type { CaseSamples } from './types.js';

/** unknown-table cases: when the catalog is trusted to call a reference unknown. */
export const SCHEMA_CASES: CaseSamples = {
  'unknown-table': {
    valid: [
      {
        name: 'a catalog of tool tables alone (prisma → _prisma_migrations) is no catalog: the guard stays open',
        path: 'signin.ts',
        code: `import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

/** Finds a user by email. */
export async function findUser(email: string) {
  return prisma.user.findFirst({ where: { email } });
}
`,
        ownProject: true,
        dependencies: { '@prisma/client': '6.1.0', prisma: '6.1.0' },
      },
    ],
  },
};
