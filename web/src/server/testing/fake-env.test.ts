import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { fakeD1 } from './fake-env';

describe('fakeD1 changes', () => {
  function db() {
    const sqlite = new Database(':memory:');
    sqlite.exec(`CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT);
      CREATE TABLE log (id INTEGER PRIMARY KEY AUTOINCREMENT, note TEXT);
      CREATE TRIGGER t_log AFTER UPDATE ON t BEGIN
        INSERT INTO log (note) VALUES ('a'); INSERT INTO log (note) VALUES ('b');
      END;
      INSERT INTO t (id, v) VALUES (1, 'x'), (2, 'x'), (3, 'y');`);
    return fakeD1(sqlite);
  }

  test('a write counts its own rows, not the rows its triggers wrote', async () => {
    const d1 = db();
    expect((await d1.prepare(`UPDATE t SET v = 'z' WHERE v = ?`).bind('x').run()).meta.changes).toBe(2);
    expect(d1.prepare(`UPDATE t SET v = 'w' WHERE id = 3`).runSync().meta.changes).toBe(1);
  });

  test('a statement that writes nothing reports 0, not the last write', async () => {
    const d1 = db();
    await d1.prepare(`UPDATE t SET v = 'z'`).run();
    expect((await d1.prepare(`SELECT 1`).run()).meta.changes).toBe(0);
    expect((await d1.prepare(`WITH x AS (SELECT 1 AS n) SELECT n FROM x`).run()).meta.changes).toBe(0);
    expect((await d1.prepare(`UPDATE t SET v = 'q' WHERE id = 99`).run()).meta.changes).toBe(0);
    expect(d1.prepare(`CREATE TABLE u (id INTEGER)`).runSync().meta.changes).toBe(0);
  });

  test('a write behind a WITH counts its rows', async () => {
    const d1 = db();
    const r = await d1.prepare(`WITH ids AS (SELECT id FROM t WHERE v = 'x') UPDATE t SET v = 'z' WHERE id IN ids`).run();
    expect(r.meta.changes).toBe(2);
  });

  test('RETURNING gives the rows and the same count', async () => {
    const r = await db().prepare(`DELETE FROM t WHERE v = 'x' RETURNING id`).run();
    expect(r.results).toHaveLength(2);
    expect(r.meta.changes).toBe(2);
  });
});
