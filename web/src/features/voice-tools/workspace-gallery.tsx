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
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Download, Loader2, Play, RotateCcw, Trash2 } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { ConfirmDialog } from '@/components/confirm-dialog'
import { CopyButton } from '@/components/copy-button'
import {
  AudioPlayerButton,
  AudioPlayerDuration,
  AudioPlayerProgress,
  AudioPlayerProvider,
  AudioPlayerSpeed,
  AudioPlayerTime,
  useAudioPlayer,
} from '@/components/ui/audio-player'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  deleteVoiceGeneration,
  getVoiceGenerationAudio,
  listVoiceGenerations,
} from '@/features/playground/api'
import type { VoiceGenerationRecord } from '@/features/playground/types'

import {
  deleteUserVoiceJob,
  getUserVoiceJob,
  listUserVoiceJobArtifacts,
  listUserVoiceJobs,
  retryUserVoiceJob,
} from './api'
import type { UserVoiceJob } from './types'

const PAGE_SIZE = 50
const INITIAL_VISIBLE = 30

type WorkKind = 'text' | 'tts' | 'dialogue' | 'stt' | 'changer' | 'dubbing'

const FILTERS: Array<{ value: WorkKind | 'all'; label: string }> = [
  { value: 'all', label: 'All works' },
  { value: 'text', label: 'Single line' },
  { value: 'tts', label: 'Long speech' },
  { value: 'dialogue', label: 'Dialogue' },
  { value: 'stt', label: 'Speech to text' },
  { value: 'changer', label: 'Voice changer' },
  { value: 'dubbing', label: 'AI dubbing' },
]

interface WorkItem {
  key: string
  source: 'generation' | 'job'
  id: string
  kind: WorkKind
  title: string
  meta: string
  createdAt: number
  status?: string
  job?: UserVoiceJob
}

function kindLabel(kind: WorkKind): string {
  return FILTERS.find((option) => option.value === kind)?.label ?? kind
}

function sameOriginArtifactUrl(url: string): string | undefined {
  try {
    const result = new URL(url, window.location.origin)
    if (result.origin !== window.location.origin) return undefined
    return result.href
  } catch {
    return undefined
  }
}

function timeOf(value: string | number): number {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value * 1000 : 0
  }
  const parsed = Date.parse(value)
  return Number.isNaN(parsed) ? 0 : parsed
}

function shortText(text: string, limit = 96): string {
  const trimmed = text.trim()
  return trimmed.length > limit ? `${trimmed.slice(0, limit)}…` : trimmed
}

function statusVariant(status?: string) {
  switch (status) {
    case 'completed':
      return 'default' as const
    case 'failed':
      return 'destructive' as const
    default:
      return 'secondary' as const
  }
}

/** Transcript and downloadable files for one task, fetched only when opened. */
function JobDetail({ id }: { id: string }) {
  const { t } = useTranslation()
  const detail = useQuery({
    queryKey: ['workspace-job', id],
    queryFn: () => getUserVoiceJob(id),
  })
  const completed = detail.data?.status === 'completed'
  const artifacts = useQuery({
    queryKey: ['workspace-job-artifacts', id],
    queryFn: () => listUserVoiceJobArtifacts(id),
    enabled: completed,
  })
  const text = detail.data?.result?.text
  const failure = detail.data?.error
  const hasContent = Boolean(text || failure || completed)

  return (
    <div className='bg-muted/30 space-y-2 border-t px-3 py-3'>
      {detail.isLoading ? (
        <p className='text-muted-foreground flex items-center gap-2 text-sm'>
          <Loader2 className='size-4 animate-spin' />
          {t('Loading task details…')}
        </p>
      ) : null}
      {detail.error ? (
        <p className='text-destructive text-sm'>
          {(detail.error as Error).message}
        </p>
      ) : null}
      {failure ? (
        <div className='space-y-1'>
          <p className='text-sm font-medium'>{t('Failure reason')}</p>
          <p className='text-destructive text-sm whitespace-pre-wrap'>
            {failure}
          </p>
        </div>
      ) : null}
      {!detail.isLoading && !detail.error && !hasContent ? (
        <p className='text-muted-foreground text-sm'>
          {t('No more details for this task.')}
        </p>
      ) : null}
      {text ? (
        <div className='space-y-1'>
          <div className='flex items-center justify-between gap-2'>
            <p className='text-sm font-medium'>{t('Transcript')}</p>
            <CopyButton value={text} size='sm' variant='outline'>
              {t('Copy text')}
            </CopyButton>
          </div>
          <pre className='bg-background max-h-48 overflow-auto rounded-md border p-2 text-xs whitespace-pre-wrap'>
            {text}
          </pre>
        </div>
      ) : null}
      {completed ? (
        <div className='space-y-1'>
          <p className='text-sm font-medium'>{t('Files')}</p>
          {artifacts.isLoading ? (
            <p className='text-muted-foreground text-xs'>{t('Loading files…')}</p>
          ) : null}
          {(artifacts.data ?? []).map((artifact) => {
            const url = sameOriginArtifactUrl(artifact.content_url)
            if (!url) {
              return (
                <p className='text-destructive text-xs' key={artifact.key}>
                  {t('This task file is unavailable.')}
                </p>
              )
            }
            return (
              <a
                className='text-primary inline-flex items-center gap-1 text-xs underline'
                download
                href={url}
                key={artifact.key}
              >
                <Download className='size-3.5' />
                {t(artifact.type === 'audio' ? 'Download audio' : 'Download {{type}}', {
                  type: artifact.type,
                })}
              </a>
            )
          })}
          {!artifacts.isLoading && (artifacts.data?.length ?? 0) === 0 ? (
            <p className='text-muted-foreground text-xs'>
              {t('No downloadable files are available.')}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

function GalleryPlaybackBar(props: {
  playback: {
    key: string
    title: string
    url: string
    download?: { url: string; name: string }
  }
}) {
  const { t } = useTranslation()
  const { playItem } = useAudioPlayer()
  const item = { id: props.playback.key, src: props.playback.url }

  useEffect(() => {
    playItem({ id: props.playback.key, src: props.playback.url })
  }, [playItem, props.playback.key, props.playback.url])

  return (
    <div className='bg-muted/40 space-y-2 rounded-2xl border p-3'>
      <div className='flex items-center justify-between gap-2'>
        <p className='truncate text-sm font-medium'>{props.playback.title}</p>
        {props.playback.download ? (
          <a
            className='text-primary inline-flex shrink-0 items-center gap-1 text-xs underline'
            download={props.playback.download.name}
            href={props.playback.download.url}
          >
            <Download className='size-3.5' aria-hidden='true' />
            {t('Download')}
          </a>
        ) : null}
      </div>
      <div className='flex items-center gap-2.5'>
        <AudioPlayerButton
          className='size-9 shrink-0 rounded-full'
          item={item}
          pauseLabel={t('Pause')}
          playLabel={t('Play')}
        />
        <div className='flex min-w-0 flex-1 items-center gap-2'>
          <AudioPlayerTime item={item} />
          <AudioPlayerProgress item={item} />
          <AudioPlayerDuration item={item} />
        </div>
        <AudioPlayerSpeed
          label={t('Playback speed')}
          normalLabel={t('Normal')}
        />
      </div>
    </div>
  )
}

/**
 * Everything the caller has produced, from quick single-line clips to queued
 * long-form jobs, in one list. Generations are fetched on demand; job audio is
 * read from the task artifacts so nothing is duplicated.
 */
export function WorkspaceGallery() {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const [filter, setFilter] = useState<WorkKind | 'all'>('all')
  const [visible, setVisible] = useState(INITIAL_VISIBLE)
  const [expanded, setExpanded] = useState<string | null>(null)
  const [loadingKey, setLoadingKey] = useState<string | null>(null)
  const [playback, setPlayback] = useState<{
    key: string
    title: string
    url: string
    download?: { url: string; name: string }
  } | null>(null)
  const [pendingDelete, setPendingDelete] = useState<WorkItem | null>(null)
  const [pendingRetry, setPendingRetry] = useState<WorkItem | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const audioCache = useRef(new Map<string, string>())

  const generations = useQuery({
    queryKey: ['workspace-generations'],
    queryFn: listVoiceGenerations,
    refetchOnWindowFocus: false,
  })
  const jobs = useQuery({
    queryKey: ['workspace-jobs'],
    queryFn: () => listUserVoiceJobs('all', 0, PAGE_SIZE),
    refetchOnWindowFocus: false,
    refetchInterval: (query) =>
      (query.state.data?.tasks ?? []).some((task) =>
        ['pending', 'processing', 'unknown'].includes(task.status)
      )
        ? 5_000
        : false,
  })

  useEffect(
    () => () => {
      for (const url of audioCache.current.values()) URL.revokeObjectURL(url)
      audioCache.current.clear()
    },
    []
  )

  const items = useMemo(() => {
    const list: WorkItem[] = []
    for (const record of generations.data ?? []) {
      list.push({
        key: `generation:${record.id}`,
        source: 'generation',
        id: record.id,
        kind: 'text',
        title: shortText(record.text) || t('Audio clip'),
        meta: [record.model, record.voice_name].filter(Boolean).join(' · '),
        createdAt: timeOf(record.created_at),
      })
    }
    for (const job of jobs.data?.tasks ?? []) {
      list.push({
        key: `job:${job.id}`,
        source: 'job',
        id: job.id,
        kind: job.kind,
        title:
          shortText(job.result?.file_name ?? '') ||
          `${t(job.kind)}${job.model ? ` · ${job.model}` : ''}`,
        meta: t(job.status),
        createdAt: timeOf(job.created_at),
        status: job.status,
        job,
      })
    }
    list.sort((a, b) => b.createdAt - a.createdAt)
    return list
  }, [generations.data, jobs.data, t])

  const filtered = useMemo(
    () => (filter === 'all' ? items : items.filter((i) => i.kind === filter)),
    [filter, items]
  )
  const shown = filtered.slice(0, visible)
  const loading = generations.isLoading || jobs.isLoading

  const playGeneration = async (
    item: WorkItem,
    record?: VoiceGenerationRecord
  ) => {
    try {
      let url = audioCache.current.get(item.id)
      if (!url) {
        setLoadingKey(item.key)
        const blob = await getVoiceGenerationAudio(item.id)
        url = URL.createObjectURL(blob)
        audioCache.current.set(item.id, url)
      }
      setPlayback({
        key: item.key,
        title: record?.text ? shortText(record.text) : item.title,
        url,
        download: { url, name: `${item.id}.mp3` },
      })
    } catch (error) {
      toast.error(t((error as Error).message))
    } finally {
      setLoadingKey(null)
    }
  }

  const playJob = async (item: WorkItem) => {
    setLoadingKey(item.key)
    try {
      const artifacts = await listUserVoiceJobArtifacts(item.id)
      const audio = artifacts.find(
        (artifact) =>
          artifact.type === 'audio' ||
          artifact.mime_type?.startsWith('audio/')
      )
      if (!audio) {
        toast.info(t('This task has no audio to play.'))
        return
      }
      const url = sameOriginArtifactUrl(audio.content_url)
      if (!url) {
        toast.error(t('This task file is unavailable.'))
        return
      }
      let extension = '.mp3'
      if (audio.mime_type?.includes('wav')) extension = '.wav'
      else if (audio.mime_type?.includes('ogg')) extension = '.ogg'
      setPlayback({
        key: item.key,
        title: item.title,
        url,
        download: { url, name: `${item.id}${extension}` },
      })
    } catch (error) {
      toast.error(t((error as Error).message))
    } finally {
      setLoadingKey(null)
    }
  }

  const invalidate = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['workspace-generations'] }),
      queryClient.invalidateQueries({ queryKey: ['workspace-jobs'] }),
    ])
  }

  const remove = async (item: WorkItem) => {
    setDeleting(true)
    try {
      if (item.source === 'generation') {
        await deleteVoiceGeneration(item.id)
      } else if (item.job) {
        await deleteUserVoiceJob(item.job.id)
      }
      toast.success(
        item.source === 'generation' ? t('Clip deleted') : t('Task deleted')
      )
      setPendingDelete(null)
      if (playback?.key === item.key) setPlayback(null)
      await invalidate()
    } catch (error) {
      toast.error(t((error as Error).message))
    } finally {
      setDeleting(false)
    }
  }

  const retry = async (item: WorkItem) => {
    if (!item.job) return
    setBusyKey(item.key)
    try {
      await retryUserVoiceJob(item.job.kind, item.job.id)
      toast.success(t('Retry submitted and charged as a new task.'))
      setPendingRetry(null)
      await invalidate()
    } catch (error) {
      toast.error(t((error as Error).message))
    } finally {
      setBusyKey(null)
    }
  }

  return (
    <div className='space-y-4'>
      <Card>
        <CardHeader className='flex flex-row flex-wrap items-center justify-between gap-2'>
          <div>
            <CardTitle>{t('My works')}</CardTitle>
            <p className='text-muted-foreground text-sm'>
              {t(
                'Every clip and task you made, newest first. Play it again or download it without hunting through tabs.'
              )}
            </p>
          </div>
          <Select
            items={FILTERS.map((option) => ({
              value: option.value,
              label: t(option.label),
            }))}
            value={filter}
            onValueChange={(value) => {
              if (!value) return
              setFilter(value as WorkKind | 'all')
              setVisible(INITIAL_VISIBLE)
            }}
          >
            <SelectTrigger className='w-48' aria-label={t('Filter works')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {FILTERS.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {t(option.label)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </CardHeader>
        <CardContent className='space-y-3'>
          {playback ? (
            <AudioPlayerProvider>
              <GalleryPlaybackBar playback={playback} />
            </AudioPlayerProvider>
          ) : null}

          {loading ? (
            <p className='text-muted-foreground flex items-center gap-2 py-6 text-sm'>
              <Loader2 className='size-4 animate-spin' />
              {t('Loading…')}
            </p>
          ) : null}
          {!loading && filtered.length === 0 ? (
            <p className='text-muted-foreground py-6 text-sm'>
              {t('No works here yet. Generate one from the tabs above.')}
            </p>
          ) : null}

          {shown.length > 0 ? (
            <div className='divide-y rounded-md border'>
              {shown.map((item) => {
                const busy = loadingKey === item.key || busyKey === item.key
                const playable =
                  item.source === 'generation' || item.status === 'completed'
                const record =
                  item.source === 'generation'
                    ? (generations.data ?? []).find((r) => r.id === item.id)
                    : undefined
                const terminal =
                  item.status === 'completed' || item.status === 'failed'
                return (
                  <div key={item.key}>
                    <div className='flex flex-wrap items-center gap-2 px-3 py-2'>
                      <div className='min-w-0 flex-1'>
                        <p className='truncate text-sm font-medium'>
                          {item.title}
                        </p>
                        <p className='text-muted-foreground truncate text-xs'>
                          {t(kindLabel(item.kind))}
                          {item.meta ? ` · ${item.meta}` : ''}
                          {item.createdAt
                            ? ` · ${new Date(item.createdAt).toLocaleString()}`
                            : ''}
                        </p>
                      </div>
                      {item.status ? (
                        <Badge variant={statusVariant(item.status)}>
                          {t(item.status)}
                        </Badge>
                      ) : null}
                      <Button
                        size='sm'
                        variant='outline'
                        disabled={!playable || busy}
                        onClick={() =>
                          item.source === 'generation'
                            ? void playGeneration(item, record)
                            : void playJob(item)
                        }
                      >
                        {busy ? (
                          <Loader2 className='size-4 animate-spin' />
                        ) : (
                          <Play className='size-4' />
                        )}
                        {t('Play')}
                      </Button>
                      {item.source === 'job' ? (
                        <>
                          <Button
                            size='sm'
                            variant='outline'
                            onClick={() =>
                              setExpanded((current) =>
                                current === item.key ? null : item.key
                              )
                            }
                          >
                            {expanded === item.key
                              ? t('Hide details')
                              : t('Details')}
                          </Button>
                          {terminal ? (
                            <Button
                              size='sm'
                              variant='outline'
                              disabled={busy}
                              onClick={() => setPendingRetry(item)}
                            >
                              <RotateCcw className='size-4' />
                              {t('Retry')}
                            </Button>
                          ) : null}
                        </>
                      ) : null}
                      <Button
                        size='sm'
                        variant='ghost'
                        disabled={item.source === 'job' && !terminal}
                        onClick={() => setPendingDelete(item)}
                      >
                        <Trash2 className='size-4' />
                      </Button>
                    </div>
                    {expanded === item.key && item.source === 'job' ? (
                      <JobDetail id={item.id} />
                    ) : null}
                  </div>
                )
              })}
            </div>
          ) : null}

          {filtered.length > shown.length ? (
            <Button
              variant='outline'
              onClick={() => setVisible((value) => value + INITIAL_VISIBLE)}
            >
              {t('Show more')}
            </Button>
          ) : null}
        </CardContent>
      </Card>

      <ConfirmDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open && !deleting) setPendingDelete(null)
        }}
        title={
          pendingDelete?.source === 'job'
            ? t('Delete this task?')
            : t('Delete this clip?')
        }
        desc={
          pendingDelete?.source === 'job'
            ? t(
                'This removes the task and its files. It does not refund credits already used.'
              )
            : t('The audio file is removed permanently.')
        }
        destructive
        confirmText={t('Delete')}
        isLoading={deleting}
        handleConfirm={() => {
          if (pendingDelete) void remove(pendingDelete)
        }}
      />

      <ConfirmDialog
        open={pendingRetry !== null}
        onOpenChange={(open) => {
          if (!open && busyKey === null) setPendingRetry(null)
        }}
        title={t('Retry this task?')}
        desc={t('Retry submits the task again and may use credits again.')}
        confirmText={t('Retry')}
        isLoading={busyKey !== null}
        handleConfirm={() => {
          if (pendingRetry) void retry(pendingRetry)
        }}
      />
    </div>
  )
}
