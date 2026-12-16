import { Pool } from 'pg';
const db = new Pool();
export class Repo {
  async byId(id: string) { return db.query('SELECT a FROM t WHERE id = ' + id); }
}
