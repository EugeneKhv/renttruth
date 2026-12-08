begin;

create role renttruth_catalog_publication_writer nologin nobypassrls;

grant update (published_at) on public.buildings to renttruth_catalog_publisher;

grant usage on schema public, catalog_import to renttruth_catalog_publication_writer;
grant select on table public.buildings, public.building_identifiers, public.building_addresses
    to renttruth_catalog_publication_writer;
grant update (published_at) on public.buildings to renttruth_catalog_publication_writer;
grant select on table catalog_import.import_runs,
    catalog_import.building_publication_evidence,
    catalog_import.publication_events,
    catalog_import.publication_event_buildings
to renttruth_catalog_publication_writer;
grant insert on table catalog_import.publication_events to renttruth_catalog_publication_writer;
grant execute on function catalog_import.building_is_publishable(uuid)
    to renttruth_catalog_publication_writer;

create policy buildings_catalog_publication_writer_read
    on public.buildings for select to renttruth_catalog_publication_writer
    using (true);
create policy buildings_catalog_publication_writer_update
    on public.buildings for update to renttruth_catalog_publication_writer
    using (true) with check (true);
create policy building_identifiers_catalog_publication_writer_read
    on public.building_identifiers for select to renttruth_catalog_publication_writer
    using (true);
create policy building_addresses_catalog_publication_writer_read
    on public.building_addresses for select to renttruth_catalog_publication_writer
    using (true);
create policy import_runs_publication_writer_read
    on catalog_import.import_runs for select to renttruth_catalog_publication_writer
    using (true);
create policy publication_evidence_publication_writer_read
    on catalog_import.building_publication_evidence for select to renttruth_catalog_publication_writer
    using (true);
create policy publication_events_publication_writer_read
    on catalog_import.publication_events for select to renttruth_catalog_publication_writer
    using (true);
create policy publication_events_publication_writer_insert
    on catalog_import.publication_events for insert to renttruth_catalog_publication_writer
    with check (true);
create policy publication_event_buildings_publication_writer_read
    on catalog_import.publication_event_buildings for select to renttruth_catalog_publication_writer
    using (true);

grant create on schema catalog_import to renttruth_catalog_public_view_owner;
alter function catalog_import.building_is_publishable(uuid)
    owner to renttruth_catalog_public_view_owner;
revoke create on schema catalog_import from renttruth_catalog_public_view_owner;

grant create on schema catalog_import to renttruth_catalog_publication_writer;
create function catalog_import.guard_publication_state_write()
returns trigger
language plpgsql
set search_path = pg_catalog
as $function$
begin
    if current_user <> 'renttruth_catalog_publication_writer' then
        raise exception using
            errcode = '42501',
            message = 'published_at may only be changed through the publication executor';
    end if;
    return new;
end;
$function$;
alter function catalog_import.guard_publication_state_write()
    owner to renttruth_catalog_publication_writer;
revoke all privileges on function catalog_import.guard_publication_state_write() from public, anon, authenticated;
create trigger guard_building_publication_state
    before update of published_at on public.buildings
    for each row execute function catalog_import.guard_publication_state_write();

create function catalog_import.apply_publication_state(
    p_operation_id uuid,
    p_action text,
    p_target_database text,
    p_rules_version integer,
    p_candidate_count integer,
    p_candidates_sha256 text,
    p_confirmed_database text,
    p_confirmed_count integer,
    p_confirmed_sha256 text,
    p_compensates_operation_id uuid,
    p_target_published_at timestamptz,
    p_candidates jsonb
)
returns integer
language plpgsql
security definer
set search_path = pg_catalog
as $function$
declare
    updated_count integer;
    applied_actor text;
begin
    if p_action is null
       or p_action not in ('publish', 'unpublish')
       or p_target_database is distinct from current_database()
       or p_confirmed_database is distinct from p_target_database
       or p_confirmed_count is distinct from p_candidate_count
       or p_confirmed_sha256 is distinct from p_candidates_sha256
       or p_rules_version <> 1
       or p_candidate_count < 1
       or p_candidates_sha256 !~ '^[0-9a-f]{64}$'
       or jsonb_typeof(p_candidates) <> 'array'
       or jsonb_array_length(p_candidates) <> p_candidate_count
       or (p_action = 'publish' and p_target_published_at is distinct from transaction_timestamp())
       or (p_action = 'unpublish' and p_target_published_at is not null) then
        raise exception 'Publication confirmation does not match the operation';
    end if;

    if exists (
        select 1
        from jsonb_to_recordset(p_candidates)
            candidate(building_id uuid, expected_published_at timestamptz, state_sha256 text)
        where candidate.building_id is null
           or candidate.state_sha256 !~ '^[0-9a-f]{64}$'
    ) then
        raise exception 'Invalid publication candidate';
    end if;

    if (select count(distinct candidate.building_id)
        from jsonb_to_recordset(p_candidates)
            candidate(building_id uuid, expected_published_at timestamptz, state_sha256 text))
       <> p_candidate_count then
        raise exception 'Publication plan contains duplicate building identifiers';
    end if;

    select event.actor
    into applied_actor
    from catalog_import.publication_events event
    where event.operation_id = p_operation_id
      and event.event_type = 'started'
      and event.action = p_action
      and event.actor = session_user
      and event.target_database = p_target_database
      and event.rules_version = p_rules_version
      and event.candidate_count = p_candidate_count
      and event.candidates_sha256 = p_candidates_sha256;

    if applied_actor is null
       or exists (
           select 1 from catalog_import.publication_events event
           where event.operation_id = p_operation_id
             and event.event_type in ('applied', 'failed')
       ) then
        raise exception 'A matching uncompleted publication operation is required';
    end if;

    if (select count(*) from catalog_import.publication_event_buildings detail
        where detail.operation_id = p_operation_id) <> p_candidate_count
       or exists (
           select 1
           from jsonb_to_recordset(p_candidates)
               candidate(building_id uuid, expected_published_at timestamptz, state_sha256 text)
           left join catalog_import.publication_event_buildings detail
             on detail.operation_id = p_operation_id
            and detail.building_id = candidate.building_id
            and detail.previous_published_at is not distinct from candidate.expected_published_at
            and detail.state_sha256 = candidate.state_sha256
           where detail.building_id is null
       ) then
        raise exception 'Publication journal does not match the confirmed plan';
    end if;

    if p_compensates_operation_id is not null then
        if p_action <> 'unpublish'
           or not exists (
               select 1 from catalog_import.publication_events event
               where event.operation_id = p_compensates_operation_id
                 and event.event_type = 'applied'
                 and event.action = 'publish'
           )
           or exists (
               select 1
               from jsonb_to_recordset(p_candidates)
                   candidate(building_id uuid, expected_published_at timestamptz, state_sha256 text)
               left join catalog_import.publication_event_buildings original
                 on original.operation_id = p_compensates_operation_id
                and original.building_id = candidate.building_id
                and original.resulting_published_at = candidate.expected_published_at
               where original.building_id is null
           ) then
            raise exception 'Compensation does not match the original publication state';
        end if;
    end if;

    update public.buildings building
    set published_at = p_target_published_at
    from jsonb_to_recordset(p_candidates)
        candidate(building_id uuid, expected_published_at timestamptz, state_sha256 text)
    where building.id = candidate.building_id
      and building.published_at is not distinct from candidate.expected_published_at;
    get diagnostics updated_count = row_count;

    if updated_count <> p_candidate_count then
        raise exception 'Publication plan is stale';
    end if;

    if p_action = 'publish'
       and exists (
           select 1
           from jsonb_to_recordset(p_candidates)
               candidate(building_id uuid, expected_published_at timestamptz, state_sha256 text)
           where not catalog_import.building_is_publishable(candidate.building_id)
       ) then
        raise exception 'Publication eligibility changed';
    end if;

    if p_action = 'publish'
       and exists (
           select 1
           from jsonb_to_recordset(p_candidates)
               candidate(building_id uuid, expected_published_at timestamptz, state_sha256 text)
           join catalog_import.building_publication_evidence evidence
             on evidence.building_id = candidate.building_id
           cross join lateral jsonb_array_elements(evidence.issues) issue
           where issue->>'reason' in (
               'conflicting_point_records', 'point_bin_mismatch', 'conflicting_point_identifiers'
           )
       ) then
        raise exception 'Publication evidence contains unresolved point conflicts';
    end if;

    insert into catalog_import.publication_events
        (operation_id, event_type, action, actor, target_database, rules_version,
         candidate_count, candidates_sha256, compensates_operation_id)
    select p_operation_id, 'applied', event.action, event.actor, event.target_database,
        event.rules_version, event.candidate_count, event.candidates_sha256, p_compensates_operation_id
    from catalog_import.publication_events event
    where event.operation_id = p_operation_id and event.event_type = 'started';

    return updated_count;
end;
$function$;
alter function catalog_import.apply_publication_state(
    uuid, text, text, integer, integer, text, text, integer, text, uuid, timestamptz, jsonb
) owner to renttruth_catalog_publication_writer;
revoke create on schema catalog_import from renttruth_catalog_publication_writer;
revoke all privileges on function catalog_import.apply_publication_state(
    uuid, text, text, integer, integer, text, text, integer, text, uuid, timestamptz, jsonb
) from public, anon, authenticated;
grant execute on function catalog_import.apply_publication_state(
    uuid, text, text, integer, integer, text, text, integer, text, uuid, timestamptz, jsonb
) to renttruth_catalog_publisher;

commit;
