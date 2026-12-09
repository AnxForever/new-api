/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
import { api } from '@/lib/api'
import { requireServerSuccess } from '@/lib/server-error-message'

import type {
  AdminVoiceTeam,
  DialogueSpeaker,
  OfficialAccount,
  OfficialAccountInput,
  OfficialCloneOverview,
  SharedVoiceCandidate,
  UserVoiceArtifact,
  UserVoiceJob,
  UserVoiceJobKind,
  VoiceLibraryPool,
  VoiceModel,
  VoiceTask,
} from './types'

const BASE = '/api/user/voice-tools'

export interface OfficialVoiceDesignPreview {
  audio_base_64: string
  generated_voice_id: string
  media_type?: string
  duration_secs?: number
  language?: string
}

async function requireAudioBlob(data: Blob): Promise<Blob> {
  if (!data.type.includes('application/json')) return data
  let message = '官方语音服务暂时不可用'
  try {
    const parsed = JSON.parse(await data.text()) as {
      message?: string
      error?: { message?: string }
    }
    message = parsed.error?.message || parsed.message || message
  } catch {
    // Keep the generic message for a malformed upstream error.
  }
  throw new Error(message)
}

// ---- curated community voices ------------------------------------------

export async function searchSharedVoices(params: {
  query?: string
  page?: number
  language?: string
  gender?: string
}): Promise<{
  voices: SharedVoiceCandidate[]
  has_more: boolean
  page: number
}> {
  const res = await api.get(`${BASE}/library/search`, {
    params: {
      query: params.query ?? '',
      page: params.page ?? 0,
      language: params.language ?? '',
      gender: params.gender ?? '',
    },
  })
  const body = requireServerSuccess(res.data)
  const data = (body?.data ?? body) as {
    voices?: SharedVoiceCandidate[]
    has_more?: boolean
    page?: number
  }
  return {
    voices: Array.isArray(data?.voices) ? data.voices : [],
    has_more: Boolean(data?.has_more),
    page: data?.page ?? params.page ?? 0,
  }
}

export async function getVoiceLibraryPool(): Promise<VoiceLibraryPool> {
  const res = await api.get(`${BASE}/library`)
  const body = requireServerSuccess(res.data)
  const data = (body?.data ?? body) as Partial<VoiceLibraryPool> | undefined
  return {
    items: Array.isArray(data?.items) ? data.items : [],
    quota: data?.quota ?? null,
    max_items: data?.max_items ?? 16,
  }
}

export async function getOfficialCloneOverview(): Promise<OfficialCloneOverview> {
  const res = await api.get(`${BASE}/official-clones`)
  const body = requireServerSuccess(res.data)
  const data = (body?.data ?? body) as
    | Partial<OfficialCloneOverview>
    | undefined
  return {
    totals: { all: 0, active: 0, stowed: 0, owners: 0, ...data?.totals },
    limits: {
      per_user: 0,
      per_user_legacy: 0,
      legacy_cutoff: 0,
      ops_30d: 0,
      idle_seconds: 0,
      ...data?.limits,
    },
    users: Array.isArray(data?.users) ? data.users : [],
    near_stow: Array.isArray(data?.near_stow) ? data.near_stow : [],
  }
}

export interface FishOfficialAccount {
  account_id: string
  label?: string
  state: string
  clones: number
}

export interface OfficialAccountReport {
  provider?: string
  accounts: Array<OfficialAccount | FishOfficialAccount>
  clone_count?: number
  official_error?: string
}

export async function getOfficialAccountReport(): Promise<OfficialAccountReport> {
  const res = await api.get(`${BASE}/official-accounts`)
  const body = requireServerSuccess(res.data)
  const data = body?.data as
    | (Partial<OfficialAccountReport> & {
        accounts?: OfficialAccountReport['accounts']
      })
    | undefined
  return {
    provider: data?.provider,
    accounts: Array.isArray(data?.accounts) ? data.accounts : [],
    clone_count: data?.clone_count,
    official_error: data?.official_error,
  }
}

// ---- official account registry ------------------------------------------

export async function getOfficialAccounts(): Promise<OfficialAccount[]> {
  const res = await api.get(`${BASE}/official-accounts`)
  const body = requireServerSuccess(res.data)
  const data = body?.data as { accounts?: OfficialAccount[] } | undefined
  return Array.isArray(data?.accounts) ? data.accounts : []
}

/** The key goes to the adapter once and is never sent back. */
export async function addOfficialAccount(
  input: OfficialAccountInput & { key: string }
): Promise<void> {
  const res = await api.post(`${BASE}/official-accounts`, input)
  requireServerSuccess(res.data)
}

export async function updateOfficialAccount(
  keyId: string,
  input: OfficialAccountInput
): Promise<void> {
  const res = await api.post(`${BASE}/official-accounts/${keyId}`, input)
  requireServerSuccess(res.data)
}

export async function sweepOfficialAccounts(): Promise<{ busy: boolean }> {
  const res = await api.post(`${BASE}/official-accounts/sweep`)
  const body = requireServerSuccess(res.data)
  const data = body?.data as { busy?: boolean } | undefined
  return { busy: Boolean(data?.busy) }
}

export async function getVoicePackageTeams(params: {
  status: string
  page: number
  pageSize: number
}): Promise<{ items: AdminVoiceTeam[]; total: number }> {
  const res = await api.get(`${BASE}/voice-package/teams`, {
    params: {
      status: params.status,
      p: params.page,
      page_size: params.pageSize,
    },
  })
  const body = requireServerSuccess(res.data)
  const data = body?.data as
    | { items?: AdminVoiceTeam[]; total?: number }
    | undefined
  return {
    items: Array.isArray(data?.items) ? data.items : [],
    total: data?.total ?? 0,
  }
}

export async function addVoiceLibraryItem(
  voice: SharedVoiceCandidate
): Promise<void> {
  const res = await api.post(`${BASE}/library`, {
    shared_voice_id: voice.voice_id,
    public_owner_id: voice.public_owner_id,
    name: voice.name,
    language: voice.language,
    gender: voice.gender,
    accent: voice.accent,
    use_case: voice.use_case,
    description: voice.description,
    preview_url: voice.preview_url,
    image_url: voice.image_url,
  })
  requireServerSuccess(res.data)
}

export async function removeVoiceLibraryItem(id: number): Promise<void> {
  const res = await api.delete(`${BASE}/library/${id}`)
  requireServerSuccess(res.data)
}

export async function createSoundEffect(
  params: {
    text: string
    duration_seconds?: number
    prompt_influence?: number
    loop?: boolean
  },
  scope: 'admin' | 'user' = 'admin'
): Promise<Blob> {
  const url =
    scope === 'user'
      ? '/api/user/voices/sound-effects'
      : `${BASE}/sound-effects`
  const res = await api.post(url, params, {
    responseType: 'blob',
  })
  return requireAudioBlob(res.data as Blob)
}

export interface MusicCompositionSection {
  section_name: string
  positive_local_styles?: string[]
  negative_local_styles?: string[]
  duration_ms: number
  lines?: string[]
  text?: string
}

export interface MusicCompositionPlan {
  positive_global_styles?: string[]
  negative_global_styles?: string[]
  sections?: MusicCompositionSection[]
  chunks?: Array<Record<string, unknown>>
  [key: string]: unknown
}

export interface CreateMusicResult {
  blob: Blob
  songID?: string
}

export async function createMusicWithMeta(
  params: {
    prompt?: string
    music_length_ms?: number
    force_instrumental?: boolean
    model_id?: string
    composition_plan?: MusicCompositionPlan
    seed?: number
    respect_sections_durations?: boolean
    store_for_inpainting?: boolean
    sign_with_c2pa?: boolean
    output_format?: string
  },
  scope: 'admin' | 'user' = 'admin'
): Promise<CreateMusicResult> {
  const { output_format, ...body } = params
  const url = scope === 'user' ? '/api/user/voices/music' : `${BASE}/music`
  const res = await api.post(url, body, {
    params: output_format ? { output_format } : undefined,
    // Upstream allows ten-minute tracks and the gateway client waits up to
    // twelve minutes, so the studio must not time out earlier than that.
    timeout: 720_000,
    responseType: 'blob',
  })
  const blob = await requireAudioBlob(res.data as Blob)
  const rawSongID = res.headers?.['song-id']
  const songID =
    typeof rawSongID === 'string' && rawSongID.trim() !== ''
      ? rawSongID.trim()
      : undefined
  return { blob, songID }
}

export async function createMusic(
  params: Parameters<typeof createMusicWithMeta>[0],
  scope: 'admin' | 'user' = 'admin'
): Promise<Blob> {
  const { blob } = await createMusicWithMeta(params, scope)
  return blob
}

export async function createMusicPlan(params: {
  prompt: string
  music_length_ms?: number
  model_id?: string
  source_composition_plan?: MusicCompositionPlan
}): Promise<MusicCompositionPlan> {
  const res = await api.post('/api/user/voices/music/plan', params, {
    timeout: 120_000,
  })
  requireServerSuccess(res.data)
  return (res.data?.data ?? {}) as MusicCompositionPlan
}

export type MusicStemVariation = 'two_stems_v1' | 'six_stems_v1'

export async function separateMusicStems(params: {
  file: Blob | File
  filename?: string
  stem_variation_id?: MusicStemVariation
  output_format?: string
}): Promise<Blob> {
  const form = new FormData()
  const filename =
    params.filename ||
    (params.file instanceof File ? params.file.name : 'track.mp3')
  form.append('file', params.file, filename)
  if (params.stem_variation_id) {
    form.append('stem_variation_id', params.stem_variation_id)
  }
  const res = await api.post('/api/user/voices/music/stem-separation', form, {
    params: params.output_format
      ? { output_format: params.output_format }
      : undefined,
    timeout: 720_000,
    responseType: 'blob',
  })
  return requireAudioBlob(res.data as Blob)
}

export async function createVoiceDesignPreviews(params: {
  voice_description: string
  text?: string
  guidance_scale?: number
  should_enhance?: boolean
}): Promise<OfficialVoiceDesignPreview[]> {
  const res = await api.post(`${BASE}/voice-design/previews`, params)
  requireServerSuccess(res.data)
  const data = (res.data?.data ?? {}) as {
    previews?: OfficialVoiceDesignPreview[]
  }
  return Array.isArray(data.previews) ? data.previews : []
}

export async function createVoiceFromDesign(params: {
  voice_name: string
  voice_description: string
  generated_voice_id: string
}): Promise<{ voice_id: string; name?: string }> {
  const res = await api.post(`${BASE}/voice-design/voices`, params)
  requireServerSuccess(res.data)
  return (res.data?.data ?? {}) as { voice_id: string; name?: string }
}

export interface ForcedAlignmentCharacter {
  text: string
  start: number
  end: number
}

// The clip has to be at least ~4.6 seconds; the upstream answers 400
// `audio_too_short` otherwise, which `requireAudioBlob` surfaces verbatim.
export async function isolateAudio(
  file: File,
  scope: 'admin' | 'user' = 'admin'
): Promise<Blob> {
  const form = new FormData()
  form.append('audio', file)
  const url =
    scope === 'user' ? '/api/user/voices/isolate' : `${BASE}/audio-isolation`
  const res = await api.post(url, form, {
    // Isolation takes 100+ seconds on a ten-second clip.
    timeout: 300_000,
    responseType: 'blob',
  })
  return requireAudioBlob(res.data as Blob)
}

export async function alignTranscript(
  file: File,
  text: string
): Promise<ForcedAlignmentCharacter[]> {
  const form = new FormData()
  form.append('file', file)
  form.append('text', text)
  const res = await api.post(`${BASE}/alignment`, form, { timeout: 180_000 })
  requireServerSuccess(res.data)
  const data = (res.data?.data ?? {}) as {
    characters?: ForcedAlignmentCharacter[]
  }
  return Array.isArray(data.characters) ? data.characters : []
}

export interface WatermarkDetails {
  product?: string
  model?: string
  generated_at?: string
  unique_id?: string
}

export interface WatermarkCheckResult {
  is_detected: boolean
  details?: WatermarkDetails | null
}

// The upstream check is in beta and free; it only inspects the uploaded audio.
export async function checkWatermark(
  file: File
): Promise<WatermarkCheckResult> {
  const form = new FormData()
  form.append('file', file)
  const res = await api.post(`${BASE}/content-provenance/watermark`, form, {
    timeout: 120_000,
  })
  requireServerSuccess(res.data)
  const data = (res.data?.data ?? {}) as WatermarkCheckResult
  return {
    is_detected: data.is_detected === true,
    details: data.details ?? null,
  }
}

export async function listVoiceTasks(
  kind: string,
  page: number,
  pageSize: number
): Promise<{ tasks: VoiceTask[]; has_more: boolean }> {
  const res = await api.get(`${BASE}/history`, {
    params: { kind, page, page_size: pageSize },
  })
  const data = res.data?.data as
    | { tasks?: VoiceTask[]; has_more?: boolean }
    | undefined
  return { tasks: data?.tasks ?? [], has_more: data?.has_more === true }
}

export async function getVoiceTask(
  kind: string,
  id: string
): Promise<VoiceTask> {
  const res = await api.get(`${BASE}/history/${encodeURIComponent(id)}`, {
    params: { kind },
  })
  return res.data?.data as VoiceTask
}

export async function retryVoiceTask(kind: string, id: string): Promise<void> {
  await api.post(`${BASE}/history/${encodeURIComponent(id)}/retry`, undefined, {
    params: { kind },
  })
}

export async function deleteVoiceTask(kind: string, id: string): Promise<void> {
  await api.delete(`${BASE}/history/${encodeURIComponent(id)}`, {
    params: { kind },
  })
}

export function voiceTaskFileUrl(
  kind: string,
  id: string,
  file: 'audio' | 'srt'
): string {
  return `${BASE}/history/${encodeURIComponent(id)}/${file}?kind=${kind}`
}

export async function listVoiceLanguages(
  provider: string
): Promise<Array<{ code: string; name: string }>> {
  const res = await api.get(`${BASE}/languages`, { params: { provider } })
  return (res.data?.data ?? []) as Array<{ code: string; name: string }>
}

export async function listVoiceModels(): Promise<VoiceModel[]> {
  const res = await api.get(`${BASE}/models`)
  return (res.data?.data ?? []) as VoiceModel[]
}

export interface UserVoiceCapabilities {
  models: Array<{
    id: string
    upstream_id: string
    provider: string
    purpose?: string
  }>
  actions: Array<{
    kind: UserVoiceJobKind
    model: string
    available: boolean
    can_retry: boolean
    can_delete: boolean
    reason?: string
  }>
  limits?: {
    upload_bytes?: number
    changer_bytes?: number
    changer_seconds?: number
    media_seconds?: number
  }
}

export async function getUserVoiceCapabilities(): Promise<UserVoiceCapabilities> {
  const res = await api.get('/api/user/voice-models')
  requireServerSuccess(res.data)
  const data = res.data?.data as Partial<UserVoiceCapabilities> | undefined
  return {
    models: Array.isArray(data?.models) ? data.models : [],
    actions: Array.isArray(data?.actions) ? data.actions : [],
    limits: data?.limits,
  }
}

export async function listUserVoiceJobs(
  kind: UserVoiceJobKind | 'all',
  page: number,
  pageSize: number
): Promise<{ tasks: UserVoiceJob[]; has_more: boolean; total: number }> {
  const res = await api.get('/api/user/voice-jobs/history', {
    params: {
      kind: kind === 'all' ? undefined : kind,
      page,
      page_size: pageSize,
    },
  })
  requireServerSuccess(res.data)
  const data = res.data?.data as
    | { tasks?: UserVoiceJob[]; has_more?: boolean; total?: number }
    | undefined
  return {
    tasks: Array.isArray(data?.tasks) ? data.tasks : [],
    has_more: data?.has_more === true,
    total: typeof data?.total === 'number' ? data.total : 0,
  }
}

export async function getUserVoiceJob(id: string): Promise<UserVoiceJob> {
  const res = await api.get(
    `/api/user/voice-jobs/history/${encodeURIComponent(id)}`
  )
  requireServerSuccess(res.data)
  return res.data?.data as UserVoiceJob
}

export async function listUserVoiceJobArtifacts(
  id: string
): Promise<UserVoiceArtifact[]> {
  const res = await api.get(`/api/task/${encodeURIComponent(id)}/artifacts`)
  requireServerSuccess(res.data)
  const data = res.data?.data as { artifacts?: UserVoiceArtifact[] } | undefined
  return Array.isArray(data?.artifacts) ? data.artifacts : []
}

export async function deleteUserVoiceJob(id: string): Promise<void> {
  const res = await api.delete(`/api/user/voice-jobs/${encodeURIComponent(id)}`)
  requireServerSuccess(res.data)
}

export async function retryUserVoiceJob(
  kind: UserVoiceJobKind,
  id: string
): Promise<void> {
  const res = await api.post(
    `/pg/vibi/v1/voice-jobs/${kind}/${encodeURIComponent(id)}/retry`,
    {},
    { timeout: 300_000 }
  )
  requireServerSuccess(res.data)
}

export async function createUserVoiceJob(
  kind: UserVoiceJobKind,
  payload: Record<string, unknown> | FormData
): Promise<UserVoiceJob> {
  const res = await api.post(`/pg/vibi/v1/voice-jobs/${kind}`, payload, {
    timeout: 300_000,
  })
  requireServerSuccess(res.data)
  const response = res.data as Record<string, unknown> | undefined
  const responseData =
    response?.data !== null &&
    typeof response?.data === 'object' &&
    !Array.isArray(response.data)
      ? (response.data as Record<string, unknown>)
      : undefined
  const envelopeData = response?.success === true ? responseData : undefined
  const candidates = [
    response?.id,
    response?.task_id,
    envelopeData?.id,
    envelopeData?.task_id,
  ]
  const id = candidates.find(
    (candidate): candidate is string =>
      typeof candidate === 'string' && candidate.trim().length > 0
  )
  if (!response || !id) {
    throw new Error('The voice service did not return a task ID.')
  }
  const topLevelTask =
    typeof response.id === 'string' || typeof response.task_id === 'string'
  const job = topLevelTask
    ? { ...responseData, ...response }
    : (envelopeData ?? response)
  return { ...job, id: id.trim() } as unknown as UserVoiceJob
}

export async function createDialogue(payload: {
  text: string
  speakers: Record<string, DialogueSpeaker>
  pause_between_turns?: number
  name?: string
}): Promise<VoiceTask> {
  const res = await api.post(`${BASE}/dialogue`, payload, { timeout: 60_000 })
  requireServerSuccess(res.data)
  return res.data?.data as VoiceTask
}

export async function createTranscription(form: FormData): Promise<VoiceTask> {
  const res = await api.post(`${BASE}/stt`, form, { timeout: 300_000 })
  requireServerSuccess(res.data)
  return res.data?.data as VoiceTask
}

export async function initDubbingUpload(): Promise<{
  upload_id: string
  chunk_size: number
}> {
  const res = await api.post(`${BASE}/dubbing/upload/init`, undefined, {
    timeout: 60_000,
  })
  const data = res.data?.data as
    | { upload_id?: string; chunk_size?: number }
    | undefined
  if (!data?.upload_id) throw new Error('Unable to start upload')
  return {
    upload_id: data.upload_id,
    chunk_size: data.chunk_size || 50 * 1024 * 1024,
  }
}

export async function uploadDubbingChunk(
  uploadId: string,
  index: number,
  chunk: Blob
): Promise<void> {
  const form = new FormData()
  form.append('upload_id', uploadId)
  form.append('index', String(index))
  form.append('chunk', chunk)
  const res = await api.post(`${BASE}/dubbing/upload/chunk`, form, {
    timeout: 300_000,
  })
  // A rejected part leaves the assembled source short, and the failure would
  // only surface minutes later as a broken dubbing task.
  requireServerSuccess(res.data)
}

export async function completeDubbingUpload(
  form: FormData
): Promise<VoiceTask> {
  const res = await api.post(`${BASE}/dubbing/upload/complete`, form, {
    timeout: 300_000,
  })
  requireServerSuccess(res.data)
  return res.data?.data as VoiceTask
}

export async function createVoiceChanger(form: FormData): Promise<VoiceTask> {
  const res = await api.post(`${BASE}/changer`, form, { timeout: 300_000 })
  // The proxy answers 200 with success:false when the provider refuses the
  // job, so an unchecked response reads as "queued" while nothing was created.
  requireServerSuccess(res.data)
  return res.data?.data as VoiceTask
}
