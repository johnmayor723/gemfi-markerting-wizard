-- Phase 3: leads and the do-not-contact list.
create table leads (
  id            uuid primary key default gen_random_uuid(),
  workspace_id  uuid not null references workspaces(id) on delete cascade,
  profile_id    uuid not null references business_profiles(id) on delete cascade,
  name          text not null,
  domain        text not null,
  url           text not null,
  emails        jsonb not null default '[]',
  phones        jsonb not null default '[]',
  socials       jsonb not null default '{}',
  description   text,
  source        text not null,
  source_url    text,
  status        text not null default 'new' check (status in ('new','approved','rejected','suppressed')),
  suppressed_by text,
  score         integer,
  score_detail  jsonb,
  embedding     real[],
  created_at    timestamptz not null default now(),
  unique (profile_id, domain)
);
create index leads_profile_score_idx on leads(profile_id, score desc);

-- workspace_id null = global entry (unsubscribes, written by the system or an admin);
-- otherwise the entry only applies to that client's own leads, so one client
-- can't block another client's prospects.
create table do_not_contact (
  id            uuid primary key default gen_random_uuid(),
  workspace_id  uuid references workspaces(id) on delete cascade,
  kind          text not null check (kind in ('email','domain','phone')),
  value         text not null,
  reason        text,
  created_at    timestamptz not null default now()
);
create unique index do_not_contact_unique on do_not_contact((coalesce(workspace_id::text,'')), kind, value);

alter table leads enable row level security;
alter table leads force row level security;
create policy tenant_isolation on leads
  using (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);

alter table do_not_contact enable row level security;
alter table do_not_contact force row level security;
create policy dnc_read on do_not_contact for select
  using (workspace_id is null or workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
create policy dnc_write on do_not_contact for insert
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid
              or (workspace_id is null and current_setting('app.admin', true) = '1'));
create policy dnc_delete on do_not_contact for delete
  using (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);

grant select, insert, update, delete on leads, do_not_contact to agent_app;
