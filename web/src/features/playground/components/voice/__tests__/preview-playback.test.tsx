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
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react'
import { useState } from 'react'
import { toast } from 'sonner'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { useAudioPlayback } from '@/hooks/use-audio-playback'

import * as voiceApi from '../../../api'
import type { VoiceProvider } from '../../../lib/voice/voice-model-options'
import type { VoiceOption } from '../../../types'
import { VoiceLibraryDialog } from '../voice-library-dialog'

class PreviewAudio extends EventTarget {
  static instances: PreviewAudio[] = []
  src = ''
  preload = ''
  error: { code: number } | null = null
  resolvePlay!: () => void
  rejectPlay!: (error: Error) => void
  play = vi.fn(
    () =>
      new Promise<void>((resolve, reject) => {
        this.resolvePlay = resolve
        this.rejectPlay = reject
      })
  )
  pause = vi.fn()
  load = vi.fn()
  removeAttribute = vi.fn((name: string) => {
    if (name === 'src') this.src = ''
  })
  constructor(src = '') {
    super()
    this.src = src
    PreviewAudio.instances.push(this)
  }
}

let client: QueryClient

function LibraryHarness({
  catalogVoices,
  provider,
}: {
  catalogVoices?: VoiceOption[]
  provider?: VoiceProvider
}) {
  const [open, setOpen] = useState(true)
  return (
    <QueryClientProvider client={client}>
      <button type='button' onClick={() => setOpen(true)}>
        Open library
      </button>
      <VoiceLibraryDialog
        open={open}
        onOpenChange={setOpen}
        model='eleven-v4-turbo'
        group='default'
        provider={provider}
        catalogVoices={catalogVoices}
        onSelect={vi.fn()}
      />
    </QueryClientProvider>
  )
}

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  PreviewAudio.instances = []
  vi.stubGlobal('Audio', PreviewAudio)
  vi.spyOn(voiceApi, 'getUserVoiceLibrary').mockResolvedValue({
    voices: [
      {
        voice_id: 'alpha',
        name: 'Alpha',
        preview_url: 'https://audio.example.test/alpha.mp3',
        // The dialog opens on the official tab, which keeps only the
        // `official: true` voices of the default catalog.
        official: true,
      },
      {
        voice_id: 'beta',
        name: 'Beta',
        preview_url: 'https://audio.example.test/beta.mp3',
        official: true,
      },
    ],
    page: 0,
    has_more: false,
    source: 'default',
  })
  vi.spyOn(toast, 'error').mockReturnValue('audio-error')
})

afterEach(() => {
  client.clear()
  vi.unstubAllGlobals()
})

describe('preview playback lifecycle', () => {
  test('a Fish preview uses the authenticated synthesis proxy with its language', async () => {
    vi.spyOn(voiceApi, 'getUserVoiceLibrary').mockResolvedValue({
      voices: [
        {
          voice_id: 'a'.repeat(32),
          name: 'Fish voice',
          provider: 'fish',
          source: 'fish',
          official: true,
          licensed: true,
          preview_proxied: true,
          labels: { language: 'zh' },
        },
      ],
      page: 0,
      has_more: false,
      source: 'fish',
      provider: 'fish',
    })
    render(<LibraryHarness />)
    fireEvent.click(
      await screen.findByRole('button', { name: 'Preview voice: Fish voice' })
    )

    const params = new URLSearchParams(
      PreviewAudio.instances[0].src.split('?')[1] ?? ''
    )
    expect(PreviewAudio.instances[0].src).toContain('/api/user/voices/preview?')
    expect(params.get('source')).toBe('fish')
    expect(params.get('voice_id')).toBe('a'.repeat(32))
    expect(params.get('language')).toBe('zh')
  })

  test('switching during loading ignores the interrupted old play promise', async () => {
    render(<LibraryHarness />)
    fireEvent.click(
      await screen.findByRole('button', { name: 'Preview voice: Alpha' })
    )
    const old = PreviewAudio.instances[0]
    fireEvent.click(screen.getByRole('button', { name: 'Preview voice: Beta' }))
    await act(async () =>
      old.rejectPlay(new DOMException('Interrupted by pause', 'AbortError'))
    )
    expect(toast.error).not.toHaveBeenCalled()
    expect(
      screen.getByRole('button', { name: 'Stop preview: Beta' })
    ).toHaveAttribute('aria-pressed', 'true')
  })

  test('late error and ended events cannot clear the newer preview', async () => {
    render(<LibraryHarness />)
    fireEvent.click(
      await screen.findByRole('button', { name: 'Preview voice: Alpha' })
    )
    const old = PreviewAudio.instances[0]
    fireEvent.click(screen.getByRole('button', { name: 'Preview voice: Beta' }))
    act(() => {
      old.dispatchEvent(new Event('error'))
      old.dispatchEvent(new Event('ended'))
    })
    expect(toast.error).not.toHaveBeenCalled()
    expect(
      screen.getByRole('button', { name: 'Stop preview: Beta' })
    ).toHaveAttribute('aria-pressed', 'true')
  })

  test('loading can be stopped without waiting for the sample to finish', async () => {
    render(<LibraryHarness />)
    fireEvent.click(
      await screen.findByRole('button', { name: 'Preview voice: Alpha' })
    )
    expect(screen.getByText('Loading preview...')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Stop preview: Alpha' }))
    expect(PreviewAudio.instances[0].pause).toHaveBeenCalled()
    expect(
      screen.getByRole('button', { name: 'Preview voice: Alpha' })
    ).toHaveAttribute('aria-pressed', 'false')
  })

  test('closing through the footer stops playback and releases its source', async () => {
    render(<LibraryHarness />)
    fireEvent.click(
      await screen.findByRole('button', { name: 'Preview voice: Alpha' })
    )
    const audio = PreviewAudio.instances[0]
    fireEvent.click(screen.getAllByRole('button', { name: 'Close' })[0])
    expect(audio.pause).toHaveBeenCalled()
    expect(audio.src).toBe('')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  test('a real media error offers one inline retry even if play also rejects', async () => {
    render(<LibraryHarness />)
    fireEvent.click(
      await screen.findByRole('button', { name: 'Preview voice: Alpha' })
    )
    const audio = PreviewAudio.instances[0]
    await act(async () => {
      audio.error = { code: 2 }
      audio.dispatchEvent(new Event('error'))
      audio.rejectPlay(new Error('Network failed'))
    })
    expect(
      screen.getByText(
        'Preview unavailable. Try again or choose another voice.'
      )
    ).toBeInTheDocument()
    expect(toast.error).not.toHaveBeenCalled()
    fireEvent.click(
      screen.getByRole('button', { name: 'Retry preview: Alpha' })
    )
    expect(PreviewAudio.instances[1].play).toHaveBeenCalled()
  })

  test('playing and ended events update the visible playback status', async () => {
    render(<LibraryHarness />)
    fireEvent.click(
      await screen.findByRole('button', { name: 'Preview voice: Alpha' })
    )
    const audio = PreviewAudio.instances[0]
    await act(async () => {
      audio.dispatchEvent(new Event('playing'))
      audio.resolvePlay()
    })
    expect(screen.getByText('Playing preview')).toBeInTheDocument()
    act(() => audio.dispatchEvent(new Event('ended')))
    expect(
      screen.getByRole('button', { name: 'Preview voice: Alpha' })
    ).toHaveAttribute('aria-pressed', 'false')
  })

  test('a preview stops generated speech and generated speech stops the preview', () => {
    const speechPlayer = renderHook(() => useAudioPlayback())
    const previewPlayer = renderHook(() => useAudioPlayback())
    act(() =>
      speechPlayer.result.current.play(
        'https://audio.example.test/speech.mp3',
        'speech'
      )
    )
    const speech = PreviewAudio.instances[0]
    act(() =>
      previewPlayer.result.current.play(
        'https://audio.example.test/alpha.mp3',
        'alpha'
      )
    )
    expect(speech.pause).toHaveBeenCalled()
    expect(speechPlayer.result.current.playback.status).toBe('idle')
    act(() =>
      speechPlayer.result.current.play(
        'https://audio.example.test/speech.mp3',
        'speech'
      )
    )
    expect(PreviewAudio.instances[1].pause).toHaveBeenCalled()
    expect(previewPlayer.result.current.playback.status).toBe('idle')
  })

  test('unmounting releases the audio and ignores its later play failure', async () => {
    const view = render(<LibraryHarness />)
    fireEvent.click(
      await screen.findByRole('button', { name: 'Preview voice: Alpha' })
    )
    const audio = PreviewAudio.instances[0]
    view.unmount()
    await act(async () =>
      audio.rejectPlay(new DOMException('Interrupted', 'AbortError'))
    )
    expect(audio.pause).toHaveBeenCalled()
    expect(audio.src).toBe('')
    expect(toast.error).not.toHaveBeenCalled()
  })

  test('changing source stops the preview and reuses the official page on return', async () => {
    const getLibrary = vi.spyOn(voiceApi, 'getUserVoiceLibrary')
    render(
      <LibraryHarness
        catalogVoices={[
          { voice_id: 'site', name: 'Site voice', labels: {}, source: 'cloned', status: 'active', provider: 'elevenlabs' },
        ]}
      />
    )
    fireEvent.click(
      await screen.findByRole('button', { name: 'Preview voice: Alpha' })
    )
    const audio = PreviewAudio.instances[0]
    fireEvent.click(screen.getByRole('button', { name: 'Site voices' }))
    await screen.findByText('Site voice')
    expect(audio.pause).toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Official voices' }))
    await screen.findByText('Alpha')
    // The site tab reads the catalog the studio already holds, so returning to
    // the official tab is served from the cache instead of a second request.
    expect(getLibrary).toHaveBeenCalledTimes(1)
    expect(
      screen.getByRole('button', { name: 'Official voices' })
    ).toHaveAttribute('aria-pressed', 'true')
  })

  test('searching premade voices filters the cached catalog without another request', async () => {
    const getLibrary = vi.spyOn(voiceApi, 'getUserVoiceLibrary')
    render(<LibraryHarness />)
    await screen.findByText('Alpha')
    fireEvent.change(
      screen.getByRole('textbox', { name: 'Search voices...' }),
      { target: { value: 'Beta' } }
    )
    expect(screen.queryByText('Alpha')).not.toBeInTheDocument()
    expect(screen.getByText('Beta')).toBeInTheDocument()
    expect(getLibrary).toHaveBeenCalledTimes(1)
  })

  test('a new search cancels the old request and a late response cannot replace results', async () => {
    let resolveOld!: (
      page: Awaited<ReturnType<typeof voiceApi.getUserVoiceLibrary>>
    ) => void
    // MiniMax is the remaining server-side search: the ElevenLabs tabs search
    // their cached catalog locally, so only this source can cancel a request.
    const getLibrary = vi
      .spyOn(voiceApi, 'getUserVoiceLibrary')
      .mockResolvedValueOnce({
        voices: [
          {
            voice_id: 'initial',
            name: 'Initial',
            preview_url: '',
          },
        ],
        page: 0,
        has_more: false,
        source: 'minimax',
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveOld = resolve
          })
      )
      .mockResolvedValue({
        voices: [{ voice_id: 'beta', name: 'Beta', preview_url: '' }],
        page: 0,
        has_more: false,
        source: 'minimax',
      })
    render(<LibraryHarness provider='minimax' />)
    await screen.findByText('Initial')
    const search = screen.getByRole('textbox', { name: 'Search voices...' })
    fireEvent.change(search, { target: { value: 'Al' } })
    await waitFor(() => expect(getLibrary).toHaveBeenCalledTimes(2))
    const signal = getLibrary.mock.calls[1][1]
    fireEvent.change(search, { target: { value: 'Beta' } })
    await screen.findByText('Beta')
    expect(signal?.aborted).toBe(true)
    await act(async () =>
      resolveOld({
        voices: [{ voice_id: 'alpha', name: 'Alpha', preview_url: '' }],
        page: 0,
        has_more: false,
        source: 'minimax',
      })
    )
    expect(screen.queryByText('Alpha')).not.toBeInTheDocument()
    expect(screen.getByText('Beta')).toBeInTheDocument()
  })

  test('closing aborts an outstanding library request', async () => {
    const getLibrary = vi
      .spyOn(voiceApi, 'getUserVoiceLibrary')
      .mockImplementation(() => new Promise(() => {}))
    render(<LibraryHarness />)
    await waitFor(() => expect(getLibrary).toHaveBeenCalledTimes(1))
    const signal = getLibrary.mock.calls[0][1]
    fireEvent.click(screen.getAllByRole('button', { name: 'Close' })[0])
    expect(signal?.aborted).toBe(true)
  })
})
