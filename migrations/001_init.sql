-- Phase 1 schema. Every tenant table carries workspace_id and is protected by
-- row-level security, so a query run for one workspace cannot see another's rows
-- even if application code forgets a WHERE clause.

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'agent_app') then
    create role agent_app login password 'agent_app' nosuperuser nobypassrls;
  end if;
end $$;

create table workspaces (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (length(name) between 1 and 200),
  created_at  timestamptz not null default now()
);

create table api_keys (
  id            uuid primary key default gen_random_uuid(),
  workspace_id  uuid not null references workspaces(id) on delete cascade,
  label         text not null default 'default',
  prefix        text not null,
  key_hash      text not null unique,
  created_at    timestamptz not null default now(),
  last_used_at  timestamptz,
  revoked_at    timestamptz
);
create index api_keys_workspace_idx on api_keys(workspace_id);

create table jobs (
  id            uuid primary key default gen_random_uuid(),
  workspace_id  uuid not null references workspaces(id) on delete cascade,
  type          text not null,
  payload       jsonb not null default '{}',
  status        text not null default 'queued'
                check (status in ('queued','running','done','failed')),
  result        jsonb,
  error         text,
  created_at    timestamptz not null default now(),
  started_at    timestamptz,
  finished_at   timestamptz
);
create index jobs_workspace_idx on jobs(workspace_id, created_at desc);

create table model_calls (
  id             uuid primary key default gen_random_uuid(),
  workspace_id   uuid not null references workspaces(id) on delete cascade,
  job_id         uuid references jobs(id) on delete set null,
  task           text not null,
  provider       text not null,
  model          text not null,
  input_tokens   integer not null default 0,
  output_tokens  integer not null default 0,
  cost_usd       numeric(12,6) not null default 0,
  latency_ms     integer not null default 0,
  ok             boolean not null default true,
  created_at     timestamptz not null default now()
);
create index model_calls_workspace_idx on model_calls(workspace_id, created_at desc);

-- Row-level security: rows are visible only when app.workspace_id matches.
alter table api_keys    enable row level security;
alter table api_keys    force row level security;
alter table jobs        enable row level security;
alter table jobs        force row level security;
alter table model_calls enable row level security;
alter table model_calls force row level security;

create policy tenant_isolation on api_keys
  using (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
create policy tenant_isolation on jobs
  using (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
create policy tenant_isolation on model_calls
  using (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);

-- Key lookup happens before a workspace is known, so it goes through a
-- security-definer function instead of opening the whole table.
create function lookup_api_key(p_hash text)
returns table (key_id uuid, workspace_id uuid)
language sql security definer set search_path = public as $$
  update api_keys set last_used_at = now()
  where key_hash = p_hash and revoked_at is null
  returning id, api_keys.workspace_id;
$$;

grant usage on schema public to agent_app;
grant select, insert, update on workspaces to agent_app;
grant select, insert, update, delete on api_keys, jobs, model_calls to agent_app;
grant execute on function lookup_api_key(text) to agent_app;
