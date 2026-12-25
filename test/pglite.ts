import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";

/** A throwaway in-process Postgres carrying the real supabase/schema.sql. */
export async function makeTestDb(): Promise<PGlite> {
  const db = new PGlite();
  await db.exec(`
    create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth;
    create function auth.uid() returns uuid language sql stable as
      $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    create publication supabase_realtime;
  `);
  await db.exec(readFileSync(join(import.meta.dirname, "../supabase/schema.sql"), "utf8"));
  return db;
}
