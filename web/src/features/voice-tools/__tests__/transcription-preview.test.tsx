/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.
*/
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { api } from '@/lib/api'

import * as jobs from '../api'
import { TranscriptionForm } from '../user-voice-jobs'

vi.mock('@/lib/creator-studio', () => ({ isCreatorStudio: true }))

const createObjectURL = vi.fn(() => 'blob:uploaded-audio')
const revokeObjectURL = vi.fn()

beforeEach(() => {
  class TestUrl extends URL {
    static createObjectURL = createObjectURL
    static revokeObjectURL = revokeObjectURL
  }
  vi.stubGlobal('URL', TestUrl)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  createObjectURL.mockClear()
  revokeObjectURL.mockClear()
})

test('previews the selected audio and synchronizes the returned subtitle cues after submission', async () => {
  const user = userEvent.setup()
  const file = new File(['source'], 'interview.mp3', { type: 'audio/mpeg' })
  const task = {
    id: 'job-stt-42',
    kind: 'stt' as const,
    status: 'completed' as const,
    created_at: '2026-12-01T08:00:00Z',
  }
  const submit = vi.spyOn(jobs, 'createUserVoiceJob').mockResolvedValue(task)
  vi.spyOn(jobs, 'getUserVoiceJob').mockResolvedValue(task)
  vi.spyOn(jobs, 'listUserVoiceJobArtifacts').mockResolvedValue([
    {
      key: 'srt',
      type: 'subtitle',
      content_url: '/api/task/job-stt-42/artifacts/srt',
    },
  ])
  const getSubtitle = vi.spyOn(api, 'get').mockResolvedValue({
    data: '1\r\n00:00:00,100 --> 00:00:01,000\r\nFirst caption\r\n\r\n2\r\n00:00:02,000 --> 00:00:03,250\r\nSecond caption\r\n',
  })
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  })
  const result = render(
    <QueryClientProvider client={client}>
      <TranscriptionForm billingModel='scribe_v3' />
    </QueryClientProvider>
  )
  await user.upload(screen.getByLabelText(/Select audio or video/), file)
  await screen.findByRole('region', { name: 'Preview' })
  expect(screen.getByRole('slider', { name: 'Audio' })).toBeInTheDocument()
  expect(getSubtitle).not.toHaveBeenCalled()

  await user.click(
    screen.getByRole('checkbox', { name: 'Include SRT subtitles' })
  )
  await user.click(screen.getByRole('button', { name: 'Transcribe' }))
  const second = await screen.findByText('Second caption')
  const form = submit.mock.calls[0]?.[1] as FormData
  expect(form.get('file')).toBe(file)
  expect(form.get('additional_formats')).toBe('srt')
  expect(getSubtitle).toHaveBeenCalledWith(
    `${window.location.origin}/api/task/job-stt-42/artifacts/srt`,
    expect.objectContaining({ responseType: 'text' })
  )
  const audio = result.container.querySelector('audio')
  if (!audio) throw new Error('Missing source audio preview')
  Object.defineProperty(audio, 'duration', { value: 4, configurable: true })
  audio.currentTime = 2.5
  fireEvent.loadedMetadata(audio)
  fireEvent.timeUpdate(audio)
  expect(second).toHaveAttribute('data-status', 'current')
  expect(screen.getByText('First caption')).toHaveAttribute(
    'data-status',
    'spoken'
  )
  result.unmount()
  expect(revokeObjectURL).toHaveBeenCalledWith('blob:uploaded-audio')
})
