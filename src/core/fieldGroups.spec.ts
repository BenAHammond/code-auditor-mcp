import { describe, it, expect } from 'vitest';
import { fieldGroups } from './fieldGroups.js';

describe('fieldGroups', () => {
  it('groups by a shared leading word, then by shared trailing words', () => {
    expect(fieldGroups([
      'DomainName', 'HostedZoneName', 'VpcCIDR', 'DesiredNodeCount', 'MinNodeCount', 'MaxNodeCount',
      'DbInstance', 'DbRetainOnDelete', 'DbDeletionProtection', 'DbMaxAllocatedStorage', 'RedisNodeType',
    ])).toEqual([
      { pattern: 'Db*', fields: ['DbInstance', 'DbRetainOnDelete', 'DbDeletionProtection', 'DbMaxAllocatedStorage'] },
      { pattern: '*NodeCount', fields: ['DesiredNodeCount', 'MinNodeCount', 'MaxNodeCount'] },
    ]);
  });

  it('a one-word suffix and a lone field do not group', () => {
    expect(fieldGroups(['DomainName', 'HostedZoneName', 'Region'])).toEqual([]);
  });

  it('snake_case names split on underscores', () => {
    expect(fieldGroups(['db_host', 'db_port', 'cache'])).toEqual([{ pattern: 'db*', fields: ['db_host', 'db_port'] }]);
  });
});
