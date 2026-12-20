-- Phase 5: sending domains, outbox, replies, platform-wide suppression.
create table sending_domains (
  id               uuid primary key default gen_random_uuid(),
  workspace_id     uuid not null references workspaces(id) on delete cascade,
  domain           text not null,
  from_email       text not null,
  from_name        text not null,
  postal_address   text not null,
  timezone         text not null default 'Africa/Lagos',
  dkim_selector    text not null,
  dkim_public      text not null,          -- base64 DER, goes in the DNS record
  dkim_private_enc text not null,          -- encrypted with SECRET_KEY
  imap_enc         text,                   -- encrypted mailbox settings for reply capture
  status           text not null default 'pending' check (status in ('pending','verified','paused')),
  checks           jsonb not null default '{}',
  paused_reason    text,
  daily_cap_max    integer not null default 100 check (daily_cap_max between 1 and 1000),
  warmup_start     date not null default current_date,
  verified_at      timestamptz,
  created_at       timestamptz not null default now(),
  unique (workspace_id, domain)
);

create table messages (
  id             uuid primary key default gen_random_uuid(),
  workspace_id   uuid not null references workspaces(id) on delete cascade,
  draft_id       uuid not null unique references drafts(id) on delete cascade,
  lead_id        uuid not null references leads(id) on delete cascade,
  domain_id      uuid not null references sending_domains(id) on delete cascade,
  to_email       text not null,
  subject        text not null,
  body_text      text not null,
  message_id     text not null unique,     -- RFC Message-ID we put on the email
  unsub_token    text not null,
  status         text not null default 'queued'
                 check (status in ('queued','sent','dry_run','failed','bounced','complained','blocked')),
  attempts       integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  last_error     text,
  sent_at        timestamptz,
  created_at     timestamptz not null default now()
);
create index messages_queue_idx on messages(domain_id, status, next_attempt_at);
create index messages_to_idx on messages(workspace_id, to_email);

create table replies (
  id             uuid primary key default gen_random_uuid(),
  workspace_id   uuid not null references workspaces(id) on delete cascade,
  message_id     uuid references messages(id) on delete set null,
  lead_id        uuid references leads(id) on delete set null,
  from_email     text not null,
  subject        text,
  body_text      text not null,
  raw_message_id text not null,
  category       text not null check (category in ('interested','question','not_now','not_interested','unsubscribe','auto_reply','bounce','complaint','other')),
  category_by    text not null,            -- rule, model or client
  confidence     real,
  received_at    timestamptz not null default now(),
  unique (workspace_id, raw_message_id)
);
create index replies_ws_idx on replies(workspace_id, received_at desc);

do $$
declare t text;
begin
  foreach t in array array['sending_domains','messages','replies'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format($p$create policy tenant_isolation on %I
      using (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
      with check (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)$p$, t);
    execute format('grant select, insert, update, delete on %I to agent_app', t);
  end loop;
end $$;

-- The sender runs across all clients, so it asks for the domains that have work
-- through a function instead of being allowed to read every client's tables.
create function sendable_domains() returns table (domain_id uuid, workspace_id uuid)
language sql security definer set search_path = public as $$
  select d.id, d.workspace_id from sending_domains d
  where d.status = 'verified'
    and exists (select 1 from messages m where m.domain_id = d.id and m.status = 'queued' and m.next_attempt_at <= now());
$$;

create function mailbox_domains() returns table (domain_id uuid, workspace_id uuid, imap_enc text)
language sql security definer set search_path = public as $$
  select id, workspace_id, imap_enc from sending_domains where imap_enc is not null and status <> 'pending';
$$;

-- A platform-wide opt-out (unsubscribe, hard bounce, legal request) must reach
-- every client's existing leads and queued mail, not only future discovery.
create function apply_global_dnc(p_kind text, p_value text) returns integer
language plpgsql security definer set search_path = public as $$
declare n integer := 0; k integer;
begin
  if p_kind = 'email' then
    update leads set status = 'suppressed', suppressed_by = 'email ' || p_value
      where status <> 'suppressed' and emails @> jsonb_build_array(jsonb_build_object('value', p_value));
    get diagnostics k = row_count; n := n + k;
    update messages set status = 'blocked', last_error = 'do-not-contact' where status = 'queued' and lower(to_email) = p_value;
  elsif p_kind = 'domain' then
    update leads set status = 'suppressed', suppressed_by = 'domain ' || p_value where status <> 'suppressed' and domain = p_value;
    get diagnostics k = row_count; n := n + k;
    update messages set status = 'blocked', last_error = 'do-not-contact' where status = 'queued' and lower(split_part(to_email, '@', 2)) = p_value;
  end if;
  return n;
end $$;

grant execute on function sendable_domains(), mailbox_domains(), apply_global_dnc(text, text) to agent_app;
