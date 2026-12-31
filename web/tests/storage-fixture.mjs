/** Supabase-owned schema and role required by public migrations and absent from bare PGlite. */
export async function installStorageFixture(db) {
  await db.exec(`
    create role supabase_auth_admin;
    create schema storage;
    create table storage.buckets(id text primary key, name text, public boolean, file_size_limit bigint);
    create table storage.objects(id text primary key, bucket_id text, name text, metadata jsonb, version text);
    alter table storage.objects enable row level security;
  `);
}
