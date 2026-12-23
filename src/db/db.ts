import sqlite3 from "sqlite3";
import { Database, open } from "sqlite";
import config from "../../config/config";

let db: Database | null = null;

export default async function getDb(forceReopen: boolean = false) {
  if (db && !forceReopen) {
    return db;
  }

  db = await open({
    filename: config.env === "test" ? ":memory:" : "./database.db",
    driver: sqlite3.Database,
  });
  await db.migrate();

  if (config.env === "development") {
    sqlite3.verbose();
  }

  return db;
}

let queue: Promise<unknown> = Promise.resolve();

/**
 * Runs `work` after every earlier call has finished. For steps that read and
 * then write, where two requests must not interleave.
 */
export function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  const result = queue.then(work, work);
  queue = result.catch(() => undefined);
  return result;
}
