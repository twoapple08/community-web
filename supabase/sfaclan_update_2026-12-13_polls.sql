-- =====================================================================
--  SFAClan 업데이트 SQL (2026-12-13) - 게시글 투표 (1차)
--  사용법: Supabase 대시보드 → SQL Editor → New query → 이 파일 내용 전체 붙여넣기 → Run
--          (휴대폰은 Codespaces 터미널에서 scripts/codespaces-apply-polls-sql.sh 실행)
--  * 여러 번 실행해도 안전합니다. (이미 있는 투표·표는 그대로 둠)
--  * 코드 배포 전·후 어느 쪽에 실행해도 사이트가 깨지지 않습니다. (실행 전에는 [투표] 버튼만 안 보임)
--
--  내용
--   1. sfa_polls         : 투표(질문·선택지·사진·규칙·꾸미기). 일반(normal) / 이벤트(event)
--   2. sfa_poll_ballots  : 참여 기록. 투표마다 계정당 1줄, 비로그인은 브라우저당 1줄
--   3. 브라우저에서는 위 표를 직접 읽거나 쓸 수 없고, 아래 함수로만 접근
--      → 숨긴 중간 결과와 익명 투표 내역은 권한이 없는 사람에게 아예 전송되지 않음
--   4. post_drafts.polls : 임시보관에 투표도 함께 저장
-- =====================================================================

begin;

-- ---------------------------------------------------------------------
-- 1. 표
-- ---------------------------------------------------------------------
create table if not exists public.sfa_polls (
  id uuid primary key,
  post_id bigint not null references public.posts (id) on delete cascade,
  kind text not null default 'normal' check (kind in ('normal', 'event')),
  multiple boolean not null default false,
  anonymous boolean not null default false,
  hide_results boolean not null default false,
  allow_change boolean not null default true,
  allow_guest boolean not null default true,
  closes_at timestamptz,
  -- [지금 마감] 을 누른 시각 (한 번 마감하면 다시 열 수 없음)
  closed_at timestamptz,
  -- [{id, html, options: [{id, html, images: [주소]}]}]
  questions jsonb not null,
  style jsonb not null default '{}'::jsonb,
  created_by uuid,
  created_at timestamptz not null default now(),
  -- 첫 표가 들어온 시각. 값이 있으면 질문·선택지·규칙을 바꿀 수 없음 (취소해도 유지)
  first_voted_at timestamptz,
  check (kind = 'normal' or not multiple)
);
create index if not exists sfa_polls_post_idx on public.sfa_polls (post_id);

create table if not exists public.sfa_poll_ballots (
  id bigint generated always as identity primary key,
  poll_id uuid not null references public.sfa_polls (id) on delete cascade,
  is_member boolean not null,
  -- 회원이 탈퇴하면 null 이 되고 표는 유지 ("탈퇴한 회원")
  user_id uuid references auth.users (id) on delete set null,
  -- 브라우저 임의 식별값을 투표마다 다르게 변환한 값 (원래 값은 저장하지 않음)
  browser_hash text,
  -- {문항id: [선택지id, ...]} / 취소하면 {}
  answers jsonb not null default '{}'::jsonb,
  -- 선택을 바꾼 문항 id 목록
  edited_questions jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists sfa_poll_ballots_user_key
  on public.sfa_poll_ballots (poll_id, user_id) where user_id is not null;
create unique index if not exists sfa_poll_ballots_guest_key
  on public.sfa_poll_ballots (poll_id, browser_hash) where not is_member;
create index if not exists sfa_poll_ballots_poll_idx on public.sfa_poll_ballots (poll_id);
create index if not exists sfa_poll_ballots_user_idx on public.sfa_poll_ballots (user_id);

-- 비로그인 투표가 같은 인터넷 주소에서 지나치게 많이 들어오는 것을 막기 위한 기록 (이틀 뒤 삭제)
create table if not exists public.sfa_poll_guest_hits (
  poll_id uuid not null references public.sfa_polls (id) on delete cascade,
  ip_hash text not null,
  created_at timestamptz not null default now()
);
create index if not exists sfa_poll_guest_hits_idx on public.sfa_poll_guest_hits (poll_id, ip_hash, created_at);
create index if not exists sfa_poll_guest_hits_created_idx on public.sfa_poll_guest_hits (created_at);

-- 인터넷 주소를 알아볼 수 없게 바꿀 때 쓰는 비밀 값 (DB 안에서만 사용)
create table if not exists public.sfa_poll_secret (
  id int primary key default 1 check (id = 1),
  salt text not null
);
insert into public.sfa_poll_secret (id, salt)
values (1, gen_random_uuid()::text || gen_random_uuid()::text)
on conflict (id) do nothing;

alter table public.sfa_polls enable row level security;
alter table public.sfa_poll_ballots enable row level security;
alter table public.sfa_poll_guest_hits enable row level security;
alter table public.sfa_poll_secret enable row level security;
revoke all on public.sfa_polls, public.sfa_poll_ballots, public.sfa_poll_guest_hits, public.sfa_poll_secret
  from public, anon, authenticated;

-- 임시보관 (본인 것만 읽고 쓰는 기존 규칙(RLS)이 그대로 적용됨)
alter table public.post_drafts add column if not exists polls jsonb;
grant select (polls), insert (polls), update (polls) on public.post_drafts to authenticated;

-- ---------------------------------------------------------------------
-- 2. 도우미 (외부에서 직접 호출 불가)
-- ---------------------------------------------------------------------

-- 권한 등급: 3 제작자 / 2 최고관리자 / 1 일반관리자 / 0 일반회원
create or replace function public.sfa_poll_role_rank(p_user_id uuid)
returns int
language sql
stable
security definer
set search_path = public
as $$
  select case
    when p_user_id is null then 0
    when exists (select 1 from auth.users u where u.id = p_user_id and lower(u.email) = 'iwsamuel08@gmail.com') then 3
    else coalesce((
      select max(case ur.role when 'creator' then 3 when 'super_admin' then 2 when 'admin' then 1 else 0 end)
        from public.user_roles ur
       where ur.user_id::text = p_user_id::text
          or lower(ur.email) = (select lower(u.email) from auth.users u where u.id = p_user_id)
    ), 0)
  end;
$$;

-- 글 수정 권한과 같은 기준 (작성자 본인, 또는 작성자보다 높은 관리자)
create or replace function public.sfa_poll_can_manage(p_post_id bigint)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce((
    select p.author_id = auth.uid()
        or public.sfa_poll_role_rank(auth.uid()) = 3
        or public.sfa_poll_role_rank(auth.uid()) > public.sfa_poll_role_rank(p.author_id)
      from public.posts p
     where p.id = p_post_id and auth.uid() is not null
  ), false);
$$;

-- 글을 볼 수 있는지 (신고로 숨겨진 글은 관리자만, 삭제 신청 중인 글은 관리자·작성자만)
create or replace function public.sfa_poll_post_visible(p_post_id bigint)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select coalesce((
    select public.sfa_is_any_admin()
        or (not coalesce(p.is_deleted, false)
            and (not coalesce(p.delete_requested, false) or p.author_id = auth.uid()))
      from public.posts p
     where p.id = p_post_id
  ), false);
$$;

create or replace function public.sfa_poll_is_closed(p public.sfa_polls)
returns boolean
language sql
stable
set search_path = public
as $$
  select p.closed_at is not null or (p.closes_at is not null and p.closes_at <= now());
$$;

-- 결과(득표수)를 볼 수 있는지
create or replace function public.sfa_poll_can_see_results(p public.sfa_polls)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select not p.hide_results
      or public.sfa_poll_is_closed(p)
      or public.sfa_is_senior_admin()
      or coalesce((select po.author_id = auth.uid() from public.posts po where po.id = p.post_id), false);
$$;

create or replace function public.sfa_poll_browser_hash(p_poll_id uuid, p_viewer_key text)
returns text
language sql
immutable
set search_path = public
as $$
  select case
    when length(left(regexp_replace(coalesce(p_viewer_key, ''), '[^A-Za-z0-9-]', '', 'g'), 64)) < 16 then null
    else encode(sha256(convert_to(
      p_poll_id::text || ':' || left(regexp_replace(p_viewer_key, '[^A-Za-z0-9-]', '', 'g'), 64), 'UTF8')), 'hex')
  end;
$$;

-- 서식 태그를 뺀 글자 수
create or replace function public.sfa_poll_text_length(p_html text)
returns int
language sql
immutable
set search_path = public
as $$
  select char_length(btrim(regexp_replace(regexp_replace(coalesce(p_html, ''), '<[^>]*>', '', 'g'), '&[a-zA-Z0-9#]+;', ' ', 'g')));
$$;

-- 질문·선택지를 검사하고 필요한 값만 남긴 모양으로 정리
create or replace function public.sfa_poll_clean_questions(p_questions jsonb)
returns jsonb
language plpgsql
immutable
set search_path = public
as $$
declare
  c_uuid constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  v_out jsonb := '[]'::jsonb;
  v_opts jsonb;
  v_imgs jsonb;
  v_ids text[] := '{}';
  q jsonb;
  o jsonb;
  img jsonb;
  v_caps jsonb;
  v_url text;
  v_text text;
begin
  if jsonb_typeof(p_questions) is distinct from 'array' then
    raise exception 'SFA_POLL_INVALID: 문항 정보가 올바르지 않습니다.';
  end if;
  if jsonb_array_length(p_questions) not between 1 and 5 then
    raise exception 'SFA_POLL_INVALID: 문항은 1~5개여야 합니다.';
  end if;

  for q in select value from jsonb_array_elements(p_questions) loop
    if coalesce(q ->> 'id', '') !~ c_uuid or (q ->> 'id') = any (v_ids) then
      raise exception 'SFA_POLL_INVALID: 문항 정보가 올바르지 않습니다.';
    end if;
    v_ids := v_ids || (q ->> 'id');
    if public.sfa_poll_text_length(q ->> 'html') not between 1 and 200 or length(q ->> 'html') > 8000 then
      raise exception 'SFA_POLL_INVALID: 질문은 1~200자로 입력해 주세요.';
    end if;
    if jsonb_typeof(q -> 'options') is distinct from 'array' then
      raise exception 'SFA_POLL_INVALID: 선택지 정보가 올바르지 않습니다.';
    end if;
    if jsonb_array_length(q -> 'options') not between 2 and 20 then
      raise exception 'SFA_POLL_INVALID: 선택지는 2~20개여야 합니다.';
    end if;

    v_opts := '[]'::jsonb;
    for o in select value from jsonb_array_elements(q -> 'options') loop
      if coalesce(o ->> 'id', '') !~ c_uuid or (o ->> 'id') = any (v_ids) then
        raise exception 'SFA_POLL_INVALID: 선택지 정보가 올바르지 않습니다.';
      end if;
      v_ids := v_ids || (o ->> 'id');

      v_imgs := '[]'::jsonb;
      if jsonb_typeof(o -> 'images') = 'array' then
        if jsonb_array_length(o -> 'images') > 20 then
          raise exception 'SFA_POLL_INVALID: 사진은 선택지마다 20장까지입니다.';
        end if;
        for img in select value from jsonb_array_elements(o -> 'images') loop
          if jsonb_typeof(img) <> 'string' or (img #>> '{}') !~ '^https://[^[:space:]<>"'']+$' or length(img #>> '{}') > 1000 then
            raise exception 'SFA_POLL_INVALID: 사진 주소가 올바르지 않습니다.';
          end if;
          v_imgs := v_imgs || jsonb_build_array(img);
        end loop;
      end if;

      -- 사진별 설명 {사진 주소: 글}. 있을 때만 저장 (설명이 없던 예전 투표와 모양이 같아야 잠금 검사를 통과함)
      v_caps := '{}'::jsonb;
      if jsonb_typeof(o -> 'captions') = 'object' then
        for v_url, v_text in select key, btrim(value) from jsonb_each_text(o -> 'captions') loop
          if v_text is null or v_text = '' or not v_imgs ? v_url then
            continue;
          end if;
          if char_length(v_text) > 200 then
            raise exception 'SFA_POLL_INVALID: 사진 설명은 200자까지 쓸 수 있습니다.';
          end if;
          v_caps := v_caps || jsonb_build_object(v_url, v_text);
        end loop;
      end if;

      if public.sfa_poll_text_length(o ->> 'html') > 100 or length(coalesce(o ->> 'html', '')) > 8000
         or (public.sfa_poll_text_length(o ->> 'html') = 0 and jsonb_array_length(v_imgs) = 0) then
        raise exception 'SFA_POLL_INVALID: 선택지는 글(100자 이하)이나 사진이 있어야 합니다.';
      end if;
      v_opts := v_opts || jsonb_build_array(
        jsonb_build_object('id', o ->> 'id', 'html', coalesce(o ->> 'html', ''), 'images', v_imgs)
        || case when v_caps = '{}'::jsonb then '{}'::jsonb else jsonb_build_object('captions', v_caps) end
      );
    end loop;
    v_out := v_out || jsonb_build_array(jsonb_build_object('id', q ->> 'id', 'html', q ->> 'html', 'options', v_opts));
  end loop;
  return v_out;
end;
$$;

-- 한 투표를 지금 보는 사람에게 맞게 만든 결과
-- (숨긴 중간 결과는 counts 가 null, 본인 선택은 mine 으로만 전달)
create or replace function public.sfa_poll_view(p public.sfa_polls, p_viewer_key text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_hash text := public.sfa_poll_browser_hash(p.id, p_viewer_key);
  v_see boolean := public.sfa_poll_can_see_results(p);
  v_mine public.sfa_poll_ballots%rowtype;
  v_browser_used boolean := false;
  v_counts jsonb;
  v_members int;
  v_guests int;
  v_edited int;
begin
  if v_uid is not null then
    select * into v_mine from public.sfa_poll_ballots where poll_id = p.id and user_id = v_uid;
  end if;
  if v_mine.id is null and v_hash is not null then
    select * into v_mine from public.sfa_poll_ballots where poll_id = p.id and browser_hash = v_hash and not is_member;
    -- 이 브라우저에서 회원으로 이미 투표함 (비로그인 상태로 한 번 더 투표하는 것 방지. 무엇을 골랐는지는 알려주지 않음)
    if v_mine.id is null and v_uid is null then
      v_browser_used := exists (
        select 1 from public.sfa_poll_ballots
         where poll_id = p.id and browser_hash = v_hash and is_member and answers <> '{}'::jsonb);
    end if;
  end if;

  select count(*) filter (where is_member), count(*) filter (where not is_member),
         count(*) filter (where edited_questions <> '[]'::jsonb)
    into v_members, v_guests, v_edited
    from public.sfa_poll_ballots
   where poll_id = p.id and answers <> '{}'::jsonb;

  if v_see then
    select coalesce(jsonb_object_agg(c.oid, jsonb_build_object('m', c.m, 'g', c.g, 'e', c.e)), '{}'::jsonb)
      into v_counts
      from (
        select x.oid,
               count(*) filter (where b.is_member) as m,
               count(*) filter (where not b.is_member) as g,
               count(*) filter (where b.edited_questions ? a.key) as e
          from public.sfa_poll_ballots b
          cross join lateral jsonb_each(b.answers) a
          cross join lateral jsonb_array_elements_text(a.value) x(oid)
         where b.poll_id = p.id
         group by x.oid
      ) c;
  end if;

  return jsonb_build_object(
    'id', p.id, 'kind', p.kind, 'multiple', p.multiple, 'anonymous', p.anonymous,
    'hide_results', p.hide_results, 'allow_change', p.allow_change, 'allow_guest', p.allow_guest,
    'closes_at', p.closes_at, 'closed_at', p.closed_at, 'closed', public.sfa_poll_is_closed(p),
    'questions', p.questions, 'style', p.style,
    'locked', p.first_voted_at is not null,
    'can_manage', public.sfa_poll_can_manage(p.post_id),
    'can_see_voters', v_see and not p.anonymous,
    'members', v_members, 'guests', v_guests, 'edited', v_edited,
    'counts', v_counts,
    'mine', case when v_mine.id is null then null
                 else jsonb_build_object('answers', v_mine.answers, 'edited', v_mine.edited_questions <> '[]'::jsonb) end,
    'browser_used', v_browser_used
  );
end;
$$;

-- 글에 들어 있는 투표를 저장 (새로 넣기 / 바꾸기 / 빠진 투표 지우기)
create or replace function public.sfa_sync_polls(p_post_id bigint, p_polls jsonb)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  c_uuid constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  v_polls jsonb := coalesce(p_polls, '[]'::jsonb);
  v_old public.sfa_polls%rowtype;
  v_new public.sfa_polls%rowtype;
  v_total int := 0;
  v_events int := 0;
  v_ids uuid[] := '{}';
  r jsonb;
begin
  if not public.sfa_poll_can_manage(p_post_id) then
    raise exception 'SFA_POLL_FORBIDDEN: 이 글의 투표를 바꿀 권한이 없습니다.' using errcode = '42501';
  end if;
  if jsonb_typeof(v_polls) <> 'array' then
    raise exception 'SFA_POLL_INVALID: 투표 정보가 올바르지 않습니다.';
  end if;
  if jsonb_array_length(v_polls) > 5 then
    raise exception 'SFA_POLL_INVALID: 투표는 글 하나에 5개까지입니다.';
  end if;

  for r in select value from jsonb_array_elements(v_polls) loop
    if coalesce(r ->> 'id', '') !~ c_uuid or (r ->> 'id')::uuid = any (v_ids) then
      raise exception 'SFA_POLL_INVALID: 투표 정보가 올바르지 않습니다.';
    end if;

    v_new := null;
    v_new.id := (r ->> 'id')::uuid;
    v_ids := v_ids || v_new.id;
    v_new.kind := coalesce(r ->> 'kind', 'normal');
    if v_new.kind not in ('normal', 'event') then
      raise exception 'SFA_POLL_INVALID: 투표 종류가 올바르지 않습니다.';
    end if;
    v_new.multiple := v_new.kind = 'normal' and coalesce((r ->> 'multiple')::boolean, false);
    v_new.anonymous := coalesce((r ->> 'anonymous')::boolean, false);
    v_new.hide_results := coalesce((r ->> 'hide_results')::boolean, false);
    v_new.allow_change := coalesce((r ->> 'allow_change')::boolean, true);
    v_new.allow_guest := coalesce((r ->> 'allow_guest')::boolean, true);
    v_new.questions := public.sfa_poll_clean_questions(r -> 'questions');
    v_new.style := case when jsonb_typeof(r -> 'style') = 'object' then r -> 'style' else '{}'::jsonb end;
    if length(v_new.style::text) > 2000 then
      raise exception 'SFA_POLL_INVALID: 꾸미기 정보가 너무 깁니다.';
    end if;
    begin
      v_new.closes_at := nullif(r ->> 'closes_at', '')::timestamptz;
    exception when others then
      raise exception 'SFA_POLL_INVALID: 마감 시간이 올바르지 않습니다.';
    end;

    v_total := v_total + jsonb_array_length(v_new.questions);
    if v_new.kind = 'event' then
      v_events := v_events + 1;
    elsif jsonb_array_length(v_new.questions) <> 1 then
      raise exception 'SFA_POLL_INVALID: 일반 투표의 질문은 하나입니다.';
    end if;
    if v_total > 5 or v_events > 1 then
      raise exception 'SFA_POLL_INVALID: 문항은 글 하나에 5개까지, 이벤트 투표는 하나까지입니다.';
    end if;

    -- 표가 들어오는 것과 겹치지 않게 잠근 뒤 확인
    select * into v_old from public.sfa_polls where id = v_new.id for update;

    if v_old.id is not null and v_old.post_id <> p_post_id then
      raise exception 'SFA_POLL_INVALID: 다른 글의 투표는 넣을 수 없습니다.';
    end if;
    if v_new.kind = 'event' and v_old.kind is distinct from 'event' and not public.sfa_is_senior_admin() then
      raise exception 'SFA_POLL_FORBIDDEN: 이벤트 투표는 제작자와 최고관리자만 만들 수 있습니다.' using errcode = '42501';
    end if;
    if v_old.id is not null and v_new.closes_at is distinct from v_old.closes_at and public.sfa_poll_is_closed(v_old) then
      raise exception 'SFA_POLL_CLOSED: 마감된 투표의 마감 시간은 바꿀 수 없습니다.';
    end if;
    if v_new.closes_at is not null and v_new.closes_at <= now() and v_new.closes_at is distinct from v_old.closes_at then
      raise exception 'SFA_POLL_DEADLINE: 마감 시간은 지금보다 뒤여야 합니다.';
    end if;

    if v_old.id is null then
      insert into public.sfa_polls (id, post_id, kind, multiple, anonymous, hide_results, allow_change, allow_guest,
                                    closes_at, questions, style, created_by)
      values (v_new.id, p_post_id, v_new.kind, v_new.multiple, v_new.anonymous, v_new.hide_results, v_new.allow_change,
              v_new.allow_guest, v_new.closes_at, v_new.questions, v_new.style, auth.uid());
      continue;
    end if;

    if (v_old.first_voted_at is not null or public.sfa_poll_is_closed(v_old))
       and (v_new.kind, v_new.multiple, v_new.anonymous, v_new.hide_results, v_new.allow_change, v_new.allow_guest, v_new.questions)
           is distinct from
           (v_old.kind, v_old.multiple, v_old.anonymous, v_old.hide_results, v_old.allow_change, v_old.allow_guest, v_old.questions) then
      raise exception 'SFA_POLL_LOCKED: 투표가 시작되어 질문·선택지·규칙은 바꿀 수 없습니다.';
    end if;

    update public.sfa_polls
       set kind = v_new.kind, multiple = v_new.multiple, anonymous = v_new.anonymous, hide_results = v_new.hide_results,
           allow_change = v_new.allow_change, allow_guest = v_new.allow_guest, closes_at = v_new.closes_at,
           questions = v_new.questions, style = v_new.style
     where id = v_new.id;
  end loop;

  delete from public.sfa_polls where post_id = p_post_id and id <> all (v_ids);
end;
$$;

-- 이미 저장된 등록 요청인지 확인 (연결이 끊겨 다시 보낸 경우 글이 두 번 올라가지 않게)
create or replace function public.sfa_poll_existing_post(p_poll_id uuid)
returns bigint
language sql
stable
security definer
set search_path = public
as $$
  select post_id from public.sfa_polls where id = p_poll_id and created_by = auth.uid();
$$;

-- ---------------------------------------------------------------------
-- 3. 사이트에서 부르는 함수
-- ---------------------------------------------------------------------

-- 투표 기능을 쓸 수 있는지 (이 함수가 없으면 [투표] 버튼을 숨김). version 2 = 사진 20장·사진별 설명
create or replace function public.sfa_poll_caps()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object('version', 2, 'can_event', public.sfa_is_senior_admin());
$$;

-- 글과 투표를 한 번에 저장 (중간에 실패하면 둘 다 저장되지 않음). 돌려주는 값 = 글 id
-- * security invoker: 글 저장에는 기존 posts 권한(RLS)과 트리거가 그대로 적용됨
create or replace function public.sfa_save_post_with_polls(p_post_id bigint, p_post jsonb, p_polls jsonb)
returns bigint
language plpgsql
volatile
security invoker
set search_path = public
as $$
declare
  v_id bigint;
begin
  if auth.uid() is null then
    raise exception 'SFA_POLL_LOGIN: 로그인이 필요합니다.' using errcode = '42501';
  end if;

  if p_post_id is null then
    if jsonb_typeof(p_polls) is distinct from 'array' or p_polls = '[]'::jsonb then
      raise exception 'SFA_POLL_INVALID: 투표가 없습니다.';
    end if;
    -- 같은 요청이 동시에 두 번 와도 하나만 저장
    perform pg_advisory_xact_lock(hashtext('sfa_poll_post:' || coalesce(p_polls -> 0 ->> 'id', '')));
    v_id := public.sfa_poll_existing_post((p_polls -> 0 ->> 'id')::uuid);
    if v_id is not null then
      return v_id;
    end if;

    insert into public.posts (title, content, author_id, feed_type, board_category, tags, thumbnail_url, is_preview_hidden)
    select n.title, n.content, auth.uid(), n.feed_type, n.board_category, n.tags, n.thumbnail_url, coalesce(n.is_preview_hidden, false)
      from jsonb_populate_record(null::public.posts, p_post) n
    returning id into v_id;
  else
    update public.posts
       set title = p_post ->> 'title', content = p_post ->> 'content'
     where id = p_post_id
    returning id into v_id;
    if v_id is null then
      raise exception 'SFA_POLL_FORBIDDEN: 글을 수정할 권한이 없거나 글이 없습니다.' using errcode = '42501';
    end if;
  end if;

  perform public.sfa_sync_polls(v_id, p_polls);
  return v_id;
end;
$$;

create or replace function public.sfa_get_post_polls(p_post_id bigint, p_viewer_key text default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not public.sfa_poll_post_visible(p_post_id) then
    return '[]'::jsonb;
  end if;
  return coalesce((
    select jsonb_agg(public.sfa_poll_view(p, p_viewer_key) order by p.created_at, p.id)
      from public.sfa_polls p
     where p.post_id = p_post_id
  ), '[]'::jsonb);
end;
$$;

-- 투표하기 / 바꾸기 / 취소(p_answers = {})
create or replace function public.sfa_cast_poll_vote(p_poll_id uuid, p_viewer_key text, p_answers jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  c_guest_daily_limit constant int := 50;
  v_uid uuid := auth.uid();
  v_hash text := public.sfa_poll_browser_hash(p_poll_id, p_viewer_key);
  v_poll public.sfa_polls%rowtype;
  v_ballot public.sfa_poll_ballots%rowtype;
  v_answers jsonb := '{}'::jsonb;
  v_edited jsonb := '[]'::jsonb;
  v_picked jsonb;
  v_headers jsonb;
  v_ip text;
  v_ip_hash text;
  q jsonb;
begin
  -- 같은 투표의 저장은 차례대로 처리 (중복 저장·마감 직전 겹침 방지)
  select * into v_poll from public.sfa_polls where id = p_poll_id for update;
  if v_poll.id is null or not public.sfa_poll_post_visible(v_poll.post_id) then
    raise exception 'SFA_POLL_NOT_FOUND: 투표를 찾을 수 없습니다.';
  end if;
  -- 잠금을 기다리는 사이 마감됐을 수 있으므로 지금 시각으로 확인
  if v_poll.closed_at is not null or (v_poll.closes_at is not null and v_poll.closes_at <= clock_timestamp()) then
    raise exception 'SFA_POLL_CLOSED: 마감된 투표입니다.';
  end if;
  if jsonb_typeof(p_answers) is distinct from 'object' then
    raise exception 'SFA_POLL_INVALID: 선택이 올바르지 않습니다.';
  end if;

  -- 본인 기록 찾기
  if v_uid is not null then
    select * into v_ballot from public.sfa_poll_ballots where poll_id = p_poll_id and user_id = v_uid;
    if v_ballot.id is null and v_hash is not null then
      -- 같은 브라우저에서 비로그인으로 투표했던 기록이 있으면 회원 표로 바꿔 이어서 씀 (한 사람 = 한 표)
      update public.sfa_poll_ballots
         set is_member = true, user_id = v_uid
       where poll_id = p_poll_id and browser_hash = v_hash and not is_member
      returning * into v_ballot;
    end if;
  else
    if not v_poll.allow_guest then
      raise exception 'SFA_POLL_LOGIN: 로그인한 회원만 참여할 수 있는 투표입니다.';
    end if;
    if v_hash is null then
      raise exception 'SFA_POLL_BROWSER: 브라우저 저장소를 쓸 수 없어 비로그인으로 투표할 수 없습니다.';
    end if;
    select * into v_ballot from public.sfa_poll_ballots where poll_id = p_poll_id and browser_hash = v_hash and not is_member;
    if v_ballot.id is null and exists (
      select 1 from public.sfa_poll_ballots
       where poll_id = p_poll_id and browser_hash = v_hash and is_member and answers <> '{}'::jsonb) then
      raise exception 'SFA_POLL_DUPLICATE: 이 브라우저에서 이미 회원으로 투표했습니다.';
    end if;
  end if;

  if p_answers <> '{}'::jsonb then
    -- 모든 문항을 답했는지, 선택지가 맞는지 확인하고 선택지 순서대로 정리
    if (select count(*) from jsonb_object_keys(p_answers)) <> jsonb_array_length(v_poll.questions) then
      raise exception 'SFA_POLL_INCOMPLETE: 모든 문항에 답해 주세요.';
    end if;
    for q in select value from jsonb_array_elements(v_poll.questions) loop
      if jsonb_typeof(p_answers -> (q ->> 'id')) is distinct from 'array' then
        raise exception 'SFA_POLL_INCOMPLETE: 모든 문항에 답해 주세요.';
      end if;
      select coalesce(jsonb_agg(o.value ->> 'id' order by o.ordinality), '[]'::jsonb)
        into v_picked
        from jsonb_array_elements(q -> 'options') with ordinality o
       where (p_answers -> (q ->> 'id')) ? (o.value ->> 'id');
      if jsonb_array_length(v_picked) = 0
         or jsonb_array_length(v_picked) <> jsonb_array_length(p_answers -> (q ->> 'id')) then
        raise exception 'SFA_POLL_INCOMPLETE: 선택지를 다시 골라 주세요.';
      end if;
      if not v_poll.multiple and jsonb_array_length(v_picked) <> 1 then
        raise exception 'SFA_POLL_INVALID: 하나만 고를 수 있는 투표입니다.';
      end if;
      v_answers := v_answers || jsonb_build_object(q ->> 'id', v_picked);
    end loop;
  end if;

  if v_ballot.id is null then
    if v_answers = '{}'::jsonb then
      return public.sfa_poll_view(v_poll, p_viewer_key);
    end if;

    if v_uid is null then
      -- 같은 인터넷 주소에서 하루에 새로 들어오는 비로그인 표의 수 제한
      begin
        v_headers := nullif(current_setting('request.headers', true), '')::jsonb;
      exception when others then
        v_headers := null;
      end;
      v_ip := btrim(coalesce(v_headers ->> 'cf-connecting-ip', split_part(coalesce(v_headers ->> 'x-forwarded-for', ''), ',', 1)));
      if coalesce(v_ip, '') <> '' then
        select encode(sha256(convert_to(s.salt || ':' || p_poll_id::text || ':' || v_ip, 'UTF8')), 'hex')
          into v_ip_hash from public.sfa_poll_secret s where s.id = 1;
        if (select count(*) from public.sfa_poll_guest_hits
             where poll_id = p_poll_id and ip_hash = v_ip_hash and created_at > now() - interval '24 hours') >= c_guest_daily_limit then
          raise exception 'SFA_POLL_TOO_MANY: 같은 인터넷 주소에서 비로그인 투표가 너무 많습니다. 로그인하면 투표할 수 있습니다.';
        end if;
        insert into public.sfa_poll_guest_hits (poll_id, ip_hash) values (p_poll_id, v_ip_hash);
      end if;
    end if;

    insert into public.sfa_poll_ballots (poll_id, is_member, user_id, browser_hash, answers)
    values (p_poll_id, v_uid is not null, v_uid, v_hash, v_answers);
  elsif v_ballot.answers = v_answers then
    -- 같은 내용을 다시 보냄 (연결이 끊겨 재시도한 경우 등) → 그대로 성공 처리
    null;
  else
    if not v_poll.allow_change then
      raise exception 'SFA_POLL_NO_CHANGE: 선택을 바꿀 수 없는 투표입니다.';
    end if;
    -- 바뀐 문항에 (편집됨) 표시. 취소했다가 다시 투표한 경우는 모든 문항
    select coalesce(jsonb_agg(x.qid), '[]'::jsonb)
      into v_edited
      from (
        select jsonb_array_elements_text(v_ballot.edited_questions) as qid
        union
        select k from jsonb_object_keys(v_answers) k where v_answers -> k is distinct from v_ballot.answers -> k
      ) x;
    update public.sfa_poll_ballots
       set answers = v_answers, edited_questions = v_edited, updated_at = now()
     where id = v_ballot.id;
  end if;

  if v_poll.first_voted_at is null then
    update public.sfa_polls set first_voted_at = now() where id = p_poll_id returning * into v_poll;
  end if;
  return public.sfa_poll_view(v_poll, p_viewer_key);
end;
$$;

-- 지금 마감 (되돌릴 수 없음)
create or replace function public.sfa_close_poll(p_poll_id uuid, p_viewer_key text default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_poll public.sfa_polls%rowtype;
begin
  select * into v_poll from public.sfa_polls where id = p_poll_id for update;
  if v_poll.id is null then
    raise exception 'SFA_POLL_NOT_FOUND: 투표를 찾을 수 없습니다.';
  end if;
  if not public.sfa_poll_can_manage(v_poll.post_id) then
    raise exception 'SFA_POLL_FORBIDDEN: 이 투표를 마감할 권한이 없습니다.' using errcode = '42501';
  end if;
  if not public.sfa_poll_is_closed(v_poll) then
    update public.sfa_polls set closed_at = now() where id = p_poll_id returning * into v_poll;
  end if;
  return public.sfa_poll_view(v_poll, p_viewer_key);
end;
$$;

-- 진행 중인 투표의 마감 시간 바꾸기 (null = 마감 시간 없음)
create or replace function public.sfa_set_poll_deadline(p_poll_id uuid, p_closes_at timestamptz, p_viewer_key text default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_poll public.sfa_polls%rowtype;
begin
  select * into v_poll from public.sfa_polls where id = p_poll_id for update;
  if v_poll.id is null then
    raise exception 'SFA_POLL_NOT_FOUND: 투표를 찾을 수 없습니다.';
  end if;
  if not public.sfa_poll_can_manage(v_poll.post_id) then
    raise exception 'SFA_POLL_FORBIDDEN: 마감 시간을 바꿀 권한이 없습니다.' using errcode = '42501';
  end if;
  if public.sfa_poll_is_closed(v_poll) then
    raise exception 'SFA_POLL_CLOSED: 마감된 투표의 마감 시간은 바꿀 수 없습니다.';
  end if;
  if p_closes_at is not null and p_closes_at <= now() then
    raise exception 'SFA_POLL_DEADLINE: 마감 시간은 지금보다 뒤여야 합니다.';
  end if;
  update public.sfa_polls set closes_at = p_closes_at where id = p_poll_id returning * into v_poll;
  return public.sfa_poll_view(v_poll, p_viewer_key);
end;
$$;

-- 선택지 하나의 투표자 목록 (50명씩). 익명 투표는 누구에게도 주지 않음
create or replace function public.sfa_get_poll_voters(p_poll_id uuid, p_option_id uuid, p_offset int default 0)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_poll public.sfa_polls%rowtype;
  v_qid text;
  v_users jsonb;
  v_total int;
  v_left int;
  v_guests int;
begin
  select * into v_poll from public.sfa_polls where id = p_poll_id;
  if v_poll.id is null or not public.sfa_poll_post_visible(v_poll.post_id) then
    raise exception 'SFA_POLL_NOT_FOUND: 투표를 찾을 수 없습니다.';
  end if;
  if v_poll.anonymous then
    raise exception 'SFA_POLL_ANONYMOUS: 익명 투표는 누가 투표했는지 볼 수 없습니다.' using errcode = '42501';
  end if;
  if not public.sfa_poll_can_see_results(v_poll) then
    raise exception 'SFA_POLL_HIDDEN: 투표 내역은 마감 후 공개됩니다.' using errcode = '42501';
  end if;

  select q.value ->> 'id' into v_qid
    from jsonb_array_elements(v_poll.questions) q
   where exists (select 1 from jsonb_array_elements(q.value -> 'options') o where o.value ->> 'id' = p_option_id::text);
  if v_qid is null then
    raise exception 'SFA_POLL_NOT_FOUND: 선택지를 찾을 수 없습니다.';
  end if;

  select count(*) filter (where user_id is not null),
         count(*) filter (where is_member and user_id is null),
         count(*) filter (where not is_member)
    into v_total, v_left, v_guests
    from public.sfa_poll_ballots
   where poll_id = p_poll_id and (answers -> v_qid) ? p_option_id::text;

  select coalesce(jsonb_agg(jsonb_build_object('user_id', t.user_id, 'nickname', t.nickname, 'edited', t.edited) order by t.created_at, t.id), '[]'::jsonb)
    into v_users
    from (
      select b.id, b.user_id, b.created_at, pr.nickname, b.edited_questions ? v_qid as edited
        from public.sfa_poll_ballots b
        left join public.profiles pr on pr.id = b.user_id
       where b.poll_id = p_poll_id and b.user_id is not null and (b.answers -> v_qid) ? p_option_id::text
       order by b.created_at, b.id
       limit 50 offset greatest(coalesce(p_offset, 0), 0)
    ) t;

  return jsonb_build_object('users', v_users, 'total', v_total, 'withdrawn', v_left, 'guests', v_guests);
end;
$$;

-- ---------------------------------------------------------------------
-- 4. 실행 권한
-- ---------------------------------------------------------------------
revoke all on function
  public.sfa_poll_role_rank(uuid), public.sfa_poll_can_manage(bigint), public.sfa_poll_post_visible(bigint),
  public.sfa_poll_is_closed(public.sfa_polls), public.sfa_poll_can_see_results(public.sfa_polls),
  public.sfa_poll_browser_hash(uuid, text), public.sfa_poll_text_length(text), public.sfa_poll_clean_questions(jsonb),
  public.sfa_poll_view(public.sfa_polls, text), public.sfa_sync_polls(bigint, jsonb), public.sfa_poll_existing_post(uuid),
  public.sfa_poll_caps(), public.sfa_save_post_with_polls(bigint, jsonb, jsonb), public.sfa_get_post_polls(bigint, text),
  public.sfa_cast_poll_vote(uuid, text, jsonb), public.sfa_close_poll(uuid, text),
  public.sfa_set_poll_deadline(uuid, timestamptz, text), public.sfa_get_poll_voters(uuid, uuid, int)
from public, anon, authenticated;

grant execute on function
  public.sfa_poll_caps(), public.sfa_get_post_polls(bigint, text), public.sfa_cast_poll_vote(uuid, text, jsonb),
  public.sfa_get_poll_voters(uuid, uuid, int)
to anon, authenticated;
-- sfa_sync_polls / sfa_poll_existing_post 는 sfa_save_post_with_polls 가 본인 권한으로 부름 (함수 안에서 권한을 다시 확인)
grant execute on function
  public.sfa_save_post_with_polls(bigint, jsonb, jsonb), public.sfa_sync_polls(bigint, jsonb), public.sfa_poll_existing_post(uuid),
  public.sfa_close_poll(uuid, text), public.sfa_set_poll_deadline(uuid, timestamptz, text)
to authenticated;

commit;

-- ---------------------------------------------------------------------
-- 5. 이틀 지난 인터넷 주소 기록(알아볼 수 없게 바꾼 값) 매시간 정리
-- ---------------------------------------------------------------------
do $do$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule(
      'sfa_purge_poll_guest_hits',
      '20 * * * *',
      $job$delete from public.sfa_poll_guest_hits where created_at < now() - interval '2 days'$job$
    );
  else
    raise notice 'pg_cron 이 꺼져 있어 예약 정리를 건너뜁니다.';
  end if;
exception when others then
  raise notice '예약 정리 등록 실패 (투표 기능에는 영향 없음): %', sqlerrm;
end
$do$;

notify pgrst, 'reload schema';

-- 확인용: 모두 true 면 정상
select
  to_regclass('public.sfa_polls') is not null as "투표 표",
  to_regclass('public.sfa_poll_ballots') is not null as "참여 기록 표",
  exists (select 1 from pg_proc where proname = 'sfa_cast_poll_vote') as "투표 함수",
  exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'post_drafts' and column_name = 'polls') as "임시보관 칸",
  (public.sfa_poll_caps() ->> 'version')::int >= 2 as "사진 20장·설명";
