-- Migration 077: organization at signup + referral-partner sharing notice
--
-- WHY: referral partners (first: NorWest Community Health Centres) asked to
-- see WHO signed up through their link, including the organization they work
-- for, not only who completed the program (076). The signup form never asked
-- for an organization, so `users.affiliation` was empty for every new learner
-- and could only be guessed from the email domain.
--
-- The signup form now has an OPTIONAL "Organization" field, passed as
-- `organization` in the signup metadata and stored in the EXISTING
-- `users.affiliation` column (same "UI name differs from column name" pattern
-- as profession → occupation in 069). The partner sharing notice on the form
-- was reworded at the same time: learners signing up through a partner link
-- are told up front that their name, email, organization and progress are
-- shared with that partner (076 only told them about sharing on completion).
--
-- `claim_legacy_profile` flipped to `affiliation = coalesce(affiliation,
-- v_legacy.affiliation)`: the EdApp import used to WIN, which would silently
-- replace the organization a returning learner just typed with their old
-- value. Now the fresh answer wins and the import is only a fallback, exactly
-- like occupation (069) and country already behave.

CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_institution_id uuid;
  v_slug text;
  v_referral_code text;
  v_referral_id uuid;
  v_profession text;
  v_organization text;
  v_source text;
  v_campaign text;
BEGIN
  v_slug := COALESCE(NEW.raw_user_meta_data->>'institution_slug', 'gansid');

  SELECT id INTO v_institution_id FROM public.institutions WHERE slug = v_slug;

  IF v_institution_id IS NULL THEN
    SELECT id INTO v_institution_id FROM public.institutions WHERE slug = 'gansid';
  END IF;

  v_referral_code := lower(btrim(COALESCE(NEW.raw_user_meta_data->>'referral_code', '')));
  IF v_referral_code <> '' THEN
    SELECT id INTO v_referral_id
    FROM public.referral_codes
    WHERE institution_id = v_institution_id
      AND code = v_referral_code
      AND is_active
      AND archived_at IS NULL;
  END IF;

  IF v_referral_id IS NOT NULL THEN
    v_source := public.normalize_referral_source(NEW.raw_user_meta_data->>'referral_source');
    v_campaign := public.normalize_referral_campaign(NEW.raw_user_meta_data->>'referral_campaign');
  END IF;

  v_profession := NULLIF(left(btrim(COALESCE(NEW.raw_user_meta_data->>'profession', '')), 80), '');
  -- Optional, free text, client-controlled: trim + cap, blank → NULL.
  v_organization := NULLIF(left(btrim(COALESCE(NEW.raw_user_meta_data->>'organization', '')), 120), '');

  INSERT INTO public.users (
    id, email, role, full_name, institution_id, occupation, affiliation,
    referral_code_id, referral_attributed_at,
    referral_source_category, referral_campaign,
    created_at, updated_at
  )
  VALUES (
    NEW.id,
    NEW.email,
    'student',
    COALESCE(NEW.raw_user_meta_data->>'full_name', ''),
    v_institution_id,
    v_profession,
    v_organization,
    v_referral_id,
    CASE WHEN v_referral_id IS NOT NULL THEN NOW() END,
    v_source,
    v_campaign,
    NOW(),
    NOW()
  );

  PERFORM public.claim_legacy_profile(NEW.id, NEW.email);

  RETURN NEW;
EXCEPTION
  WHEN OTHERS THEN
    RAISE WARNING 'Error creating user profile: %', SQLERRM;
    RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.claim_legacy_profile(p_user_id uuid, p_email text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
declare
  v_legacy legacy_users%rowtype;
begin
  select * into v_legacy from public.legacy_users
  where lower(email) = lower(p_email) and linked_user_id is null limit 1;
  if not found then return; end if;

  update public.users set
    occupation     = coalesce(occupation, v_legacy.occupation),
    affiliation    = coalesce(affiliation, v_legacy.affiliation),
    country        = coalesce(country, v_legacy.country),
    institution_id = coalesce(institution_id, v_legacy.institution_id),
    updated_at     = now()
  where id = p_user_id;

  update public.legacy_users set linked_user_id = p_user_id, accepted_at = now()
  where id = v_legacy.id;
  update public.user_group_members set user_id = p_user_id, legacy_user_id = null
  where legacy_user_id = v_legacy.id;
  update public.user_invitations set status = 'accepted', accepted_at = now()
  where legacy_user_id = v_legacy.id and status = 'pending';

  perform public.materialize_legacy_completions(p_user_id, v_legacy.id);
end;
$function$;

-- admin_referral_learners v2: adds `organization` (users.affiliation) so the
-- admin Learners table + CSV a partner receives carries it. The return type
-- changes, so the function has to be dropped first. Body otherwise identical
-- to 076.
drop function if exists public.admin_referral_learners(uuid);

create or replace function public.admin_referral_learners(p_code_id uuid)
returns table (
  user_id uuid,
  full_name text,
  email text,
  profession text,
  organization text,
  campaign text,
  joined_at timestamptz,
  modules_completed integer,
  modules_total integer,
  program_completed_at timestamptz,
  certificate_number text,
  notice_status text,
  notice_sent_at timestamptz
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_institution uuid;
begin
  if not public.is_admin() then
    raise exception 'Not authorised';
  end if;

  select rc.institution_id into v_institution
  from public.referral_codes rc where rc.id = p_code_id;
  if v_institution is null then
    raise exception 'Referral code not found';
  end if;

  if not exists (
    select 1 from public.users
    where id = auth.uid()
      and (role = 'platform_admin' or institution_id = v_institution)
  ) then
    raise exception 'Not authorised for this institution';
  end if;

  return query
  with program_course_ids as (
    select distinct pc.course_id
    from public.program_courses pc
    join public.programs p on p.id = pc.program_id
    join public.courses c on c.id = pc.course_id and c.deleted_at is null
    where p.institution_id = v_institution
  )
  select
    u.id,
    u.full_name,
    u.email,
    u.occupation,
    u.affiliation,
    u.referral_campaign,
    u.created_at,
    (select count(distinct c.course_id)::integer
       from public.certificates c
      where c.user_id = u.id and c.revoked_at is null
        and c.institution_id = v_institution
        and c.course_id in (select course_id from program_course_ids)),
    (select count(*)::integer from program_course_ids),
    pc.issued_at,
    pc.certificate_number,
    case
      when n.id is null then case when pc.id is null then 'not_eligible' else 'not_queued' end
      when n.sent_at is not null then 'sent'
      when n.attempts > 0 then 'failed'
      else 'pending'
    end,
    n.sent_at
  from public.users u
  left join lateral (
    select c.id, c.issued_at, c.certificate_number
    from public.certificates c
    where c.user_id = u.id and c.program_id is not null and c.revoked_at is null
      and c.institution_id = v_institution
    order by c.issued_at
    limit 1
  ) pc on true
  left join public.referral_completion_notices n on n.certificate_id = pc.id
  where u.referral_code_id = p_code_id
  order by pc.issued_at desc nulls last, u.created_at desc;
end;
$$;

revoke all on function public.admin_referral_learners(uuid) from public, anon;
grant execute on function public.admin_referral_learners(uuid) to authenticated;
