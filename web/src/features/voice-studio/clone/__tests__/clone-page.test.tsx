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
import { ROLE } from '@/lib/roles'
import { useAuthStore } from '@/stores/auth-store'

import { CloneVoicePage } from '../index'
import { computePeaks, readAudioDuration } from '../lib/audio'

const creator = vi.hoisted(() => ({ enabled: false }))
const navigate = vi.hoisted(() => vi.fn())

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-router')>()
  return { ...actual, useNavigate: () => navigate }
})

vi.mock('@/lib/creator-studio', () => ({
  get isCreatorStudio() {
    return creator.enabled
  },
}))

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

const fishQuota = {
  provider: 'fish' as const,
  account: {
    slots_used: 121,
    slot_limit: -1,
    edits_used: 0,
    edit_limit: -1,
    reset_unix: 0,
  },
  user: { clones: 0, max_clones: 2, ops_30d: 0, max_ops: 5 },
}

beforeEach(() => {
  creator.enabled = false
  useAuthStore.getState().auth.reset()
  navigate.mockClear()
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
  useAuthStore.getState().auth.reset()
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
  test('keeps recording guidance beside the upload step in Anx Studio', () => {
    creator.enabled = true
    const client = renderPage()

    const upload = screen.getByRole('region', { name: 'Audio sample' })
    const guidance = screen.getByRole('complementary', {
      name: 'Clone a voice',
    })

    expect(guidance).toBeVisible()
    expect(guidance).toHaveTextContent(
      'One speaker, no background music, no reverb.'
    )
    expect(upload).toContainElement(
      screen.getByRole('button', { name: 'Next' })
    )
    expect(
      upload.compareDocumentPosition(guidance) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()

    client.clear()
  })

  test('shows the remaining official voices and links to noise removal in Anx Studio', async () => {
    creator.enabled = true
    const user = userEvent.setup()
    const client = renderPage()

    expect(await screen.findByText('Official voices left: 2')).toBeVisible()
    await user.click(
      screen.getByRole('button', { name: 'Remove background noise first' })
    )
    expect(navigate).toHaveBeenCalledWith({
      to: '/voice-studio',
      search: { tool: 'isolation' },
    })

    client.clear()
  })

  test('does not treat Fish account limits as an exhausted clone budget', async () => {
    vi.mocked(getOfficialCloneQuota).mockResolvedValue(fishQuota)
    const user = userEvent.setup()
    const client = renderPage()

    await user.upload(screen.getByLabelText('Audio sample'), sampleFile())
    await screen.findByText('0:30')
    await user.type(screen.getByLabelText('Voice name'), 'Fish voice')
    expect(await screen.findByText(/Fish does not publish/)).toBeVisible()
    expect(
      screen.queryByText(/This month’s official clone budget has 0 left/)
    ).toBeNull()
    expect(screen.queryByText(/official clone edits are used up/)).toBeNull()
    const create = screen.getByRole('button', { name: 'Create the clone' })
    await waitFor(() => expect(create).toBeEnabled())
    await user.click(create)
    await waitFor(() => expect(cloneOfficialVoice).toHaveBeenCalledTimes(1))

    client.clear()
  })

  test('does not show a zero clone budget for Fish admins in Anx Studio', async () => {
    creator.enabled = true
    useAuthStore.getState().auth.setUser({
      id: 1,
      username: 'admin',
      role: ROLE.ADMIN,
    })
    vi.mocked(getOfficialCloneQuota).mockResolvedValue(fishQuota)
    const client = renderPage()

    expect(await screen.findByText(/Fish does not publish/)).toBeVisible()
    expect(screen.queryByText('Clone budget left: 0')).toBeNull()

    client.clear()
  })

  test('requires permission confirmation before saving a private clone in Anx Studio', async () => {
    creator.enabled = true
    const user = userEvent.setup()
    const client = renderPage()

    const steps = screen.getByRole('list', { name: 'Clone a voice' })
    expect(steps.querySelector('[aria-current=step]')).toHaveTextContent(
      'Audio sample'
    )
    expect(screen.queryByLabelText('Voice name')).not.toBeInTheDocument()
    const next = screen.getByRole('button', { name: 'Next' })
    expect(
      screen.getByRole('region', { name: 'Audio sample' })
    ).toContainElement(next)
    expect(next).toBeDisabled()
    await user.upload(
      screen.getByLabelText('Audio sample', { selector: 'input' }),
      sampleFile()
    )
    await screen.findByText('0:30')
    await user.click(next)
    expect(
      screen.getByRole('heading', { name: 'Voice settings' })
    ).toHaveFocus()
    await user.type(screen.getByLabelText('Voice name'), 'Private voice')
    await screen.findByText(/This month’s official clone budget/)
    expect(steps.querySelector('[aria-current=step]')).toHaveTextContent(
      'Voice settings'
    )

    await user.click(
      screen.getByRole('checkbox', {
        name: 'I confirm that I have permission to clone this voice.',
      })
    )
    await user.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.getByText('sample.mp3 · 1 KB')).toBeVisible()
    await user.upload(
      screen.getByLabelText('Replace sample'),
      sampleFile('replacement.mp3')
    )
    await screen.findByText('replacement.mp3 · 1 KB')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    expect(screen.getByLabelText('Voice name')).toHaveValue('Private voice')

    const save = screen.getByRole('button', { name: 'Save this voice' })
    expect(
      screen.getByRole('region', { name: 'Voice settings' })
    ).toContainElement(save)
    expect(save).toBeDisabled()
    const consent = screen.getByRole('checkbox', {
      name: 'I confirm that I have permission to clone this voice.',
    })
    expect(consent).not.toBeChecked()
    screen.getByRole('combobox', { name: 'Who can use it?' }).focus()
    await user.tab()
    expect(consent).toHaveFocus()
    await user.keyboard(' ')
    expect(consent).toBeChecked()
    expect(save).toBeEnabled()
    await user.tab()
    expect(screen.getByRole('button', { name: 'Back' })).toHaveFocus()
    await user.tab()
    expect(save).toHaveFocus()
    await user.keyboard('{Enter}')
    await screen.findByText('Voice saved to the official account')
    expect(steps.querySelector('[aria-current=step]')).toHaveTextContent('Done')
    await user.click(screen.getByRole('button', { name: 'Create voice' }))
    expect(navigate).toHaveBeenCalledWith({ to: '/voice-studio/create' })

    const form = vi.mocked(cloneOfficialVoice).mock.calls[0][2]
    expect(form.get('file')).toMatchObject({ name: 'replacement.mp3' })
    expect(form.get('visibility')).toBe('private')
    expect(form.get('consent')).toBeNull()

    client.clear()
  })

  test('generates a clone preview only after the user requests one in Anx Studio', async () => {
    creator.enabled = true
    const user = userEvent.setup()
    const client = renderPage()

    await user.upload(
      screen.getByLabelText('Audio sample', { selector: 'input' }),
      sampleFile()
    )
    await screen.findByText('0:30')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await user.type(screen.getByLabelText('Voice name'), 'Preview when needed')
    await user.click(screen.getByRole('checkbox'))
    const save = screen.getByRole('button', { name: 'Save this voice' })
    await waitFor(() => expect(save).toBeEnabled())
    await user.click(save)

    expect(
      await screen.findByText('Voice saved to the official account')
    ).toBeVisible()
    const preview = screen.getByRole('button', {
      name: 'Generate preview',
    })
    expect(synthesizeSpeech).not.toHaveBeenCalled()
    await user.click(preview)
    await waitFor(() => expect(synthesizeSpeech).toHaveBeenCalledTimes(1))
    expect(vi.mocked(synthesizeSpeech).mock.calls[0][2]).toBe('voice-123')

    client.clear()
  })

  test('hands the new voice to the creator TTS editor without adding its ID to the URL', async () => {
    creator.enabled = true
    const user = userEvent.setup()
    const client = renderPage()

    await user.upload(
      screen.getByLabelText('Audio sample', { selector: 'input' }),
      sampleFile()
    )
    await screen.findByText('0:30')
    await user.click(screen.getByRole('button', { name: 'Next' }))
    await user.type(screen.getByLabelText('Voice name'), 'Studio voice')
    await user.click(screen.getByRole('checkbox'))
    const save = screen.getByRole('button', { name: 'Save this voice' })
    await waitFor(() => expect(save).toBeEnabled())
    await user.click(save)
    await user.click(
      await screen.findByRole('button', { name: 'Use in the studio' })
    )

    expect(navigate).toHaveBeenCalledWith({
      to: '/voice-studio',
      search: { tool: 'single' },
      state: { creatorVoiceId: 'voice-123' },
    })

    client.clear()
  })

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

    await screen.findByText('Voice saved to the official account')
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

  test('records a sample from the selected browser microphone only after the user starts it', async () => {
    creator.enabled = true
    const stopTrack = vi.fn()
    const getUserMedia = vi.fn().mockResolvedValue({
      getTracks: () => [{ stop: stopTrack }],
    })
    const defaultDevice = {
      kind: 'audioinput',
      deviceId: 'default',
      label: 'Built-in mic',
    }
    const enumerateDevices = vi
      .fn()
      .mockResolvedValue([
        defaultDevice,
        { kind: 'audioinput', deviceId: 'studio-usb', label: 'Studio USB' },
        { kind: 'videoinput', deviceId: 'camera', label: 'Camera' },
      ])
    const mediaDevices = Object.assign(new EventTarget(), {
      getUserMedia,
      enumerateDevices,
    })
    const originalMediaDevices = Object.getOwnPropertyDescriptor(
      navigator,
      'mediaDevices'
    )
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: mediaDevices,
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
      screen.getByRole('button', { name: 'Audio input · Default' })
    )
    const studioMic = await screen.findByRole('menuitemradio', {
      name: 'Studio USB',
    })
    expect(
      screen.queryByRole('menuitemradio', { name: 'Camera' })
    ).not.toBeInTheDocument()
    await user.click(studioMic)
    expect(
      screen.getByRole('button', { name: 'Audio input · Studio USB' })
    ).toBeVisible()
    expect(getUserMedia).not.toHaveBeenCalled()

    const record = screen.getByRole('button', { name: 'Record in the browser' })
    record.focus()
    await user.keyboard('{Enter}')
    const next = screen.getByRole('button', { name: 'Next' })
    expect(next).toBeDisabled()
    const stop = await screen.findByRole('button', { name: 'Stop recording' })
    expect(stop).toHaveFocus()
    await user.keyboard(' ')

    await screen.findByText('0:30')
    enumerateDevices.mockResolvedValue([defaultDevice])
    mediaDevices.dispatchEvent(new Event('devicechange'))
    await screen.findByRole('button', { name: 'Audio input · Default' })
    expect(next).toBeEnabled()
    await user.click(next)
    expect(screen.getByRole('group', { name: 'Audio sample' })).toBeVisible()
    expect(getUserMedia).toHaveBeenCalledTimes(1)
    expect(getUserMedia).toHaveBeenCalledWith({
      audio: {
        deviceId: { exact: 'studio-usb' },
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    })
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
