-- The sender passes in the time it is acting at, so retries and tests use one clock.
drop function sendable_domains();
create function sendable_domains(p_now timestamptz default now()) returns table (domain_id uuid, workspace_id uuid)
language sql security definer set search_path = public as $$
  select d.id, d.workspace_id from sending_domains d
  where d.status = 'verified'
    and exists (select 1 from messages m where m.domain_id = d.id and m.status = 'queued' and m.next_attempt_at <= p_now);
$$;
grant execute on function sendable_domains(timestamptz) to agent_app;
