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
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import {
  cloneOfficialVoice,
  getOfficialCloneQuota,
  getUserGroups,
  getUserModels,
  synthesizeSpeech,
} from '@/features/playground/api'
import { isolateAudio } from '@/features/voice-tools/api'

import { CloneVoicePage } from '../index'
import { computePeaks, readAudioDuration } from '../lib/audio'

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>()
  return { ...actual, useNavigate: () => vi.fn() }
})

vi.mock('@/features/playground/api', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/features/playground/api')>()
  return {
    ...actual,
    getUserGroups: vi.fn(),
    getUserModels: vi.fn(),
    getOfficialCloneQuota: vi.fn(),
    cloneOfficialVoice: vi.fn(),
    synthesizeSpeech: vi.fn(),
  }
})

vi.mock('@/features/voice-tools/api', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/features/voice-tools/api')>()
  return { ...actual, isolateAudio: vi.fn() }
})

vi.mock('../lib/audio', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/audio')>()
  return {
    ...actual,
    readAudioDuration: vi.fn(),
    computePeaks: vi.fn(),
  }
})

const quota = {
  account: {
    slots_used: 1,
    slot_limit: 30,
    edits_used: 0,
    edit_limit: 95,
    reset_unix: 0,
  },
  user: { clones: 0, max_clones: 2, ops_30d: 0, max_ops: 5 },
}

beforeEach(() => {
  URL.createObjectURL = vi.fn(() => 'blob:sample')
  URL.revokeObjectURL = vi.fn()
  class ResizeObserverMock {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', ResizeObserverMock)
  vi.mocked(getUserGroups).mockResolvedValue([
    { label: '语音-官方', value: '语音-官方', ratio: 1, desc: '' },
  ])
  vi.mocked(getUserModels).mockResolvedValue([
    { label: 'eleven-v4', value: 'eleven-v4' },
  ])
  vi.mocked(getOfficialCloneQuota).mockResolvedValue(quota)
  vi.mocked(cloneOfficialVoice).mockResolvedValue({ id: 'voice-123' })
  vi.mocked(synthesizeSpeech).mockResolvedValue(
    new Blob(['audio'], { type: 'audio/mpeg' })
  )
  vi.mocked(readAudioDuration).mockResolvedValue(30)
  vi.mocked(computePeaks).mockResolvedValue([0.4, 0.6, 0.5])
  vi.mocked(isolateAudio).mockClear()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function renderPage() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  render(
    <QueryClientProvider client={client}>
      <CloneVoicePage />
    </QueryClientProvider>
  )
  return client
}

function sampleFile(name = 'sample.mp3') {
  return new File([new Uint8Array(1024)], name, { type: 'audio/mpeg' })
}

describe('clone voice page', () => {
  test('submits the official clone form without audio purification', async () => {
    const user = userEvent.setup()
    const client = renderPage()

    await user.upload(screen.getByLabelText('Audio sample'), sampleFile())
    await screen.findByText('0:30')
    await user.type(screen.getByLabelText('Voice name'), 'My voice')
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Create the clone' })
      ).toBeEnabled()
    )
    await user.click(screen.getByRole('button', { name: 'Create the clone' }))

    await waitFor(() => expect(cloneOfficialVoice).toHaveBeenCalledTimes(1))
    const form = vi.mocked(cloneOfficialVoice).mock.calls[0][2] as FormData
    expect(form.get('file')).toBeInstanceOf(File)
    expect(form.get('name')).toBe('My voice')
    expect(form.get('language_tag')).toBe('Chinese')
    expect(form.get('gender')).toBe('Female')
    expect(form.get('consent')).toBeNull()
    expect(form.get('remove_background_noise')).toBeNull()
    expect(isolateAudio).not.toHaveBeenCalled()

    client.clear()
  })

  test('refuses a sample shorter than ten seconds', async () => {
    vi.mocked(readAudioDuration).mockResolvedValueOnce(3)
    const user = userEvent.setup()
    const client = renderPage()

    await user.upload(screen.getByLabelText('Audio sample'), sampleFile())
    await screen.findByText(/A clone needs at least 10 seconds/)

    await user.type(screen.getByLabelText('Voice name'), 'Too short')
    expect(
      screen.getByRole('button', { name: 'Create the clone' })
    ).toBeDisabled()

    client.clear()
  })

  test('shows the created voice and generates a preview', async () => {
    const user = userEvent.setup()
    const client = renderPage()

    await user.upload(screen.getByLabelText('Audio sample'), sampleFile())
    await screen.findByText('0:30')
    await user.type(screen.getByLabelText('Voice name'), 'Preview voice')
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Create the clone' })
      ).toBeEnabled()
    )
    await user.click(screen.getByRole('button', { name: 'Create the clone' }))

    await screen.findByText('Clone created')
    await screen.findByRole('button', { name: 'Use in the studio' })
    expect(synthesizeSpeech).toHaveBeenCalledTimes(1)
    expect(vi.mocked(synthesizeSpeech).mock.calls[0][2]).toBe('voice-123')

    client.clear()
  })

  test('requires consent before creating a public clone', async () => {
    const user = userEvent.setup()
    const client = renderPage()

    await user.upload(screen.getByLabelText('Audio sample'), sampleFile())
    await screen.findByText('0:30')
    await user.type(screen.getByLabelText('Voice name'), 'Public voice')

    await user.click(screen.getByRole('combobox', { name: 'Who can use it?' }))
    await user.click(
      await screen.findByRole('option', {
        name: 'Public — everyone on this site',
      })
    )
    await user.click(await screen.findByRole('button', { name: 'I confirm' }))

    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Create the clone' })
      ).toBeEnabled()
    )
    await user.click(screen.getByRole('button', { name: 'Create the clone' }))

    await waitFor(() => expect(cloneOfficialVoice).toHaveBeenCalledTimes(1))
    const form = vi.mocked(cloneOfficialVoice).mock.calls[0][2] as FormData
    expect(form.get('visibility')).toBe('public')
    expect(form.get('consent')).toBe('true')

    client.clear()
  })

  test('records a sample in the browser and uses it for the clone', async () => {
    const stopTrack = vi.fn()
    const getUserMedia = vi.fn().mockResolvedValue({
      getTracks: () => [{ stop: stopTrack }],
    })
    const originalMediaDevices = Object.getOwnPropertyDescriptor(
      navigator,
      'mediaDevices'
    )
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    })

    class FakeMediaRecorder {
      static isTypeSupported() {
        return true
      }
      state = 'inactive'
      mimeType = 'audio/webm'
      ondataavailable: ((event: { data: Blob }) => void) | null = null
      onstop: (() => void) | null = null
      addEventListener() {}
      start() {
        this.state = 'recording'
      }
      stop() {
        this.state = 'inactive'
        this.ondataavailable?.({
          data: new Blob(['mic'], { type: 'audio/webm' }),
        })
        this.onstop?.()
      }
    }
    vi.stubGlobal(
      'MediaRecorder',
      FakeMediaRecorder as unknown as typeof MediaRecorder
    )

    const user = userEvent.setup()
    const client = renderPage()

    await user.click(
      screen.getByRole('button', { name: 'Record in the browser' })
    )
    await user.click(
      await screen.findByRole('button', { name: 'Stop recording' })
    )

    await screen.findByText('0:30')
    expect(getUserMedia).toHaveBeenCalledTimes(1)
    expect(stopTrack).toHaveBeenCalledTimes(1)
    expect(readAudioDuration).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'audio/webm' })
    )

    if (originalMediaDevices) {
      Object.defineProperty(navigator, 'mediaDevices', originalMediaDevices)
    }
    client.clear()
  })
  test('lays the clone flow out as ordered steps with the per-user budget', async () => {
    const client = renderPage()

    const sample = await screen.findByText('1. Voice sample')
    const details = screen.getByText('2. Voice details')
    const submit = screen.getByText('3. Create the clone')

    expect(
      sample.compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    expect(
      details.compareDocumentPosition(submit) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
    expect(
      await screen.findByText(
        'This month’s official clone budget has 95 left; you can create 2 more official voices.'
      )
    ).toBeInTheDocument()

    client.clear()
  })

  test('blocks cloning when the shared official slots are exhausted', async () => {
    vi.mocked(getOfficialCloneQuota).mockResolvedValueOnce({
      ...quota,
      account: { ...quota.account, slots_used: 30 },
    })
    const client = renderPage()

    await screen.findByText(
      'The shared official voice slots are full. Put one away or delete a voice first.'
    )
    expect(
      screen.getByRole('button', { name: 'Create the clone' })
    ).toBeDisabled()

    client.clear()
  })
})
