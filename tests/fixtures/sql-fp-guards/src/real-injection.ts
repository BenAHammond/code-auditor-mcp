/**
 * TRUE POSITIVE — real SQL injection risk
 * Unsanitized user input `${req.body.name}` in SQL template.
 * Must produce exactly 1 sql-injection-risk violation.
 */

import Database from 'better-sqlite3';

// The request comes from the caller: its body is unsanitized user input.
// (A module-level object of string literals would be a value the code itself
// fixes, which the analyzer rightly reads as value-free.)
interface Request {
  body: { name: string };
}

export function vulnerableQuery(req: Request): void {
  // Provenanced receiver — `new Database()` resolves to the better-sqlite3
  // manifest package (Spec 70 R4), so the dynamic SQL argument is a proven
  // handle and the raw interpolation is flagged.
  const db = new Database(':memory:');
  // Using raw string interpolation with unsanitized user input
  // This is vulnerable to SQL injection — the analyzer MUST flag it
  db.exec(`SELECT * FROM users WHERE name = '${req.body.name}'`);
}
