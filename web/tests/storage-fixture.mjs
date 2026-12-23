/** Supabase-owned schema, absent from bare PGlite. Public migrations may depend on it. */
export async function installStorageFixture(db) {
  await db.exec(`
    create schema storage;
    create table storage.buckets(id text primary key, name text, public boolean, file_size_limit bigint);
    create table storage.objects(id text primary key, bucket_id text, name text, metadata jsonb, version text);
    alter table storage.objects enable row level security;
  `);
}
