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
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { VoiceStudioGuide } from '@/features/voice-studio/guide'

import * as voiceApi from '../../../api'
import type { VoiceProvider } from '../../../lib/voice/voice-model-options'
import type { VoiceLibraryItem, VoiceOption } from '../../../types'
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

// The official tab requests the `default` catalog and keeps only the 21
// premade voices the official channel marks with `official: true`.
const officialVoice = (index: number): VoiceLibraryItem => ({
  voice_id: `official-${index}`,
  name: `Official ${index}`,
  preview_url: `https://audio.example.test/official-${index}.mp3`,
  official: true,
})
const officialVoices = Array.from({ length: 21 }, (_, index) =>
  officialVoice(index + 1)
)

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

function LibraryHarness({
  provider,
  officialProvider,
  onSelect,
  catalogVoices,
}: {
  provider?: VoiceProvider
  officialProvider?: 'fish' | string
  onSelect?: (voice: VoiceLibraryItem) => void
  catalogVoices?: VoiceOption[]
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
        officialProvider={officialProvider}
        catalogVoices={catalogVoices}
        onSelect={onSelect ?? vi.fn()}
      />
    </QueryClientProvider>
  )
}

beforeEach(() => {
  window.localStorage.removeItem('newapi:voice-guide:v1')
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  vi.stubGlobal('Audio', PreviewAudio)
  getLibrary = spyOnLibrary()
  getLibrary.mockImplementation(async (params) => {
    // `default` is the API source behind the official tab; only that catalog
    // carries `official: true`, the shared and native libraries do not.
    if (params.source !== 'default') {
      return {
        voices: [alpha, beta],
        page: params.page ?? 0,
        has_more: false,
        source: params.source,
      }
    }
    return {
      voices: officialVoices,
      page: params.page ?? 0,
      has_more: false,
      source: 'default',
    }
  })
})

afterEach(() => {
  window.localStorage.removeItem('newapi:voice-guide:v1')
  Reflect.deleteProperty(navigator, 'clipboard')
  client.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('voice library loading', () => {
  test('site voices can be used without routing synthesis to the official group', async () => {
    const onSelect = vi.fn()
    // The site voices tab reuses the catalog the studio already loaded, so the
    // harness hands it the same objects the studio would. Those always carry
    // the serving provider; without it a clone falls back to MiniMax and the
    // ElevenLabs tab filters it out.
    render(
      <LibraryHarness
        onSelect={onSelect}
        catalogVoices={[
          {
            voice_id: 'alpha',
            name: 'Alpha',
            labels: {},
            source: 'cloned',
            status: 'active',
            provider: 'elevenlabs',
          },
          {
            voice_id: 'beta',
            name: 'Beta',
            labels: {},
            source: 'cloned',
            status: 'active',
            provider: 'elevenlabs',
          },
        ]}
      />
    )
    await screen.findByText('Official 1')
    fireEvent.click(screen.getByRole('button', { name: 'Site voices' }))
    expect(await screen.findByText('Alpha')).toBeVisible()
    const use = (await screen.findAllByRole('button', { name: 'Use' }))[0]
    expect(use).toBeEnabled()
    fireEvent.click(use)
    // Site voices are not official, so selecting one must not route the
    // synthesis to the official group.
    expect(onSelect.mock.calls[0][0]).toMatchObject({
      voice_id: 'alpha',
      source: 'catalog',
      official: false,
    })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  test('a voice the upstream wants verified says so instead of looking usable', async () => {
    render(
      <LibraryHarness
        onSelect={vi.fn()}
        catalogVoices={[
          {
            voice_id: 'flagged',
            name: 'Flagged',
            labels: {},
            source: 'cloned',
            status: 'done',
            provider: 'elevenlabs',
            verification_required: true,
          },
        ]}
      />
    )
    await screen.findByText('Official 1')
    fireEvent.click(screen.getByRole('button', { name: 'Site voices' }))
    expect(await screen.findByText('Flagged')).toBeVisible()
    expect(screen.getByText('Needs verification')).toBeVisible()
  })

  test('first-visit guidance distinguishes selection, access and compatible models while preserving dismissal', async () => {
    render(<VoiceStudioGuide />)
    expect(
      await screen.findByRole('dialog', {
        name: 'Using voices? Start with these three tips',
      })
    ).toBeVisible()
    expect(screen.getByText('Choose an available voice first.')).toBeVisible()
    expect(
      screen.getByText('A preview is not synthesis authorization.')
    ).toBeVisible()
    expect(screen.getByText('Match the model to the voice.')).toBeVisible()
    expect(
      screen.getByText(
        'If synthesis reports voice not found, choose another available voice or contact support to check access.'
      )
    ).toBeVisible()
    expect(
      screen.queryByText(/eleven-v4 \/ eleven-v3 \/ eleven-flash/)
    ).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Got it' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(window.localStorage.getItem('newapi:voice-guide:v1')).toBe('1')
  })

  test('opens on Official voices and maps that tab to the default API source', async () => {
    render(<LibraryHarness />)

    await screen.findByText('Official 1')
    expect(
      screen.getByRole('button', { name: 'Official voices' })
    ).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Site voices' })).toHaveAttribute(
      'aria-pressed',
      'false'
    )
    // The whole 21-voice premade catalog is shown and each entry is badged.
    expect(screen.getAllByText('Official · emotion tags')).toHaveLength(21)
    expect(getLibrary.mock.calls[0][0]).toMatchObject({
      model: 'eleven-v4-turbo',
      group: 'default',
      // The official tab still requests the adapter's `default` catalog.
      source: 'default',
      page: 0,
    })
    // Premade voices do not take the shared-library filters.
    expect(getLibrary.mock.calls[0][0].gender).toBeUndefined()
    expect(getLibrary.mock.calls[0][0].language).toBeUndefined()
  })

  test('selecting an official voice returns official: true and closes the dialog', async () => {
    const onSelect = vi.fn()
    render(<LibraryHarness onSelect={onSelect} />)

    await screen.findByText('Official 1')
    fireEvent.click(screen.getAllByRole('button', { name: 'Use' })[0])

    expect(onSelect).toHaveBeenCalledWith(officialVoices[0])
    expect(onSelect.mock.calls[0][0].official).toBe(true)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  test('copies an official voice ID without using or closing the dialog', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })
    render(<LibraryHarness />)

    await screen.findByText('Official 1')
    fireEvent.click(screen.getAllByRole('button', { name: 'Copy voice ID' })[0])

    expect(writeText).toHaveBeenCalledWith('official-1')
    // Copying is a side action; the dialog stays open so people can keep
    // browsing or still hit Use.
    expect(screen.getByRole('dialog')).toBeVisible()
  })

  test('appends the next page when Load more is clicked', async () => {
    getLibrary
      .mockResolvedValueOnce({
        voices: [officialVoices[0]],
        page: 0,
        has_more: true,
        source: 'default',
      })
      .mockResolvedValueOnce({
        voices: [officialVoices[1]],
        page: 1,
        has_more: false,
        source: 'default',
      })

    render(<LibraryHarness />)
    await screen.findByText('Official 1')
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))

    await screen.findByText('Official 2')
    expect(screen.getByText('Official 1')).toBeInTheDocument()
    expect(getLibrary.mock.calls.at(-1)?.[0]).toMatchObject({ page: 1 })
  })

  test('retries the failed page and keeps the voices already loaded', async () => {
    getLibrary
      .mockResolvedValueOnce({
        voices: [officialVoices[0]],
        page: 0,
        has_more: true,
        source: 'default',
      })
      .mockRejectedValueOnce(new Error('Library unavailable'))
      .mockResolvedValueOnce({
        voices: [officialVoices[1]],
        page: 1,
        has_more: false,
        source: 'default',
      })

    render(<LibraryHarness />)
    await screen.findByText('Official 1')
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }))
    await screen.findByRole('button', { name: 'Retry' })
    expect(screen.getByText('Official 1')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await screen.findByText('Official 2')
    expect(screen.getByText('Official 1')).toBeInTheDocument()
    // The retry must ask for page 1 again, not restart from page 0.
    expect(getLibrary.mock.calls.at(-1)?.[0]).toMatchObject({ page: 1 })
  })

  test('reopening uses the cached page without fetching it again', async () => {
    render(<LibraryHarness />)
    await screen.findByText('Official 1')
    fireEvent.click(screen.getAllByRole('button', { name: 'Close' })[0])
    fireEvent.click(screen.getByRole('button', { name: 'Open library' }))

    await screen.findByText('Official 1')
    expect(getLibrary).toHaveBeenCalledTimes(1)
    expect(getLibrary.mock.calls.at(-1)?.[0]).toMatchObject({ page: 0 })
  })

  test('a MiniMax model exposes its voice source instead of ElevenLabs tabs', async () => {
    render(<LibraryHarness provider='minimax' />)

    expect(await screen.findByText('Alpha')).toBeInTheDocument()
    expect(screen.getByText('MiniMax system voices')).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Official voices' })
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'ElevenLabs premade' })
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Site voices' })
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

  test('Fish mode separates site presets from licensed public voices without ElevenLabs paste copy', async () => {
    const onSelect = vi.fn()
    const preset: VoiceLibraryItem = {
      voice_id: 'fish-site',
      name: 'Fish site voice',
      official: true,
      provider: 'fish',
      source: 'fish',
      licensed: true,
      preview_proxied: true,
    }
    const publicVoice: VoiceLibraryItem = {
      ...preset,
      voice_id: 'fish-public',
      name: 'Fish public voice',
      official: false,
    }
    getLibrary.mockImplementation(async (params) => ({
      voices:
        params.source === 'default'
          ? [preset]
          : [
              publicVoice,
              {
                ...publicVoice,
                voice_id: 'unlicensed',
                name: 'Unlicensed',
                licensed: false,
              },
            ],
      page: params.page ?? 0,
      has_more: false,
      source: params.source,
      provider: 'fish',
    }))
    render(<LibraryHarness onSelect={onSelect} />)

    expect(await screen.findByText('Fish site voice')).toBeVisible()
    expect(screen.queryByText('Fish public voice')).not.toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Fish Audio site voices' })
    ).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(
      screen.getByRole('button', { name: 'Fish Audio public voice library' })
    )
    expect(await screen.findByText('Fish public voice')).toBeVisible()
    expect(screen.queryByText('Unlicensed')).not.toBeInTheDocument()
    expect(
      screen.queryByRole('textbox', {
        name: 'Paste a voice ID from elevenlabs.io',
      })
    ).not.toBeInTheDocument()
    expect(
      screen.queryByText(/same price as other official voices/)
    ).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Use' }))
    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({
        voice_id: 'fish-public',
        provider: 'fish',
        official: true,
      })
    )
  })

  test('a commercial library voice shows its extra price and keeps its model on use', async () => {
    const onSelect = vi.fn()
    const commercial: VoiceLibraryItem = {
      voice_id: 'paid-voice',
      name: 'Paid',
      preview_url: 'https://audio.example.test/paid.mp3',
      source: 'library',
      provider: 'elevenlabs',
      official: true,
      commercial: true,
      commercial_rate: 3,
      commercial_model: 'eleven-v4-commercial',
    }
    getLibrary.mockImplementation(async (params) => {
      let voices: VoiceLibraryItem[] = [alpha, beta]
      if (params.source === 'shared') voices = [commercial]
      if (params.source === 'default') voices = officialVoices
      return {
        voices,
        page: params.page ?? 0,
        has_more: false,
        source: params.source,
      }
    })
    render(<LibraryHarness onSelect={onSelect} />)
    await screen.findByText('Official 1')
    fireEvent.click(
      screen.getByRole('button', { name: 'ElevenLabs community library' })
    )

    expect(await screen.findByText('Paid')).toBeVisible()
    // The price is visible before choosing, not only on the bill.
    expect(screen.getByText('3× price')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Use' }))

    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({
        voice_id: 'paid-voice',
        commercial: true,
        commercial_rate: 3,
        commercial_model: 'eleven-v4-commercial',
        official: true,
      })
    )
  })
})

function GalleryHarness() {
  return (
    <QueryClientProvider client={client}>
      <VoiceLibraryDialog
        presentation='workspace'
        model='eleven-v4-turbo'
        group='default'
        onSelect={vi.fn()}
      />
    </QueryClientProvider>
  )
}

async function openCommunityLibrary() {
  render(<GalleryHarness />)
  await screen.findByText('Official 1')
  fireEvent.click(
    screen.getByRole('button', { name: 'ElevenLabs community library' })
  )
  await screen.findByText('Alpha')
}

describe('voice gallery category chips', () => {
  test('the Female chip asks the community library for female voices and shows as pressed', async () => {
    await openCommunityLibrary()
    const genderChips = screen.getByRole('group', { name: 'Gender' })

    fireEvent.click(within(genderChips).getByRole('button', { name: 'Female' }))

    await waitFor(() =>
      expect(getLibrary.mock.calls.at(-1)?.[0]).toMatchObject({
        source: 'shared',
        gender: 'female',
      })
    )
    expect(
      within(genderChips).getByRole('button', { name: 'Female' })
    ).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'All' })).toHaveAttribute(
      'aria-pressed',
      'false'
    )
  })

  test('a style chip searches the community library by its keyword and toggles off on a second click', async () => {
    await openCommunityLibrary()
    const gentle = within(
      screen.getByRole('group', { name: 'Voice style' })
    ).getByRole('button', { name: 'Gentle' })

    fireEvent.click(gentle)
    await waitFor(() =>
      expect(getLibrary.mock.calls.at(-1)?.[0]).toMatchObject({
        source: 'shared',
        search: 'soft',
      })
    )

    fireEvent.click(gentle)
    expect(gentle).toHaveAttribute('aria-pressed', 'false')
    expect(await screen.findByText('Alpha')).toBeVisible()
  })

  test('a style chip narrows a browser-held tab by its curated Chinese names', async () => {
    getLibrary.mockImplementation(async (params) => ({
      voices: [
        { voice_id: 'tingting', name: '婷婷 · 温柔甜美', official: true },
        { voice_id: 'jason', name: 'Jason · 低沉磁性', official: true },
      ],
      page: params.page ?? 0,
      has_more: false,
      source: params.source,
    }))
    render(<GalleryHarness />)
    await screen.findByRole('group', { name: 'Jason · 低沉磁性' })

    fireEvent.click(screen.getByRole('button', { name: 'Gentle' }))

    expect(
      screen.getByRole('group', { name: '婷婷 · 温柔甜美' })
    ).toBeInTheDocument()
    expect(
      screen.queryByRole('group', { name: 'Jason · 低沉磁性' })
    ).not.toBeInTheDocument()
    // The official tab is filtered in the browser, never by a server search.
    expect(getLibrary.mock.calls.every((call) => !call[0].search)).toBe(true)
  })

  test('Clear all filters on an empty result releases every chip', async () => {
    getLibrary.mockImplementation(async (params) => {
      let voices: VoiceLibraryItem[] = [alpha, beta]
      if (params.source === 'default') voices = officialVoices
      if (params.search) voices = []
      return {
        voices,
        page: params.page ?? 0,
        has_more: false,
        source: params.source,
      }
    })
    await openCommunityLibrary()
    fireEvent.click(screen.getByRole('button', { name: 'Female' }))
    fireEvent.click(screen.getByRole('button', { name: 'Bedtime stories' }))

    fireEvent.click(
      await screen.findByRole('button', { name: 'Clear all filters' })
    )

    expect(screen.getByRole('button', { name: 'Female' })).toHaveAttribute(
      'aria-pressed',
      'false'
    )
    expect(
      screen.getByRole('button', { name: 'Bedtime stories' })
    ).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('button', { name: 'All' })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    expect(await screen.findByText('Alpha')).toBeVisible()
  })
})
