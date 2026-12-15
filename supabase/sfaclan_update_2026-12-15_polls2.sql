-- =====================================================================
--  SFAClan 업데이트 SQL (2026-12-15) - 게시글 투표 2차
--  사용법: Supabase 대시보드 → SQL Editor → New query → 이 파일 내용 전체 붙여넣기 → Run
--  * 먼저 sfaclan_update_2026-12-13_polls.sql (투표 1차) 가 적용되어 있어야 합니다.
--  * 여러 번 실행해도 안전합니다. (이미 있는 투표·표·알림은 그대로 둠)
--  * 코드 배포 전·후 어느 쪽에 실행해도 사이트가 깨지지 않습니다.
--
--  내용
--   1. 투표 복제·결과 내려받기 권한 (투표를 만든 사람, 제작자·최고관리자. 이벤트 투표 복제는 제작자·최고관리자만)
--   2. 투표 관리 목록 (진행 중 / 마감됨, 검색. 회원은 자기 투표만, 제작자·최고관리자는 전체도)
--   3. 결과 내려받기 (익명 투표는 집계만)
--   4. 이벤트 투표 알림
--      - 시작: 모든 회원에게 한 번 ([회원에게 알리기] 를 켠 이벤트만)
--      - 마감 24시간 전: 아직 참여하지 않은 회원에게만 한 번 (마감 시간이 없거나, 시작부터 마감까지 하루가 안 되면 보내지 않음)
--      - 알림 목록에 쌓이고 앱 OS 알림으로도 감. [알림 설정 → 이벤트 투표 알림] 을 끄면 OS 알림만 안 뜸
-- =====================================================================

begin;

-- ---------------------------------------------------------------------
-- 1. 칸 추가
-- ---------------------------------------------------------------------
alter table public.sfa_polls add column if not exists notify_members boolean not null default false;
-- 시작 알림을 보낸 시각 / 마감 24시간 전 알림을 보낸 시각 (한 번만 보내기 위한 기록)
alter table public.sfa_polls add column if not exists notified_start_at timestamptz;
alter table public.sfa_polls add column if not exists reminded_at timestamptz;
create index if not exists sfa_polls_created_by_idx on public.sfa_polls (created_by);
create index if not exists sfa_polls_reminder_idx on public.sfa_polls (closes_at)
  where kind = 'event' and notify_members and reminded_at is null and closed_at is null;

-- 계정 알림 설정: 이벤트 투표 (앱 OS 알림만 제어. 꺼도 알림 목록에는 쌓임)
alter table public.profiles add column if not exists notify_poll_event boolean default true;
grant select (notify_poll_event) on public.profiles to anon, authenticated;
grant update (notify_poll_event) on public.profiles to authenticated;

-- 알림 종류에 이벤트 투표 시작 / 마감 임박 추가
do $$
declare
  c record;
begin
  for c in
    select con.conname
      from pg_constraint con
     where con.conrelid = 'public.user_notifications'::regclass
       and con.contype = 'c'
       and pg_get_constraintdef(con.oid) ilike '%type%'
  loop
    execute format('alter table public.user_notifications drop constraint %I', c.conname);
  end loop;
end $$;
alter table public.user_notifications add constraint user_notifications_type_check
  check (type in ('post_like', 'post_comment', 'comment_reply', 'poll_event_start', 'poll_event_reminder'));

-- ---------------------------------------------------------------------
-- 2. 도우미 (외부에서 직접 호출 불가)
-- ---------------------------------------------------------------------

-- 결과 내려받기 권한: 투표를 만든 사람(또는 글쓴이), 제작자·최고관리자
create or replace function public.sfa_poll_can_export(p public.sfa_polls)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select auth.uid() is not null
     and (p.created_by = auth.uid()
          or public.sfa_is_senior_admin()
          or coalesce((select po.author_id = auth.uid() from public.posts po where po.id = p.post_id), false));
$$;

-- 복제 권한: 위와 같고, 이벤트 투표는 제작자·최고관리자만
create or replace function public.sfa_poll_can_clone(p public.sfa_polls)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.sfa_poll_can_export(p) and (p.kind = 'normal' or public.sfa_is_senior_admin());
$$;

-- 이벤트 투표 시작 알림 (모든 회원에게 한 번. 만든 사람 본인은 제외)
create or replace function public.sfa_poll_notify_start(p_poll_id uuid)
returns int
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_poll public.sfa_polls%rowtype;
  v_title text;
  v_nick text;
  v_count int := 0;
begin
  update public.sfa_polls
     set notified_start_at = now()
   where id = p_poll_id
     and kind = 'event'
     and notify_members
     and notified_start_at is null
     and closed_at is null
     and (closes_at is null or closes_at > now())
  returning * into v_poll;
  if v_poll.id is null then
    return 0;
  end if;

  select po.title into v_title
    from public.posts po
   where po.id = v_poll.post_id and not coalesce(po.is_deleted, false);
  if not found then
    return 0;
  end if;
  select pr.nickname into v_nick from public.profiles pr where pr.id = v_poll.created_by;

  insert into public.user_notifications (recipient_id, actor_id, actor_nickname, type, post_id, post_title)
  select u.id, v_poll.created_by, v_nick, 'poll_event_start', v_poll.post_id, v_title
    from auth.users u
   where u.id is distinct from v_poll.created_by;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

-- 마감 24시간 전 알림 (아직 참여하지 않은 회원에게만 한 번). 예약 작업이 10분마다 부름
create or replace function public.sfa_poll_send_reminders()
returns int
language plpgsql
volatile
security definer
set search_path = public
as $$
declare
  v_poll public.sfa_polls%rowtype;
  v_title text;
  v_nick text;
  v_rows int;
  v_total int := 0;
begin
  for v_poll in
    select p.*
      from public.sfa_polls p
     where p.kind = 'event'
       and p.notify_members
       and p.reminded_at is null
       and p.closed_at is null
       and p.closes_at is not null
       and p.closes_at > now()
       and p.closes_at <= now() + interval '24 hours'
       -- 시작부터 마감까지 하루가 안 되는 투표는 시작 알림만
       and p.closes_at - coalesce(p.notified_start_at, p.created_at) >= interval '1 day'
     for update skip locked
  loop
    update public.sfa_polls set reminded_at = now() where id = v_poll.id;

    select po.title into v_title
      from public.posts po
     where po.id = v_poll.post_id and not coalesce(po.is_deleted, false);
    if not found then
      continue;
    end if;
    select pr.nickname into v_nick from public.profiles pr where pr.id = v_poll.created_by;

    insert into public.user_notifications (recipient_id, actor_id, actor_nickname, type, post_id, post_title)
    select u.id, v_poll.created_by, v_nick, 'poll_event_reminder', v_poll.post_id, v_title
      from auth.users u
     where u.id is distinct from v_poll.created_by
       and not exists (
         select 1 from public.sfa_poll_ballots b
          where b.poll_id = v_poll.id and b.user_id = u.id and b.answers <> '{}'::jsonb);
    get diagnostics v_rows = row_count;
    v_total := v_total + v_rows;
  end loop;
  return v_total;
end;
$$;

-- 투표 결과 화면 (1차와 같고, 복제·내려받기 권한과 알림 상태를 함께 알려 줌)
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
  v_export boolean := public.sfa_poll_can_export(p);
  v_clone boolean := public.sfa_poll_can_clone(p);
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
    'browser_used', v_browser_used,
    'can_export', v_export, 'can_clone', v_clone,
    'notify_members', p.notify_members, 'notified', p.notified_start_at is not null
  );
end;
$$;

-- 글에 들어 있는 투표 저장 (1차와 같고, [회원에게 알리기] 저장과 시작 알림 추가)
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
    -- [회원에게 알리기] 는 이벤트 투표만. 값을 보내지 않은 예전 화면에서 고치면 원래 값 유지 (아래에서 정함)
    v_new.notify_members := false;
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
    v_new.notify_members := v_new.kind = 'event' and coalesce((r ->> 'notify_members')::boolean, v_old.notify_members, false);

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
                                    closes_at, questions, style, created_by, notify_members)
      values (v_new.id, p_post_id, v_new.kind, v_new.multiple, v_new.anonymous, v_new.hide_results, v_new.allow_change,
              v_new.allow_guest, v_new.closes_at, v_new.questions, v_new.style, auth.uid(), v_new.notify_members);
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
           questions = v_new.questions, style = v_new.style, notify_members = v_new.notify_members
     where id = v_new.id;
  end loop;

  delete from public.sfa_polls where post_id = p_post_id and id <> all (v_ids);

  -- [회원에게 알리기] 를 켠 이벤트 투표: 아직 알리지 않았으면 지금 모든 회원에게 알림 (한 번만)
  perform public.sfa_poll_notify_start(p.id)
     from public.sfa_polls p
    where p.post_id = p_post_id and p.kind = 'event' and p.notify_members and p.notified_start_at is null;
end;
$$;

-- ---------------------------------------------------------------------
-- 3. 사이트에서 부르는 함수
-- ---------------------------------------------------------------------

-- version 3 = 투표 2차 (복제·관리·내려받기·이벤트 알림)
create or replace function public.sfa_poll_caps()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object('version', 3, 'can_event', public.sfa_is_senior_admin());
$$;

-- 투표 관리 목록 (20개씩). p_status: open / closed, p_scope: mine / all (all 은 제작자·최고관리자만)
create or replace function public.sfa_list_polls(p_status text default 'open', p_scope text default 'mine', p_query text default null, p_offset int default 0)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  c_page constant int := 20;
  v_uid uuid := auth.uid();
  v_senior boolean := public.sfa_is_senior_admin();
  v_all boolean;
  v_closed boolean := p_status = 'closed';
  v_q text := lower(btrim(left(coalesce(p_query, ''), 50)));
  v_items jsonb;
  v_count int;
begin
  if v_uid is null then
    raise exception 'SFA_POLL_LOGIN: 로그인이 필요합니다.' using errcode = '42501';
  end if;
  v_all := p_scope = 'all' and v_senior;

  with base as (
    select p.*, po.title as post_title, po.author_id, po.feed_type, to_jsonb(po) ->> 'post_no' as post_no
      from public.sfa_polls p
      join public.posts po on po.id = p.post_id
     where (v_all or p.created_by = v_uid or po.author_id = v_uid)
       and not coalesce(po.is_deleted, false)
       and public.sfa_poll_is_closed(p) = v_closed
       and (v_q = ''
            or position(v_q in lower(coalesce(po.title, ''))) > 0
            or exists (
              select 1 from jsonb_array_elements(p.questions) q
               where position(v_q in lower(regexp_replace(coalesce(q ->> 'html', ''), '<[^>]*>', '', 'g'))) > 0))
     order by p.created_at desc, p.id
     limit c_page + 1 offset greatest(coalesce(p_offset, 0), 0)
  ), numbered as (
    select b.*, row_number() over (order by b.created_at desc, b.id) as rn from base b
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', n.id, 'kind', n.kind, 'post_id', n.post_id, 'post_no', n.post_no, 'feed_type', n.feed_type,
           'title', n.post_title, 'question_html', n.questions -> 0 ->> 'html', 'question_count', jsonb_array_length(n.questions),
           'closes_at', n.closes_at, 'closed_at', n.closed_at, 'created_at', n.created_at,
           'anonymous', n.anonymous, 'hide_results', n.hide_results,
           'participants', (select count(*) from public.sfa_poll_ballots x where x.poll_id = n.id and x.answers <> '{}'::jsonb),
           'mine', n.created_by = v_uid or n.author_id = v_uid,
           'can_manage', public.sfa_poll_can_manage(n.post_id),
           'can_export', n.created_by = v_uid or n.author_id = v_uid or v_senior,
           'can_clone', (n.created_by = v_uid or n.author_id = v_uid or v_senior) and (n.kind = 'normal' or v_senior)
         ) order by n.rn) filter (where n.rn <= c_page), '[]'::jsonb),
         count(*)
    into v_items, v_count
    from numbered n;

  return jsonb_build_object('items', v_items, 'has_more', v_count > c_page, 'can_all', v_senior);
end;
$$;

-- 결과 내려받기 (투표를 만든 사람, 제작자·최고관리자). 익명 투표는 누가 골랐는지(ballots) 없이 집계만
create or replace function public.sfa_poll_export(p_poll_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_poll public.sfa_polls%rowtype;
  v_post jsonb;
  v_counts jsonb;
  v_ballots jsonb;
  v_members int;
  v_guests int;
begin
  select * into v_poll from public.sfa_polls where id = p_poll_id;
  if v_poll.id is null or not public.sfa_poll_post_visible(v_poll.post_id) then
    raise exception 'SFA_POLL_NOT_FOUND: 투표를 찾을 수 없습니다.';
  end if;
  if not public.sfa_poll_can_export(v_poll) then
    raise exception 'SFA_POLL_FORBIDDEN: 투표를 만든 사람과 제작자·최고관리자만 결과를 내려받을 수 있습니다.' using errcode = '42501';
  end if;

  select jsonb_build_object('id', po.id, 'title', po.title, 'feed_type', po.feed_type, 'post_no', to_jsonb(po) ->> 'post_no')
    into v_post
    from public.posts po where po.id = v_poll.post_id;

  select count(*) filter (where is_member), count(*) filter (where not is_member)
    into v_members, v_guests
    from public.sfa_poll_ballots
   where poll_id = v_poll.id and answers <> '{}'::jsonb;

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
       where b.poll_id = v_poll.id
       group by x.oid
    ) c;

  if not v_poll.anonymous then
    select coalesce(jsonb_agg(jsonb_build_object(
             'nickname', pr.nickname,
             'state', case when b.user_id is not null then 'member' when b.is_member then 'withdrawn' else 'guest' end,
             'answers', b.answers,
             'edited', b.edited_questions,
             'created_at', b.created_at,
             'updated_at', b.updated_at
           ) order by b.created_at, b.id), '[]'::jsonb)
      into v_ballots
      from public.sfa_poll_ballots b
      left join public.profiles pr on pr.id = b.user_id
     where b.poll_id = v_poll.id and b.answers <> '{}'::jsonb;
  end if;

  return jsonb_build_object(
    'poll', jsonb_build_object(
      'id', v_poll.id, 'kind', v_poll.kind, 'multiple', v_poll.multiple, 'anonymous', v_poll.anonymous,
      'hide_results', v_poll.hide_results, 'allow_change', v_poll.allow_change, 'allow_guest', v_poll.allow_guest,
      'closes_at', v_poll.closes_at, 'closed_at', v_poll.closed_at, 'closed', public.sfa_poll_is_closed(v_poll),
      'created_at', v_poll.created_at, 'questions', v_poll.questions),
    'post', v_post,
    'members', v_members,
    'guests', v_guests,
    'counts', v_counts,
    'ballots', v_ballots,
    'exported_at', now()
  );
end;
$$;

-- 앱 푸시 내용 만들기 (2026-10-10 과 같고, 이벤트 투표 알림 문구 추가. 사이트 src/lib/notifications.ts 와 같은 문구)
create or replace function public.sfa_push_build(p_table text, p_id bigint)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_table text := lower(btrim(coalesce(p_table, '')));
  v_row jsonb;
  v_type text;
  v_title text;
  v_body text;
  v_data jsonb;
  v_who text;
  v_text text;
  v_setting text;
  v_candidates uuid[] := '{}'::uuid[];
  v_exclude text;
  v_recipients uuid[] := '{}'::uuid[];
  v_tokens jsonb;
begin
  if p_id is null then
    return jsonb_build_object('tokens', '[]'::jsonb, 'reason', 'invalid_id');
  end if;

  if v_table = 'user_notifications' then
    select to_jsonb(n) into v_row from public.user_notifications n where n.id = p_id;
    if v_row is null then
      return jsonb_build_object('tokens', '[]'::jsonb, 'reason', 'not_found');
    end if;

    v_type := v_row ->> 'type';
    v_who := coalesce(nullif(v_row ->> 'actor_nickname', ''), '누군가');

    if v_type = 'post_like' then
      v_title := '좋아요';
      v_setting := 'notify_post_like';
      v_body := v_who || '님이 회원님의 게시글을 좋아합니다.';
    elsif v_type in ('poll_event_start', 'poll_event_reminder') then
      v_setting := 'notify_poll_event';
      v_text := public.sfa_push_clip_text(v_row ->> 'post_title', 40, true);
      if v_type = 'poll_event_start' then
        v_title := '이벤트 투표';
        v_body := case
          when v_text <> '' then '새 이벤트 투표가 시작되었습니다: "' || v_text || '"'
          else '새 이벤트 투표가 시작되었습니다.'
        end;
      else
        v_title := '이벤트 투표 마감 임박';
        v_body := case
          when v_text <> '' then '참여하지 않은 이벤트 투표가 24시간 안에 마감됩니다: "' || v_text || '"'
          else '참여하지 않은 이벤트 투표가 24시간 안에 마감됩니다.'
        end;
      end if;
    else
      v_text := public.sfa_push_clip_text(v_row ->> 'content_preview', 40, true);
      if v_type = 'comment_reply' then
        v_title := '새 답글';
        v_setting := 'notify_comment_reply';
        v_body := case
          when v_text <> '' then v_who || '님이 회원님의 댓글에 답글을 남겼습니다: "' || v_text || '"'
          else v_who || '님이 회원님의 댓글에 답글을 남겼습니다.'
        end;
      else
        v_title := '새 댓글';
        v_setting := 'notify_post_comment';
        v_body := case
          when v_text <> '' then v_who || '님이 회원님의 게시글에 댓글을 남겼습니다: "' || v_text || '"'
          else v_who || '님이 회원님의 게시글에 댓글을 남겼습니다.'
        end;
      end if;
    end if;

    v_data := jsonb_strip_nulls(jsonb_build_object(
      'kind', 'user',
      'id', p_id::text,
      'type', v_type,
      'post_id', v_row ->> 'post_id',
      'comment_id', v_row ->> 'comment_id'
    ));

    if v_row ->> 'recipient_id' is not null then
      v_candidates := array[(v_row ->> 'recipient_id')::uuid];
    end if;

  elsif v_table = 'admin_notifications' then
    select to_jsonb(a) into v_row from public.admin_notifications a where a.id = p_id;
    if v_row is null then
      return jsonb_build_object('tokens', '[]'::jsonb, 'reason', 'not_found');
    end if;

    v_type := v_row ->> 'type';
    -- 신고 문구 앞뒤 공백 정리 (사이트의 message.trim() 과 같은 공백 문자 기준)
    v_text := regexp_replace(
      coalesce(v_row ->> 'message', ''),
      '^[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+|[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+$',
      '',
      'g'
    );
    if v_type = 'report' then
      v_title := '신고 접수';
      v_body := coalesce(nullif(v_text, ''), '새 신고가 접수되었습니다.');
      v_exclude := nullif(v_row ->> 'reporter_id', '');
    elsif v_type = 'review_required' then
      v_title := '신고 검토 필요';
      v_body := coalesce(nullif(v_text, ''), '신고가 누적되어 검토가 필요합니다.');
    else
      -- 예전 방식 기록(auto_deleted) 등은 푸시하지 않음
      return jsonb_build_object('tokens', '[]'::jsonb, 'reason', 'unsupported_type');
    end if;

    v_setting := 'notify_admin_report';
    v_data := jsonb_strip_nulls(jsonb_build_object(
      'kind', 'report',
      'id', p_id::text,
      'type', v_type,
      'post_id', v_row ->> 'post_id',
      'comment_id', v_row ->> 'comment_id'
    ));
    select coalesce(array_agg(s.id), '{}'::uuid[]) into v_candidates
      from public.sfa_push_staff_ids(false) as s(id);

  elsif v_table = 'site_suggestions' then
    select to_jsonb(s) into v_row from public.site_suggestions s where s.id = p_id;
    if v_row is null then
      return jsonb_build_object('tokens', '[]'::jsonb, 'reason', 'not_found');
    end if;

    v_title := '새 건의사항';
    v_body := coalesce(nullif(v_row ->> 'user_nickname', ''), '익명사용자')
              || ': [' || coalesce(v_row ->> 'category', '') || '] '
              || coalesce(v_row ->> 'title', '');
    v_setting := 'notify_admin_suggestion';
    v_exclude := nullif(v_row ->> 'user_id', '');
    v_data := jsonb_build_object('kind', 'suggestion', 'id', p_id::text);
    select coalesce(array_agg(s.id), '{}'::uuid[]) into v_candidates
      from public.sfa_push_staff_ids(true) as s(id);

  elsif v_table = 'blacklist_appeals' then
    select to_jsonb(b) into v_row from public.blacklist_appeals b where b.id = p_id;
    if v_row is null then
      return jsonb_build_object('tokens', '[]'::jsonb, 'reason', 'not_found');
    end if;

    v_title := '블랙리스트 이의제기';
    v_body := coalesce(nullif(v_row ->> 'user_nickname', ''), '익명사용자')
              || ': ' || public.sfa_push_clip_text(v_row ->> 'message', 80, false);
    v_setting := 'notify_admin_appeal';
    v_data := jsonb_build_object('kind', 'appeal', 'id', p_id::text);
    select coalesce(array_agg(s.id), '{}'::uuid[]) into v_candidates
      from public.sfa_push_staff_ids(false) as s(id);

  else
    return jsonb_build_object('tokens', '[]'::jsonb, 'reason', 'unsupported_table');
  end if;

  -- 계정 알림 설정 반영 (설정이 없거나 null 이면 켜진 것으로 봄)
  select coalesce(array_agg(distinct c.uid), '{}'::uuid[])
    into v_recipients
    from unnest(v_candidates) as c(uid)
    left join public.profiles p on p.id::text = c.uid::text
   where c.uid is not null
     and coalesce((to_jsonb(p) ->> v_setting)::boolean, true)
     and (v_exclude is null or c.uid::text <> v_exclude);

  -- 안드로이드 앱 기기만 (토큰은 기본키라 중복 없음)
  select coalesce(
           jsonb_agg(jsonb_build_object('token', t.token, 'platform', t.platform)
                     order by t.updated_at desc, t.token),
           '[]'::jsonb)
    into v_tokens
    from public.push_tokens t
   where t.platform = 'android'
     and t.user_id = any (v_recipients);

  return jsonb_build_object(
    'title', v_title,
    'body', v_body,
    'data', v_data,
    'tokens', coalesce(v_tokens, '[]'::jsonb)
  );
end;
$$;

-- ---------------------------------------------------------------------
-- 4. 실행 권한
-- ---------------------------------------------------------------------
revoke all on function
  public.sfa_poll_can_export(public.sfa_polls), public.sfa_poll_can_clone(public.sfa_polls),
  public.sfa_poll_notify_start(uuid), public.sfa_poll_send_reminders(),
  public.sfa_list_polls(text, text, text, int), public.sfa_poll_export(uuid)
from public, anon, authenticated;
grant execute on function public.sfa_list_polls(text, text, text, int), public.sfa_poll_export(uuid) to authenticated;

commit;

-- ---------------------------------------------------------------------
-- 5. 마감 24시간 전 알림 예약 (10분마다)
-- ---------------------------------------------------------------------
do $do$
begin
  if not exists (select 1 from pg_extension where extname = 'pg_cron') then
    begin
      create extension if not exists pg_cron with schema pg_catalog;
    exception when others then
      begin
        create extension if not exists pg_cron;
      exception when others then
        raise notice 'pg_cron 을 켤 수 없어 마감 전 알림 예약을 건너뜁니다: %', sqlerrm;
      end;
    end;
  end if;
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule('sfa_poll_event_reminders', '*/10 * * * *', $job$select public.sfa_poll_send_reminders()$job$);
    perform set_config('sfa.poll_reminder_job', 'on', false);
  end if;
exception when others then
  raise notice '마감 전 알림 예약 실패 (투표 기능에는 영향 없음): %', sqlerrm;
end
$do$;

notify pgrst, 'reload schema';

-- 확인용: 모두 true 면 정상
select
  (public.sfa_poll_caps() ->> 'version')::int >= 3 as "투표 2차",
  exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'profiles' and column_name = 'notify_poll_event') as "이벤트 알림 설정",
  coalesce(current_setting('sfa.poll_reminder_job', true), '') = 'on' as "마감 전 알림 예약";
