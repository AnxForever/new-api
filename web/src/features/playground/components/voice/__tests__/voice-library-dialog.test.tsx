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
import { fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import * as voiceApi from '../../../api'
import type { VoiceProvider } from '../../../lib/voice/voice-model-options'
import type { VoiceLibraryItem } from '../../../types'
import { VoiceLibraryDialog } from '../voice-library-dialog'

const alpha: VoiceLibraryItem = {
  voice_id: 'alpha',
  name: 'Alpha',
  preview_url: 'https://audio.example.test/alpha.mp3',
}
const beta: VoiceLibraryItem = {
  voice_id: 'beta',
  name: 'Beta',
  preview_url: 'https://audio.example.test/beta.mp3',
}

class PreviewAudio extends EventTarget {
  src = ''
  pause = vi.fn()
  play = vi.fn(() => Promise.resolve())

  constructor(src = '') {
    super()
    this.src = src
  }
}

let client: QueryClient
let getLibrary: ReturnType<typeof spyOnLibrary>

function spyOnLibrary() {
  return vi.spyOn(voiceApi, 'getUserVoiceLibrary')
}

function LibraryHarness({ provider }: { provider?: VoiceProvider }) {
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
        onSelect={vi.fn()}
      />
    </QueryClientProvider>
  )
}

beforeEach(() => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  vi.stubGlobal('Audio', PreviewAudio)
  getLibrary = spyOnLibrary()
  getLibrary.mockResolvedValue({
    voices: [alpha, beta],
    page: 0,
    has_more: false,
    source: 'default',
  })
})

afterEach(() => {
  client.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('voice library loading', () => {
  test('renders the voices returned for the default library', async () => {
    render(<LibraryHarness />)

    await screen.findByText('Alpha')
    expect(screen.getByText('Beta')).toBeInTheDocument()
    expect(getLibrary.mock.calls[0][0]).toMatchObject({
      model: 'eleven-v4-turbo',
      group: 'default',
      source: 'default',
      page: 0,
    })
    // Premade voices do not take the shared-library filters.
    expect(getLibrary.mock.calls[0][0].gender).toBeUndefined()
    expect(getLibrary.mock.calls[0][0].language).toBeUndefined()
  })

  test('appends the next page when Load more is clicked', async () => {
    getLibrary
      .mockResolvedValueOnce({
        voices: [alpha],
        page: 0,
        has_more: true,
        source: 'default',
      })
      .mockResolvedValueOnce({
        voices: [beta],
        page: 1,
        has_more: false,
        source: 'default',
      })

    render(<LibraryHarness />)
    await screen.findByText('Alpha')
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))

    await screen.findByText('Beta')
    expect(screen.getByText('Alpha')).toBeInTheDocument()
    expect(getLibrary.mock.calls.at(-1)?.[0]).toMatchObject({ page: 1 })
  })

  test('retries the failed page and keeps the voices already loaded', async () => {
    getLibrary
      .mockResolvedValueOnce({
        voices: [alpha],
        page: 0,
        has_more: true,
        source: 'default',
      })
      .mockRejectedValueOnce(new Error('Library unavailable'))
      .mockResolvedValueOnce({
        voices: [beta],
        page: 1,
        has_more: false,
        source: 'default',
      })

    render(<LibraryHarness />)
    await screen.findByText('Alpha')
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    await screen.findByRole('button', { name: 'Retry' })
    expect(screen.getByText('Alpha')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await screen.findByText('Beta')
    expect(screen.getByText('Alpha')).toBeInTheDocument()
    // The retry must ask for page 1 again, not restart from page 0.
    expect(getLibrary.mock.calls.at(-1)?.[0]).toMatchObject({ page: 1 })
  })

  test('reopening uses the cached page without fetching it again', async () => {
    render(<LibraryHarness />)
    await screen.findByText('Alpha')
    fireEvent.click(screen.getAllByRole('button', { name: 'Close' })[0])
    fireEvent.click(screen.getByRole('button', { name: 'Open library' }))

    await screen.findByText('Alpha')
    expect(getLibrary).toHaveBeenCalledTimes(1)
    expect(getLibrary.mock.calls.at(-1)?.[0]).toMatchObject({ page: 0 })
  })

  test('a MiniMax model exposes its voice source instead of ElevenLabs tabs', async () => {
    render(<LibraryHarness provider='minimax' />)

    expect(await screen.findByText('Alpha')).toBeInTheDocument()
    expect(screen.getByText('MiniMax system voices')).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'ElevenLabs premade' })
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Community library' })
    ).not.toBeInTheDocument()
    expect(getLibrary.mock.calls[0][0].source).toBe('minimax')
  })

  test('a CapCut model exposes CapCut voices without MiniMax or ElevenLabs tabs', async () => {
    render(<LibraryHarness provider='capcut' />)

    expect(await screen.findByText('Alpha')).toBeInTheDocument()
    expect(screen.getByText('CapCut voices')).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'MiniMax system voices' })
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'ElevenLabs premade' })
    ).not.toBeInTheDocument()
    expect(getLibrary.mock.calls[0][0].source).toBe('capcut')
  })

  test('switching the model provider refetches its own voice source', async () => {
    const view = render(<LibraryHarness provider='minimax' />)
    await screen.findByText('Alpha')
    expect(getLibrary.mock.calls[0][0].source).toBe('minimax')

    view.rerender(<LibraryHarness provider='capcut' />)

    expect(await screen.findByText('CapCut voices')).toBeInTheDocument()
    await screen.findByText('Alpha')
    expect(
      getLibrary.mock.calls.some((call) => call[0].source === 'capcut')
    ).toBe(true)
    expect(
      getLibrary.mock.calls.some((call) => call[0].source === 'minimax')
    ).toBe(true)
  })
})
