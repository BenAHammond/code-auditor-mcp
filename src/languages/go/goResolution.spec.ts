import { describe, it, expect } from 'vitest';
import { defaultPackageName } from './goResolution.js';

describe('defaultPackageName (goimports ImportPathToAssumedName)', () => {
  it.each([
    ['fmt', 'fmt'],
    ['database/sql', 'sql'],
    ['github.com/jackc/pgx/v5', 'pgx'],
    ['github.com/jackc/pgx/v5/pgxpool', 'pgxpool'],
    ['github.com/go-chi/chi/v5', 'chi'],
    ['gopkg.in/yaml.v3', 'yaml'],
    ['github.com/redis/go-redis/v9', 'redis'],
    ['github.com/mattn/go-sqlite3', 'sqlite3'],
    ['github.com/aws/aws-sdk-go-v2/config', 'config'],
    ['github.com/aws/aws-sdk-go-v2', 'aws'],
  ])('%s → %s', (path, name) => {
    expect(defaultPackageName(path)).toBe(name);
  });
});
