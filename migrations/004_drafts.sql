-- Phase 4: drafts and the approval queue.
alter table leads add column excerpt text;

create table drafts (
  id             uuid primary key default gen_random_uuid(),
  workspace_id   uuid not null references workspaces(id) on delete cascade,
  profile_id     uuid not null references business_profiles(id) on delete cascade,
  lead_id        uuid not null references leads(id) on delete cascade,
  channel        text not null check (channel in ('email','dm')),
  subject        text,
  body           text not null,
  original_subject text,
  original_body  text not null,
  edited         boolean not null default false,
  facts          jsonb not null default '[]',   -- numbered facts the writer was given, each with its source page
  claims         jsonb not null default '[]',   -- statements in the draft, each tied to fact ids
  flags          jsonb not null default '[]',   -- problems found by the checks
  ctx            jsonb not null default '{}',   -- what the checks need to run again after an edit
  generator      text not null,                 -- model name, or 'template'
  status         text not null default 'pending' check (status in ('pending','approved','rejected','superseded')),
  decided_at     timestamptz,
  decided_by_key uuid,
  reject_reason  text,
  created_at     timestamptz not null default now()
);
create index drafts_queue_idx on drafts(profile_id, status, created_at);
create index drafts_lead_idx on drafts(lead_id);

alter table drafts enable row level security;
alter table drafts force row level security;
create policy tenant_isolation on drafts
  using (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
  with check (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid);
grant select, insert, update, delete on drafts to agent_app;
