begin;

-- Preserve the authority state and expose only its display classification.
-- A closed request had no recorded granting of authority for this building.
create or replace function rt_reviews.my_casework(session_id text) returns jsonb
language plpgsql security definer set search_path=pg_catalog as $$
declare actor text := rt_reviews.case_actor(session_id);
begin
    return jsonb_build_object(
        'appealable', (select coalesce(jsonb_agg(r.id),'[]') from rt_reviews.reviews r
            join lateral rt_reviews.appeal_availability(r.id) available on true where r.author_id=actor),
        'appeals', (select coalesce(jsonb_agg(jsonb_build_object('status',coalesce(d.outcome,'pending'),
            'reason',d.reason,'building',b.identifier_value) order by a.submitted_at desc),'[]')
            from rt_reviews.review_appeals a join rt_reviews.revisions v on v.id=a.review_revision
            join rt_reviews.reviews r on r.id=v.review_id and r.author_id=actor
            left join public.building_identifiers b on b.building_id=r.building_id and b.identifier_type='bin'
            left join rt_reviews.appeal_decisions d on d.appeal_id=a.id),
        'authorities', (select coalesce(jsonb_agg(jsonb_build_object('organization',a.organization,
            'status',a.status,'building',b.identifier_value,
            'closedWithoutApproval',a.status='revoked' and not exists (
                select from rt_reviews.staff_building_conflicts f
                where f.account_id=a.account_id and f.building_id=a.building_id
            )) order by b.identifier_value),'[]')
            from rt_reviews.management_authority a left join public.building_identifiers b
                on b.building_id=a.building_id and b.identifier_type='bin' where a.account_id=actor),
        'responses', (select coalesce(jsonb_agg(jsonb_build_object('text',v.body,
            'status',case when removal.revision_id is not null then 'suspended' else coalesce(d.outcome,'pending') end,
            'reason',coalesce(removal.reason,d.reason),'building',b.identifier_value) order by v.submitted_at desc),'[]')
            from rt_reviews.response_revisions v join rt_reviews.management_authority a on a.id=v.authority_id and a.account_id=actor
            left join public.building_identifiers b on b.building_id=v.building_id and b.identifier_type='bin'
            left join rt_reviews.response_decisions d on d.revision_id=v.id
            left join rt_reviews.response_removals removal on removal.revision_id=v.id)
    );
end;
$$;

commit;
