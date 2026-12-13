-- =====================================================================
--  글·댓글에 남은 Supabase 사진·동영상 주소를 Cloudflare R2 주소로 바꾸기 (2026-12-13)
--  사용법: Supabase 대시보드 → SQL Editor → New query → 전체 붙여넣기 → Run (여러 번 실행해도 안전)
--  * 먼저 GitHub Actions "Storage → R2 이전" 으로 파일 복사가 끝나 있어야 함 (2026-12-13 완료)
--  * 프로필 사진(avatars)·앱 파일(app-releases, app-signing-backup)은 바꾸지 않음
--  * 정리 도구(scripts/supabase-storage-cleanup.mjs)가 쓰는 확인용 함수도 함께 만듦
-- =====================================================================

begin;

-- 아직 Supabase 주소로 쓰이고 있는 사진·동영상 목록 ("버킷/파일"). 서비스 키로만 호출 가능
create or replace function public.sfa_supabase_media_keys_in_use()
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  -- 공개 주소 외에 서명 주소 등 어떤 모양이든 storage 주소면 쓰는 것으로 봄
  v_re constant text := '/storage/v1/(?:[^"''[:space:]<>/]+/)*((?:posts|post-images|post-videos|comment-images)/[^"''[:space:]<>?#)\\&]+)';
  v_keys text[] := '{}';
  v_found text[];
  r record;
begin
  for r in
    select c.table_name, c.column_name
    from information_schema.columns c
    join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
    where c.table_schema = 'public' and t.table_type = 'BASE TABLE'
      and (c.data_type in ('text', 'character varying', 'jsonb', 'json') or c.data_type = 'ARRAY')
  loop
    execute format(
      'select array_agg(distinct m[1]) from public.%I, regexp_matches(%I::text, %L, ''g'') as m where %I::text like ''%%/storage/v1/%%''',
      r.table_name, r.column_name, v_re, r.column_name
    ) into v_found;
    v_keys := v_keys || coalesce(v_found, '{}');
  end loop;
  return coalesce((select jsonb_agg(distinct k) from unnest(v_keys) as k), '[]'::jsonb);
end;
$$;
revoke all on function public.sfa_supabase_media_keys_in_use() from public, anon, authenticated;
grant execute on function public.sfa_supabase_media_keys_in_use() to service_role;

-- 주소 바꾸기. 수정됨 표시·알림이 생기지 않게 바꾸는 동안만 해당 표의 트리거를 끔 (중간에 실패하면 전부 원래대로)
do $$
declare
  v_r2 constant text := 'https://pub-cfd05b086def4328854fb647123282bc.r2.dev';
  v_pattern constant text := 'https://[a-z0-9-]+\.supabase\.co/storage/v1/object/public/(posts|post-images|post-videos|comment-images)/';
  r record;
  v_count bigint;
begin
  for r in
    select c.table_name, c.column_name, c.data_type
    from information_schema.columns c
    join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
    where c.table_schema = 'public' and t.table_type = 'BASE TABLE'
      and c.data_type in ('text', 'character varying', 'jsonb', 'json')
      and c.is_generated = 'NEVER'
  loop
    execute format('select count(*) from public.%I where %I::text ~ %L', r.table_name, r.column_name, v_pattern) into v_count;
    continue when v_count = 0;
    execute format('alter table public.%I disable trigger user', r.table_name);
    execute format(
      'update public.%I set %I = regexp_replace(%I::text, %L, %L, ''g'')::%s where %I::text ~ %L',
      r.table_name, r.column_name, r.column_name, v_pattern, v_r2 || '/\1/', r.data_type, r.column_name, v_pattern
    );
    execute format('alter table public.%I enable trigger user', r.table_name);
  end loop;
end $$;

commit;

notify pgrst, 'reload schema';

-- 확인용: 0 이면 정상
select jsonb_array_length(public.sfa_supabase_media_keys_in_use()) as "남은 옛 주소 (0 이면 성공)";
