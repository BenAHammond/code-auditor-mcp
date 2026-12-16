import { Pool } from 'pg';
export class Repo {
  constructor(private db: Pool) {}
  async byId(id: string) { return this.db.query('SELECT a FROM t WHERE id = ' + id); }
}
