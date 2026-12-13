// R2 로 옮긴 사진·동영상의 Supabase Storage 원본 정리 (저장 공간 한도 초과 해결)
//
// 아래를 모두 만족하는 파일만 대상:
//   1) R2 의 같은 위치에 크기가 똑같은 파일이 있음
//   2) DB 어디에서도 Supabase 주소로 쓰이지 않음 (sfa_supabase_media_keys_in_use – media_to_r2.sql 을 먼저 실행)
//   3) 올린 지 3일이 지남 (지금 글 쓰는 중인 사진 보호)
// avatars, app-releases, app-signing-backup 버킷은 절대 건드리지 않음 (BUCKETS 에 없음)
//
// MODE=preview (기본): 개수·크기만 출력 / MODE=delete: 실제로 지움 (되돌릴 수 없음)

import { createClient } from '@supabase/supabase-js'
import { AwsClient } from 'aws4fetch'

const BUCKETS = ['posts', 'post-images', 'post-videos', 'comment-images']
const MIN_AGE_MS = 3 * 24 * 60 * 60 * 1000
const CONCURRENCY = 8

const need = (name) => {
  const v = process.env[name]
  if (!v) throw new Error(`환경변수 ${name} 가 없습니다.`)
  return v
}
const MODE = process.env.MODE || 'preview'
if (!['preview', 'delete'].includes(MODE)) throw new Error(`MODE 는 preview / delete 중 하나여야 합니다: ${MODE}`)

const supabase = createClient(need('SUPABASE_URL'), need('SUPABASE_SERVICE_ROLE_KEY'), { auth: { persistSession: false, autoRefreshToken: false } })
const r2 = new AwsClient({ accessKeyId: need('R2_ACCESS_KEY_ID'), secretAccessKey: need('R2_SECRET_ACCESS_KEY'), service: 's3', region: 'auto' })
const r2Root = `https://${need('R2_ACCOUNT_ID')}.r2.cloudflarestorage.com/${need('R2_BUCKET')}`
const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)}MB`
const sum = (files) => files.reduce((n, f) => n + f.size, 0)

const listAll = async (bucket, prefix = '') => {
  const files = []
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await supabase.storage.from(bucket).list(prefix, { limit: 1000, offset, sortBy: { column: 'name', order: 'asc' } })
    if (error) throw new Error(`${bucket}/${prefix} 목록 조회 실패: ${error.message}`)
    for (const item of data ?? []) {
      const path = prefix ? `${prefix}/${item.name}` : item.name
      if (item.id === null) files.push(...(await listAll(bucket, path)))
      else if (item.name !== '.emptyFolderPlaceholder') {
        files.push({ bucket, path, key: `${bucket}/${path}`, size: item.metadata?.size ?? -1, created: Date.parse(item.created_at) })
      }
    }
    if ((data ?? []).length < 1000) return files
  }
}

const r2Size = async (key) => {
  // Accept-Encoding 을 끄지 않으면 압축 전송으로 Content-Length 가 빠질 수 있음
  const res = await r2.fetch(`${r2Root}/${key.split('/').map(encodeURIComponent).join('/')}`, { method: 'HEAD', headers: { 'Accept-Encoding': 'identity' } })
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`R2 확인 실패 ${key}: ${res.status}`)
  return Number(res.headers.get('content-length') ?? -2)
}

const fetchInUse = async () => {
  const { data, error } = await supabase.rpc('sfa_supabase_media_keys_in_use')
  if (error || !Array.isArray(data)) throw new Error(`사용 중인 주소를 확인하지 못해 중단합니다 (media_to_r2.sql 을 먼저 실행): ${error?.message}`)
  return new Set(
    data.flatMap((key) => {
      try {
        return [key, decodeURIComponent(key)]
      } catch {
        return [key]
      }
    })
  )
}

const main = async () => {
  const inUse = await fetchInUse()
  const files = (await Promise.all(BUCKETS.map((b) => listAll(b)))).flat()
  const keep = { 'Supabase 주소로 쓰는 중': [], '3일이 안 됨': [], 'R2 에 없음': [], 'R2 와 크기가 다름': [] }
  const targets = []
  let next = 0
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < files.length) {
        const file = files[next++]
        if (inUse.has(file.key)) keep['Supabase 주소로 쓰는 중'].push(file)
        else if (!(Date.now() - file.created > MIN_AGE_MS)) keep['3일이 안 됨'].push(file)
        else {
          const size = await r2Size(file.key)
          if (size === null) keep['R2 에 없음'].push(file)
          else if (size !== file.size) keep['R2 와 크기가 다름'].push(file)
          else targets.push(file)
        }
      }
    })
  )

  console.log(`Supabase 사진·동영상 ${files.length}개, ${mb(sum(files))}`)
  console.log(`지울 수 있는 것 ${targets.length}개, ${mb(sum(targets))}`)
  for (const bucket of BUCKETS) {
    const list = targets.filter((f) => f.bucket === bucket)
    console.log(`  - ${bucket}: ${list.length}개, ${mb(sum(list))}`)
  }
  for (const [reason, list] of Object.entries(keep)) {
    console.log(`남김 (${reason}) ${list.length}개, ${mb(sum(list))}`)
    for (const f of list.slice(0, 30)) console.log(`  · ${f.key} ${f.size}`)
  }
  if (MODE !== 'delete') {
    console.log('미리보기라 아무것도 지우지 않았습니다.')
    return
  }

  let removed = 0
  for (const bucket of BUCKETS) {
    const paths = targets.filter((f) => f.bucket === bucket).map((f) => f.path)
    for (let i = 0; i < paths.length; i += 100) {
      const { data, error } = await supabase.storage.from(bucket).remove(paths.slice(i, i + 100))
      if (error) throw new Error(`삭제 실패 ${bucket}: ${error.message} (지금까지 ${removed}개 삭제)`)
      removed += data?.length ?? 0
    }
  }
  console.log(`완료: ${removed}/${targets.length}개 삭제`)
  if (removed !== targets.length) process.exitCode = 1
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
