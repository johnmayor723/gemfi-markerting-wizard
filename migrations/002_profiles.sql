-- Phase 2: business profiles. Embeddings are stored as real[] because pgvector
-- is not installed in the dev workspace; swap the column to vector later.
create table business_profiles (
  id            uuid primary key default gen_random_uuid(),
  workspace_id  uuid not null references workspaces(id) on delete cascade,
  source_url    text not null,
  status        text not null default 'queued' check (status in ('queued','building','ready','failed')),
  profile       jsonb,
  error         text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index business_profiles_ws_idx on business_profiles(workspace_id, created_at desc);

create table profile_pages (
  id            uuid primary key default gen_random_uuid(),
  workspace_id  uuid not null references workspaces(id) on delete cascade,
  profile_id    uuid not null references business_profiles(id) on delete cascade,
  url           text not null,
  title         text,
  text          text not null,
  fetched_at    timestamptz not null default now()
);
create index profile_pages_profile_idx on profile_pages(profile_id);

create table profile_chunks (
  id            uuid primary key default gen_random_uuid(),
  workspace_id  uuid not null references workspaces(id) on delete cascade,
  profile_id    uuid not null references business_profiles(id) on delete cascade,
  page_id       uuid not null references profile_pages(id) on delete cascade,
  chunk_index   integer not null,
  text          text not null,
  embedding     real[] not null
);
create index profile_chunks_profile_idx on profile_chunks(profile_id);

do $$
declare t text;
begin
  foreach t in array array['business_profiles','profile_pages','profile_chunks'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format($p$create policy tenant_isolation on %I
      using (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
      with check (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)$p$, t);
    execute format('grant select, insert, update, delete on %I to agent_app', t);
  end loop;
end $$;
