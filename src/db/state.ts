import { Database } from "sqlite";

/** A value the service keeps between runs. */
export async function getState(db: Database, name: string) {
  const row = await db.get<{ value: string }>(`SELECT value FROM serviceState WHERE name = $name`, {
    $name: name,
  });
  return row?.value;
}

export async function setState(db: Database, name: string, value: string) {
  await db.run(
    `INSERT INTO serviceState (name, value) VALUES ($name, $value)
    ON CONFLICT (name) DO UPDATE SET value = excluded.value`,
    { $name: name, $value: value },
  );
}
