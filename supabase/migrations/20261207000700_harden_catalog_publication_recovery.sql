begin;

alter table catalog_import.publication_plans add column snapshot_removed_at timestamptz;
create index publication_plan_cleanup_idx
    on catalog_import.publication_plans (actor, expires_at, plan_id)
    where snapshot_removed_at is null;

-- A published building can lose its BIN before an operator unpublishes it.
alter table catalog_import.publication_event_buildings alter column bin drop not null;

create table catalog_import.publication_batch_receipts (
    plan_id uuid not null references catalog_import.publication_plans,
    batch integer not null check (batch >= 0),
    operation_id uuid not null unique,
    primary key (plan_id, batch)
);
alter table catalog_import.publication_batch_receipts enable row level security;
revoke all on catalog_import.publication_batch_receipts
    from public, anon, authenticated, service_role, renttruth_catalog_reader, renttruth_catalog_publisher;
grant select, insert on catalog_import.publication_batch_receipts to renttruth_catalog_publication_writer;
create policy publication_batch_receipts_writer_access
    on catalog_import.publication_batch_receipts for all
    to renttruth_catalog_publication_writer using (true) with check (true);

create function catalog_import.check_publication_target()
returns void language plpgsql set search_path = pg_catalog as $function$
begin
    if current_database() = 'renttruth_full_catalog' then
        raise exception 'The protected renttruth_full_catalog database is never a publication target';
    end if;
end;
$function$;
revoke all on function catalog_import.check_publication_target() from public;
grant execute on function catalog_import.check_publication_target() to renttruth_catalog_publication_writer;

alter function catalog_import.create_publication_plan(text, text, integer, uuid)
    rename to build_publication_snapshot;
alter function catalog_import.seal_publication_plan(uuid, text, text, text)
    rename to finalize_publication_snapshot;
alter function catalog_import.apply_publication_plan_batch(uuid, integer, uuid, text, integer, text, jsonb)
    rename to write_publication_batch;
alter function catalog_import.record_publication_plan_failure(uuid, uuid, integer, integer, text, text)
    rename to log_publication_batch_failure;

revoke all on function
    catalog_import.build_publication_snapshot(text, text, integer, uuid),
    catalog_import.finalize_publication_snapshot(uuid, text, text, text),
    catalog_import.write_publication_batch(uuid, integer, uuid, text, integer, text, jsonb),
    catalog_import.log_publication_batch_failure(uuid, uuid, integer, integer, text, text)
from renttruth_catalog_publisher;

grant create on schema catalog_import to renttruth_catalog_publication_writer;

create function catalog_import.create_publication_plan(
    p_action text, p_target_database text, p_candidate_limit integer,
    p_compensates_operation_id uuid default null
)
returns table (
    plan_id uuid, action text, target_database text, rules_version integer,
    import_run_id uuid, import_snapshot_sha256 text, source_version bigint,
    publication_version bigint, candidate_count bigint, excluded_count bigint,
    exclusion_reasons jsonb, candidate_limit integer, compensates_operation_id uuid,
    created_at timestamptz, expires_at timestamptz
)
language plpgsql security definer set search_path = pg_catalog as $function$
begin
    perform catalog_import.check_publication_target();
    return query select * from catalog_import.build_publication_snapshot(
        p_action, p_target_database, p_candidate_limit, p_compensates_operation_id
    );
end;
$function$;
alter function catalog_import.create_publication_plan(text, text, integer, uuid)
    owner to renttruth_catalog_publication_writer;

create function catalog_import.seal_publication_plan(uuid, text, text, text)
returns void language plpgsql security definer set search_path = pg_catalog as $function$
begin
    perform catalog_import.check_publication_target();
    perform catalog_import.finalize_publication_snapshot($1, $2, $3, $4);
end;
$function$;
alter function catalog_import.seal_publication_plan(uuid, text, text, text)
    owner to renttruth_catalog_publication_writer;

create function catalog_import.read_publication_batch_receipt(
    p_plan_id uuid, p_batch integer, p_database text, p_count integer, p_sha256 text
)
returns uuid language sql security definer set search_path = pg_catalog as $function$
    select receipt.operation_id
    from catalog_import.publication_batch_receipts receipt
    join catalog_import.publication_plans plan using (plan_id)
    where receipt.plan_id = p_plan_id and receipt.batch = p_batch
      and plan.actor = session_user and plan.target_database = current_database()
      and plan.target_database = p_database and plan.checksum = p_sha256
      and p_count = least(plan.candidate_limit,
          plan.candidate_count - p_batch::bigint * plan.candidate_limit);
$function$;
alter function catalog_import.read_publication_batch_receipt(uuid, integer, text, integer, text)
    owner to renttruth_catalog_publication_writer;

create function catalog_import.apply_publication_plan_batch(
    p_plan_id uuid, p_batch integer, p_operation_id uuid, p_confirmed_database text,
    p_confirmed_count integer, p_confirmed_sha256 text, p_candidates jsonb
)
returns integer language plpgsql security definer set search_path = pg_catalog as $function$
declare
    selected_plan catalog_import.publication_plans%rowtype;
    state_version catalog_import.publication_catalog_state%rowtype;
    updated_count integer;
begin
    perform catalog_import.check_publication_target();
    perform pg_advisory_xact_lock(20361203, 1);
    select plan.* into selected_plan
    from catalog_import.publication_plans plan
    where plan.plan_id = p_plan_id and plan.actor = session_user
    for update;
    if not found or selected_plan.status not in ('ready', 'applying')
       or selected_plan.expires_at <= clock_timestamp()
       or selected_plan.target_database is distinct from current_database()
       or selected_plan.target_database is distinct from p_confirmed_database
       or selected_plan.checksum is null
       or selected_plan.checksum is distinct from p_confirmed_sha256
       or selected_plan.next_batch is distinct from p_batch
       or p_operation_id is null or p_confirmed_count is null or p_confirmed_count < 1
       or p_confirmed_count <> least(selected_plan.candidate_limit,
           selected_plan.candidate_count - p_batch::bigint * selected_plan.candidate_limit) then
        raise exception 'Publication plan confirmation, status, or batch is invalid';
    end if;

    select * into strict state_version
    from catalog_import.publication_catalog_state where singleton for update;
    if state_version.source_version <> selected_plan.source_version
       or state_version.publication_version <> selected_plan.expected_publication_version
       or exists (
           select 1 from catalog_import.publication_plan_rows row
           left join public.buildings building on building.id = row.building_id
           where row.plan_id = p_plan_id and row.eligible
             and row.candidate_ordinal > p_batch::bigint * selected_plan.candidate_limit
             and row.candidate_ordinal <= (p_batch::bigint + 1) * selected_plan.candidate_limit
             and (building.id is null or building.published_at is distinct from row.expected_published_at)
       ) then
        update catalog_import.publication_plans set status = 'stale' where plan_id = p_plan_id;
        -- Return a rejection so the caller can commit the stale status.
        return -1;
    end if;

    if jsonb_typeof(p_candidates) is distinct from 'array' or exists (
        select 1 from jsonb_to_recordset(p_candidates) candidate(state_sha256 text)
        where candidate.state_sha256 is null
    ) then
        raise exception 'Publication candidate fingerprints are required';
    end if;

    updated_count := catalog_import.write_publication_batch(
        p_plan_id, p_batch, p_operation_id, p_confirmed_database,
        p_confirmed_count, p_confirmed_sha256, p_candidates
    );
    insert into catalog_import.publication_batch_receipts (plan_id, batch, operation_id)
    values (p_plan_id, p_batch, p_operation_id);
    return updated_count;
end;
$function$;
alter function catalog_import.apply_publication_plan_batch(uuid, integer, uuid, text, integer, text, jsonb)
    owner to renttruth_catalog_publication_writer;

create function catalog_import.record_publication_plan_failure(uuid, uuid, integer, integer, text, text)
returns void language plpgsql security definer set search_path = pg_catalog as $function$
begin
    perform catalog_import.check_publication_target();
    perform pg_advisory_xact_lock(20361203, 1);
    perform catalog_import.log_publication_batch_failure($1, $2, $3, $4, $5, $6);
end;
$function$;
alter function catalog_import.record_publication_plan_failure(uuid, uuid, integer, integer, text, text)
    owner to renttruth_catalog_publication_writer;

create function catalog_import.clean_expired_publication_snapshot()
returns table (plan_id uuid, removed_rows bigint, complete boolean)
language plpgsql security definer set search_path = pg_catalog as $function$
declare
    selected_id uuid;
    deleted_count bigint;
    finished boolean;
begin
    perform catalog_import.check_publication_target();
    perform pg_advisory_xact_lock(20361203, 1);
    select plan.plan_id into selected_id
    from catalog_import.publication_plans plan
    where plan.actor = session_user and plan.expires_at <= clock_timestamp()
      and plan.snapshot_removed_at is null
    order by plan.expires_at, plan.plan_id
    limit 1 for update;
    if not found then
        return;
    end if;

    with page as (
        select row.ordinal from catalog_import.publication_plan_rows row
        where row.plan_id = selected_id order by row.ordinal limit 50000
    )
    delete from catalog_import.publication_plan_rows row using page
    where row.plan_id = selected_id and row.ordinal = page.ordinal;
    get diagnostics deleted_count = row_count;
    finished := not exists (
        select 1 from catalog_import.publication_plan_rows row where row.plan_id = selected_id
    );
    update catalog_import.publication_plans plan
    set status = case when plan.status in ('building', 'ready', 'applying')
            then 'expired' else plan.status end,
        snapshot_removed_at = case when finished then clock_timestamp() end
    where plan.plan_id = selected_id;
    return query select selected_id, deleted_count, finished;
end;
$function$;
alter function catalog_import.clean_expired_publication_snapshot()
    owner to renttruth_catalog_publication_writer;

revoke create on schema catalog_import from renttruth_catalog_publication_writer;
revoke all on function
    catalog_import.create_publication_plan(text, text, integer, uuid),
    catalog_import.seal_publication_plan(uuid, text, text, text),
    catalog_import.read_publication_batch_receipt(uuid, integer, text, integer, text),
    catalog_import.apply_publication_plan_batch(uuid, integer, uuid, text, integer, text, jsonb),
    catalog_import.record_publication_plan_failure(uuid, uuid, integer, integer, text, text),
    catalog_import.clean_expired_publication_snapshot()
from public, anon, authenticated, service_role, renttruth_catalog_reader;
grant execute on function
    catalog_import.create_publication_plan(text, text, integer, uuid),
    catalog_import.seal_publication_plan(uuid, text, text, text),
    catalog_import.read_publication_batch_receipt(uuid, integer, text, integer, text),
    catalog_import.apply_publication_plan_batch(uuid, integer, uuid, text, integer, text, jsonb),
    catalog_import.record_publication_plan_failure(uuid, uuid, integer, integer, text, text),
    catalog_import.clean_expired_publication_snapshot()
to renttruth_catalog_publisher;

commit;
