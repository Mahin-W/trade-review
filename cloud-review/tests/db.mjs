import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';

export function database() {
  const sqlite = new DatabaseSync(':memory:');
  let batchTail=Promise.resolve();
  const migrations=new URL('../migrations/', import.meta.url);
  for(const filename of readdirSync(migrations).filter(name=>name.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(new URL(filename,migrations),'utf8'));
  }
  const db = {
    prepare(sql) {
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        async first() { return sqlite.prepare(sql).get(...args) ?? null; },
        async all() { return { results: sqlite.prepare(sql).all(...args) }; },
        async run() {
          const statement=sqlite.prepare(sql);
          if(statement.columns().length){const results=statement.all(...args);return {results,meta:{changes:Number(sqlite.prepare('SELECT changes() AS n').get().n)}};}
          const r=statement.run(...args);return {meta:{changes:Number(r.changes)}};
        }
      };
    },
    async batch(statements) {
      const execution=batchTail.then(async()=>{
        sqlite.exec('BEGIN');
        try {
          const results = [];
          for (const statement of statements) results.push(await statement.run());
          sqlite.exec('COMMIT');
          return results;
        } catch (e) { sqlite.exec('ROLLBACK'); throw e; }
      });
      batchTail=execution.catch(()=>{});
      return execution;
    },
    close() { sqlite.close(); }
  };
  return db;
}
