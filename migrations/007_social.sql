-- Phase 6: daily social monitoring and approved comments.
create table social_accounts (
  id               uuid primary key default gen_random_uuid(),
  workspace_id     uuid not null references workspaces(id) on delete cascade,
  profile_id       uuid references business_profiles(id) on delete set null,
  lead_id          uuid references leads(id) on delete set null,
  platform         text not null check (platform in ('instagram','facebook','x','web')),
  role             text not null check (role in ('own','watch')),   -- own: the client's account; watch: someone else's
  handle           text not null,                                    -- username, page id, or feed url for 'web'
  url              text,
  platform_user_id text,                                             -- Instagram user id / Facebook page id / X user id
  token_enc        text,                                             -- encrypted access token (own accounts)
  status           text not null default 'active' check (status in ('active','needs_connection','paused','error')),
  allow_ai_replies boolean not null default false,                   -- X only: client confirms X's written approval
  daily_draft_cap  integer not null default 10 check (daily_draft_cap between 1 and 100),
  daily_post_cap   integer not null default 10 check (daily_post_cap between 1 and 100),
  timezone         text not null default 'Africa/Lagos',
  last_polled_at   timestamptz,
  last_error       text,
  created_at       timestamptz not null default now()
);
create unique index social_accounts_unique on social_accounts(workspace_id, platform, lower(handle));

create table social_posts (
  id           uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  account_id   uuid not null references social_accounts(id) on delete cascade,
  external_id  text not null,
  url          text,
  author       text,
  text         text not null default '',
  posted_at    timestamptz,
  fetched_at   timestamptz not null default now(),
  unique (account_id, external_id)
);

create table social_comments (
  id           uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  account_id   uuid not null references social_accounts(id) on delete cascade,
  post_id      uuid not null references social_posts(id) on delete cascade,
  external_id  text not null,
  author       text,
  text         text not null,
  posted_at    timestamptz,
  category     text check (category in ('praise','question','complaint','spam','abuse','other')),
  status       text not null default 'new' check (status in ('new','drafted','skipped','replied')),
  skip_reason  text,
  fetched_at   timestamptz not null default now(),
  unique (account_id, external_id)
);

-- One row per proposed reply (to a comment on the client's own post) or comment
-- (on someone else's post). Replies post automatically after approval where the
-- platform allows it; comments on other accounts are always posted by hand.
create table social_actions (
  id                 uuid primary key default gen_random_uuid(),
  workspace_id       uuid not null references workspaces(id) on delete cascade,
  account_id         uuid not null references social_accounts(id) on delete cascade,
  kind               text not null check (kind in ('reply','comment')),
  post_id            uuid not null references social_posts(id) on delete cascade,
  comment_id         uuid references social_comments(id) on delete cascade,
  body               text not null,
  original_body      text not null,
  edited             boolean not null default false,
  facts              jsonb not null default '[]',
  claims             jsonb not null default '[]',
  flags              jsonb not null default '[]',
  generator          text not null default 'template',
  status             text not null default 'pending' check (status in ('pending','approved','posted','manual_ready','manual_done','rejected','failed')),
  reject_reason      text,
  posted_external_id text,
  attempts           integer not null default 0,
  error              text,
  created_at         timestamptz not null default now(),
  decided_at         timestamptz,
  posted_at          timestamptz
);
create unique index social_actions_one_per_comment on social_actions(comment_id) where comment_id is not null and status <> 'rejected';
create unique index social_actions_one_per_post on social_actions(post_id) where kind = 'comment' and status <> 'rejected';
create index social_actions_queue on social_actions(workspace_id, status, created_at);

do $$
declare t text;
begin
  foreach t in array array['social_accounts','social_posts','social_comments','social_actions'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format($p$create policy tenant_isolation on %I
      using (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)
      with check (workspace_id = nullif(current_setting('app.workspace_id', true), '')::uuid)$p$, t);
    execute format('grant select, insert, update, delete on %I to agent_app', t);
  end loop;
end $$;

-- The scheduler runs across all clients, so it asks which accounts have work.
create function social_due_accounts(p_now timestamptz default now()) returns table (account_id uuid, workspace_id uuid)
language sql security definer set search_path = public as $$
  select id, workspace_id from social_accounts
  where status = 'active' and (last_polled_at is null or last_polled_at <= p_now - interval '20 hours');
$$;
create function social_postable(p_now timestamptz default now()) returns table (workspace_id uuid, account_id uuid)
language sql security definer set search_path = public as $$
  select distinct a.workspace_id, a.account_id from social_actions a join social_accounts s on s.id = a.account_id
  where a.status = 'approved' and s.status = 'active' and a.attempts < 3;
$$;
grant execute on function social_due_accounts(timestamptz), social_postable(timestamptz) to agent_app;
