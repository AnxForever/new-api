/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.
*/
import { useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'

import {
  TranscriptViewerAudio,
  TranscriptViewerContainer,
  TranscriptViewerPlayPauseButton,
  TranscriptViewerScrubBar,
  TranscriptViewerWords,
} from '@/components/elevenlabs/transcript-viewer'
import { api } from '@/lib/api'

import { getUserVoiceJob, listUserVoiceJobArtifacts } from './api'

const TIMESTAMP = '(\\d+):([0-5]\\d):([0-5]\\d)[,.](\\d{3})'
const SUBTITLE_TIMING = new RegExp(
  `^${TIMESTAMP}\\s+-->\\s+${TIMESTAMP}(?:\\s|$)`
)
const TERMINAL_STATES = new Set(['completed', 'success', 'failed', 'failure'])
const EMPTY_SEGMENTS: Array<{
  text: string
  startTime: number
  endTime: number
}> = []

function parseSubRip(subtitle: string) {
  const cues = subtitle
    .replace(/^\uFEFF/, '')
    .replaceAll(/\r\n?/g, '\n')
    .split(/\n[\t ]*\n/)
  const segments = []
  for (const cue of cues) {
    const lines = cue.trim().split('\n')
    const timingIndex = /^\d+$/.test(lines[0]) ? 1 : 0
    const match = SUBTITLE_TIMING.exec(lines[timingIndex]?.trim() ?? '')
    if (!match) continue

    const parts = match.slice(1).map(Number)
    const startTime =
      parts[0] * 3600 + parts[1] * 60 + parts[2] + parts[3] / 1000
    const endTime = parts[4] * 3600 + parts[5] * 60 + parts[6] + parts[7] / 1000
    const text = lines
      .slice(timingIndex + 1)
      .join('\n')
      .trim()
    if (
      !text ||
      !Number.isFinite(startTime) ||
      !Number.isFinite(endTime) ||
      endTime <= startTime
    ) {
      continue
    }
    segments.push({ text, startTime, endTime })
  }
  return segments.sort((a, b) => a.startTime - b.startTime)
}

export function TranscriptionPreview(props: {
  file: File
  taskId?: string
  resolveArtifactUrl: (url: string) => string | undefined
}) {
  const { t } = useTranslation()
  const [media, setMedia] = useState<{ file: File; url: string }>()

  useEffect(() => {
    const url = URL.createObjectURL(props.file)
    setMedia({ file: props.file, url })
    return () => URL.revokeObjectURL(url)
  }, [props.file])

  const task = useQuery({
    queryKey: ['stt-preview-task', props.taskId],
    enabled: Boolean(props.taskId),
    queryFn: () => getUserVoiceJob(props.taskId ?? ''),
    refetchOnWindowFocus: false,
    refetchInterval: (query) => {
      const status = (query.state.data?.status ?? '').toLowerCase()
      return query.state.status === 'error' || TERMINAL_STATES.has(status)
        ? false
        : 5_000
    },
  })
  const completed = ['completed', 'success'].includes(
    (task.data?.status ?? '').toLowerCase()
  )
  const subtitles = useQuery({
    queryKey: ['stt-preview-subtitle', props.taskId],
    enabled: Boolean(props.taskId && completed),
    queryFn: async ({ signal }) => {
      const artifacts = await listUserVoiceJobArtifacts(props.taskId ?? '')
      const subtitle = artifacts.find((artifact) => {
        const identity = `${artifact.key} ${artifact.type} ${artifact.mime_type ?? ''}`
        return /\bsrt\b|subrip/i.test(identity)
      })
      const source = subtitle
        ? props.resolveArtifactUrl(subtitle.content_url)
        : undefined
      if (!source) return []
      const response = await api.get<string>(source, {
        signal,
        responseType: 'text',
        skipErrorHandler: true,
      })
      return typeof response.data === 'string' ? parseSubRip(response.data) : []
    },
    refetchOnWindowFocus: false,
    retry: false,
  })

  const taskStatus = (task.data?.status ?? '').toLowerCase()
  const pending =
    Boolean(props.taskId) && !task.isError && !TERMINAL_STATES.has(taskStatus)
  const segments = subtitles.data ?? EMPTY_SEGMENTS
  const url = media?.file === props.file ? media.url : undefined
  if (!url) return null

  return (
    <section
      aria-label={props.taskId ? t('Transcript') : t('Preview')}
      className='rounded-lg border'
    >
      <TranscriptViewerContainer
        audioSrc={url}
        segments={segments}
        className='space-y-3 p-3 sm:p-4'
      >
        <div className='flex min-w-0 items-center gap-3'>
          <TranscriptViewerPlayPauseButton />
          <TranscriptViewerScrubBar className='min-w-0 flex-1' />
        </div>
        <TranscriptViewerAudio />
        {segments.length ? (
          <TranscriptViewerWords className='max-h-64 overflow-auto text-sm whitespace-pre-wrap' />
        ) : null}
      </TranscriptViewerContainer>
      {pending || subtitles.isFetching ? (
        <p role='status' className='text-muted-foreground px-4 pb-3 text-xs'>
          {pending ? t('Loading task details…') : t('Loading files…')}
        </p>
      ) : null}
      {task.isError ||
      subtitles.isError ||
      (completed && subtitles.isSuccess && segments.length === 0) ? (
        <p role='status' className='text-muted-foreground px-4 pb-3 text-xs'>
          {t('This task file is unavailable.')}
        </p>
      ) : null}
      {task.data?.error ? (
        <p role='alert' className='text-destructive px-4 pb-3 text-xs'>
          {task.data.error}
        </p>
      ) : null}
    </section>
  )
}
