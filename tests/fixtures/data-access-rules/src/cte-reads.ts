/**
 * unfiltered-query / missing-org-filter through CTEs and rows of bound values.
 *
 * A FROM naming a CTE reads the CTE's rows, so the CTE's own WHERE scopes the
 * read. A derived table of bound values reads no rows at all.
 */
import { getDB } from './fake-db';

// NEAR-MISS NEGATIVE — the CTE filters on the tenant
export function openCount(orgId: string): void {
  const db = getDB();
  db.prepare(`WITH recent AS (SELECT id, closed_at FROM projects WHERE org_id = ?) SELECT count(*) FROM recent`).bind(orgId).all();
}

// TRUE POSITIVE — the CTE reads every tenant's rows
export function allCount(): void {
  const db = getDB();
  db.prepare(`WITH recent AS (SELECT id FROM projects) SELECT count(*) FROM recent`).all();
}

// NEAR-MISS NEGATIVE — the EXISTS filters on the tenant; the derived table holds a bound value
export function hasProject(orgId: string): void {
  const db = getDB();
  db.prepare(`SELECT EXISTS (SELECT 1 FROM projects p WHERE p.org_id = o.org_id) FROM (SELECT ? AS org_id) o`).bind(orgId).all();
}

// TRUE POSITIVE — the EXISTS reads every tenant's rows
export function anyProject(orgId: string): void {
  const db = getDB();
  db.prepare(`SELECT EXISTS (SELECT 1 FROM projects p) FROM (SELECT ? AS org_id) o`).bind(orgId).all();
}
