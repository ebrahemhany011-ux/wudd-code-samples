-- ---------------------------------------------------------------------------
-- skip-locked-queue.sql
--
-- A durable job queue that lives entirely in Postgres.
--
-- Several workers pull from one table: some are short-lived serverless
-- functions, some are long-running processes on a small box. Without a broker
-- in front, the queue itself has to answer three questions correctly under
-- load:
--
--   1. Can two workers ever pick up the same job?
--   2. What happens to a job whose worker died halfway through?
--   3. How does a retry wait without blocking anyone else?
--
-- The answers here are: one atomic claim statement, a lease, and run_after.
-- ---------------------------------------------------------------------------

create table if not exists jobs (
  id            bigserial   primary key,
  kind          text        not null,
  payload       jsonb       not null default '{}'::jsonb,
  status        text        not null default 'queued'
                            check (status in ('queued', 'running', 'done', 'failed')),
  attempts      integer     not null default 0,
  max_attempts  integer     not null default 5,
  run_after     timestamptz not null default now(),
  locked_until  timestamptz,
  locked_by     text,
  last_error    text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

-- Partial indexes on purpose: only rows a worker can actually take are
-- indexed, so the claim stays cheap when the table holds millions of
-- finished jobs.
create index if not exists jobs_claimable_idx
  on jobs (run_after, id) where status = 'queued';

create index if not exists jobs_expired_lease_idx
  on jobs (locked_until) where status = 'running';

-- ---------------------------------------------------------------------------
-- Claim
--
-- One statement does everything: pick rows, lock them, move them to running,
-- bump attempts, and hand them back. Because the select and the update are the
-- same statement, there is no window where a row is chosen but not yet owned.
--
-- `for update skip locked` is the important part. A plain `for update` would
-- make every worker queue behind whichever row another worker is touching, so
-- adding workers would stop adding throughput. With skip locked, each worker
-- walks past locked rows and takes the next free one.
-- ---------------------------------------------------------------------------
create or replace function claim_jobs(
  p_worker text,
  p_limit  integer  default 1,
  p_lease  interval default interval '2 minutes'
) returns setof jobs
language plpgsql
as $$
begin
  return query
  with picked as (
    select j.id
      from jobs j
     where j.status = 'queued'
       and j.run_after <= now()
     order by j.run_after, j.id
     limit greatest(p_limit, 1)
     for update skip locked
  )
  update jobs j
     set status       = 'running',
         locked_by    = p_worker,
         locked_until = now() + p_lease,
         attempts     = j.attempts + 1,
         updated_at   = now()
    from picked
   where j.id = picked.id
  returning j.*;
end;
$$;

-- ---------------------------------------------------------------------------
-- Finish
-- ---------------------------------------------------------------------------
create or replace function complete_job(p_id bigint, p_result jsonb default null)
returns void
language sql
as $$
  update jobs
     set status       = 'done',
         payload      = case when p_result is null then payload
                             else payload || jsonb_build_object('result', p_result) end,
         locked_until = null,
         locked_by    = null,
         last_error   = null,
         updated_at   = now()
   where id = p_id
     and status = 'running';
$$;

-- ---------------------------------------------------------------------------
-- Fail
--
-- Retry policy is data on the row, not code: attempts and max_attempts decide
-- the outcome, and the wait grows exponentially (30s, 60s, 120s, ...) capped at
-- 30 minutes so a persistent outage does not turn into a hot loop.
-- ---------------------------------------------------------------------------
create or replace function fail_job(p_id bigint, p_error text)
returns text
language plpgsql
as $$
declare
  v_attempts     integer;
  v_max_attempts integer;
  v_delay        interval;
  v_status       text;
begin
  select attempts, max_attempts into v_attempts, v_max_attempts
    from jobs where id = p_id for update;

  if not found then
    return 'missing';
  end if;

  if v_attempts >= v_max_attempts then
    v_status := 'failed';
  else
    v_status := 'queued';
    v_delay  := least(
      interval '30 seconds' * power(2, greatest(v_attempts - 1, 0)),
      interval '30 minutes'
    );
  end if;

  update jobs
     set status       = v_status,
         run_after    = case when v_status = 'queued' then now() + v_delay else run_after end,
         locked_until = null,
         locked_by    = null,
         last_error   = left(coalesce(p_error, 'unknown error'), 2000),
         updated_at   = now()
   where id = p_id;

  return v_status;
end;
$$;

-- ---------------------------------------------------------------------------
-- Reap
--
-- A worker that is killed (deploy, OOM, dead box) never calls complete_job or
-- fail_job, so its row would sit in 'running' forever. The lease makes that
-- visible: once locked_until has passed, the job is fair game again.
--
-- This is also why the lease must be longer than the slowest honest job, and
-- why a long job should extend its own lease instead of holding a huge one.
-- ---------------------------------------------------------------------------
create or replace function reap_expired_jobs()
returns integer
language plpgsql
as $$
declare
  v_count integer;
begin
  with expired as (
    update jobs
       set status       = 'queued',
           locked_until = null,
           locked_by    = null,
           last_error   = 'lease expired',
           updated_at   = now()
     where status = 'running'
       and locked_until < now()
    returning 1
  )
  select count(*) into v_count from expired;

  return v_count;
end;
$$;
