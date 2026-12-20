-- Phase 7: website chat assistant.
create table chat_sites (
  id                uuid primary key default gen_random_uuid(),
  workspace_id      uuid not null references workspaces(id) on delete cascade,
  profile_id        uuid not null references business_profiles(id) on delete cascade,
  name              text not null,
  site_key          text not null unique,                 -- public; safe to put in page source
  allowed_domains   text[] not null default '{}',
  allow_no_origin   boolean not null default false,       -- native apps send no Origin header
  status            text not null default 'active' check (status in ('active','paused')),
  assistant_name    text not null default 'Assistant',
  greeting          text not null default 'Hi! Ask me anything about our business.',
  color             text not null default '#1f6feb' check (color ~ '^#[0-9a-fA-F]{6}$'),
  notice            text not null default 'You are chatting with an AI assistant. Chats are saved so the team can follow up.',
  daily_message_cap integer not null default 500 check (daily_message_cap between 1 and 100000),
  retention_days    integer not null default 90 check (retention_days between 1 and 730),
  created_at        timestamptz not null default now()
);

create table chat_conversations (
  id           uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  site_id      uuid not null references chat_sites(id) on delete cascade,
  visitor_id   text not null,
  page_url     text,
  started_at   timestamptz not null default now(),
  last_at      timestamptz not null default now(),
  messages     integer not null default 0
);
create index chat_conv_site_idx on chat_conversations(site_id, last_at desc);

create table chat_messages (
  id              uuid primary key default gen_random_uuid(),
  workspace_id    uuid not null references workspaces(id) on delete cascade,
  conversation_id uuid not null references chat_conversations(id) on delete cascade,
  role            text not null check (role in ('visitor','assistant')),
  text            text not null,
  answered        boolean,                                -- assistant only: false when it had no answer
  meta            jsonb not null default '{}',
  created_at      timestamptz not null default now()
);
create index chat_msg_conv_idx on chat_messages(conversation_id, created_at);

create table chat_leads (
  id              uuid primary key default gen_random_uuid(),
  workspace_id    uuid not null references workspaces(id) on delete cascade,
  site_id         uuid not null references chat_sites(id) on delete cascade,
  conversation_id uuid not null unique references chat_conversations(id) on delete cascade,
  name            text,
  email           text,
  phone           text,
  message         text,
  status          text not null default 'new' check (status in ('new','contacted','closed')),
  created_at      timestamptz not null default now()
);

do $$
declare t text;
begin
  foreach t in array array['chat_sites','chat_conversations','chat_messages','chat_leads'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format($p$create policy tenant_isolation on %I
      using (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
      with check (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)$p$, t);
    execute format('grant select, insert, update, delete on %I to agent_app', t);
  end loop;
end $$;

-- Visitors have no API key, only the public site key, so the public routes find the
-- site (and so the client) through this function and then work inside that client only.
create function chat_site_by_key(p_key text) returns setof chat_sites
language sql security definer set search_path = public as $$
  select * from chat_sites where site_key = p_key;
$$;

-- Old chats are deleted after each site's retention period.
create function chat_purge(p_now timestamptz default now()) returns integer
language plpgsql security definer set search_path = public as $$
declare n integer;
begin
  delete from chat_conversations c using chat_sites s
    where s.id = c.site_id and c.last_at < p_now - make_interval(days => s.retention_days);
  get diagnostics n = row_count;
  return n;
end $$;
grant execute on function chat_site_by_key(text), chat_purge(timestamptz) to agent_app;
