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
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { BillingUsageSchema, PricingModel } from '@/features/pricing/types'
import { api } from '@/lib/api'

import { MusicStudio } from '..'
import { musicPricePerSecond } from '../hooks/use-music-price-per-second'

vi.mock('@/lib/api', () => ({ api: { post: vi.fn(), get: vi.fn() } }))
const studioBuild = vi.hoisted(() => ({ enabled: false }))
vi.mock('@/lib/creator-studio', () => ({
  get isCreatorStudio() {
    return studioBuild.enabled
  },
}))

const MUSIC_PRICING_MODEL: PricingModel = {
  id: 1,
  model_name: 'eleven-music',
  quota_type: 0,
  model_ratio: 0,
  completion_ratio: 0,
  billing_mode: 'tiered_expr',
  billing_expr: 'tier("standard", u("seconds") * 0.022)',
  billing_usage_schema: {
    seconds: { type: 'number', unit: 'second' },
  } as BillingUsageSchema,
  enable_groups: ['voice'],
}

beforeAll(() => {
  URL.createObjectURL = vi.fn(() => 'blob:mock-url')
  URL.revokeObjectURL = vi.fn()
  // jsdom does not implement media playback; the shared player only needs
  // the calls to succeed so the autoplay flow can run in tests.
  window.HTMLMediaElement.prototype.play = vi.fn(() => Promise.resolve())
  window.HTMLMediaElement.prototype.pause = vi.fn()
  window.HTMLMediaElement.prototype.load = vi.fn()
  // Base UI's scroll area viewport reads Web Animations on a timer; jsdom
  // has no Element.getAnimations and the callback would escape the test.
  if (!Element.prototype.getAnimations) {
    Element.prototype.getAnimations = () => []
  }
})

beforeEach(() => {
  studioBuild.enabled = false
  vi.mocked(api.post).mockReset()
  vi.mocked(api.get).mockReset()
})

function renderStudio() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return render(
    <QueryClientProvider client={client}>
      <MusicStudio />
    </QueryClientProvider>
  )
}

describe('musicPricePerSecond', () => {
  it('reads the per-second unit price from the tiered billing expression', () => {
    expect(musicPricePerSecond([MUSIC_PRICING_MODEL])).toBe(0.022)
  })

  it('returns null when the pricing table has no usable seconds price', () => {
    expect(musicPricePerSecond([])).toBeNull()
    expect(
      musicPricePerSecond([{ ...MUSIC_PRICING_MODEL, billing_expr: undefined }])
    ).toBeNull()
    expect(
      musicPricePerSecond([
        { ...MUSIC_PRICING_MODEL, billing_expr: 'garbage ((' },
      ])
    ).toBeNull()
  })
})

describe('MusicStudio generation flow', () => {
  it('submits the user-scope billed request and lists the finished take', async () => {
    const user = userEvent.setup()
    let resolveMusic: ((response: { data: Blob }) => void) | undefined
    vi.mocked(api.post).mockImplementation(
      () =>
        new Promise<{ data: Blob }>((resolve) => {
          resolveMusic = resolve
        })
    )
    vi.mocked(api.get).mockResolvedValue({
      data: { success: true, data: [MUSIC_PRICING_MODEL] },
    })

    renderStudio()

    // The published per-second price feeds the estimate on a 30 s take.
    const estimate = await screen.findByText(/Estimate/)
    expect(estimate).toHaveTextContent('$0.66')

    await user.type(
      screen.getByPlaceholderText('Describe the music you want to create...'),
      'warm lo-fi piano'
    )
    await user.keyboard('{Enter}')

    expect(api.post).toHaveBeenCalledWith(
      '/api/user/voices/music',
      {
        prompt: 'warm lo-fi piano',
        music_length_ms: 30000,
        force_instrumental: false,
        model_id: 'music_v2_5',
        seed: undefined,
        store_for_inpainting: undefined,
        sign_with_c2pa: undefined,
      },
      expect.objectContaining({ responseType: 'blob' })
    )

    const library = screen.getByRole('complementary')
    expect(within(library).getByText('Generating...')).toBeVisible()

    await waitFor(() => expect(resolveMusic).toBeDefined())
    resolveMusic?.({ data: new Blob(['audio'], { type: 'audio/mpeg' }) })

    // The finished take shows its committed length and becomes playable.
    expect(await within(library).findByText('30s')).toBeVisible()
    expect(within(library).getByText('warm lo-fi piano')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled()
  })

  it('keeps the failed take visible and shows the server reason', async () => {
    const user = userEvent.setup()
    // The interceptor rewrites blob-request failures to the server's own
    // reason, so the take card shows why the gateway refused the track.
    vi.mocked(api.post).mockRejectedValueOnce(
      Object.assign(new Error('音乐时长必须在 3 秒到 10 分钟之间'), {
        isAxiosError: true,
      })
    )
    vi.mocked(api.get).mockResolvedValue({
      data: { success: true, data: [] },
    })

    renderStudio()

    await user.type(
      screen.getByPlaceholderText('Describe the music you want to create...'),
      'broken take'
    )
    await user.keyboard('{Enter}')

    const library = screen.getByRole('complementary')
    expect(
      await within(library).findByText('音乐时长必须在 3 秒到 10 分钟之间')
    ).toBeVisible()
    expect(
      await screen.findByText(
        'No quota was spent. Try again from the prompt bar below.'
      )
    ).toBeVisible()
  })

  it('forwards the selected model_id and supports retrying or editing a failed take', async () => {
    const user = userEvent.setup()
    vi.mocked(api.post)
      .mockRejectedValueOnce(new Error('upstream unavailable'))
      .mockResolvedValueOnce({
        data: new Blob(['audio'], { type: 'audio/mpeg' }),
      })
    vi.mocked(api.get).mockResolvedValue({
      data: { success: true, data: [] },
    })

    renderStudio()

    await user.click(screen.getByRole('button', { name: 'Music v2.5' }))
    await user.click(screen.getByRole('menuitemradio', { name: 'Music v2' }))

    await user.type(
      screen.getByPlaceholderText('Describe the music you want to create...'),
      'ambient synth pad'
    )
    await user.keyboard('{Enter}')

    expect(api.post).toHaveBeenLastCalledWith(
      '/api/user/voices/music',
      {
        prompt: 'ambient synth pad',
        music_length_ms: 30000,
        force_instrumental: false,
        model_id: 'music_v2',
        seed: undefined,
        store_for_inpainting: undefined,
        sign_with_c2pa: undefined,
      },
      expect.objectContaining({ responseType: 'blob' })
    )

    // Edit restores the failed take's prompt into the input bar.
    await user.click(await screen.findByRole('button', { name: 'Edit' }))
    expect(
      screen.getByPlaceholderText('Describe the music you want to create...')
    ).toHaveValue('ambient synth pad')

    // Retry submits immediately with the same model and settings.
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() =>
      expect(api.post).toHaveBeenLastCalledWith(
        '/api/user/voices/music',
        {
          prompt: 'ambient synth pad',
          music_length_ms: 30000,
          force_instrumental: false,
          model_id: 'music_v2',
          seed: undefined,
          store_for_inpainting: undefined,
          sign_with_c2pa: undefined,
        },
        expect.objectContaining({ responseType: 'blob' })
      )
    )
  })

  it('generates a composition plan, updates estimate from section durations, and submits the plan', async () => {
    const user = userEvent.setup()
    vi.mocked(api.get).mockResolvedValue({
      data: { success: true, data: [MUSIC_PRICING_MODEL] },
    })
    vi.mocked(api.post)
      .mockResolvedValueOnce({
        data: {
          success: true,
          data: {
            positive_global_styles: ['warm lo-fi', 'soft piano'],
            negative_global_styles: [],
            sections: [
              {
                section_name: 'Intro',
                duration_ms: 15000,
                lines: [],
              },
              {
                section_name: 'Chorus',
                duration_ms: 30000,
                lines: ['Midnight rain on window glass'],
              },
            ],
          },
        },
      })
      .mockResolvedValueOnce({
        data: new Blob(['audio'], { type: 'audio/mpeg' }),
      })

    renderStudio()

    await user.type(
      screen.getByPlaceholderText('Describe the music you want to create...'),
      'rainy night lo-fi'
    )
    await user.click(screen.getByRole('button', { name: 'Plan' }))

    expect(api.post).toHaveBeenCalledWith(
      '/api/user/voices/music/plan',
      expect.objectContaining({
        prompt: 'rainy night lo-fi',
        music_length_ms: 30000,
        model_id: 'music_v2_5',
      }),
      expect.objectContaining({ timeout: 120_000 })
    )

    // Total plan length is 15s + 30s = 45s -> 45 * 0.022 = $0.99.
    expect(await screen.findByText(/\$0\.99/)).toBeVisible()

    // Open advanced options, choose Opus and seed 42, then generate.
    await user.click(screen.getByRole('button', { name: 'Advanced options' }))
    const opusOption = screen.getByRole('button', { name: 'Opus 128 kbps' })
    await user.click(opusOption)
    expect(opusOption).toHaveAttribute('aria-pressed', 'true')
    await user.type(screen.getByPlaceholderText('Optional integer'), '42')

    await user.click(screen.getByRole('button', { name: 'Generate music' }))

    await waitFor(() =>
      expect(api.post).toHaveBeenLastCalledWith(
        '/api/user/voices/music',
        expect.objectContaining({
          model_id: 'music_v2_5',
          seed: 42,
          respect_sections_durations: true,
          composition_plan: expect.objectContaining({
            positive_global_styles: ['warm lo-fi', 'soft piano'],
          }),
        }),
        expect.objectContaining({
          params: { output_format: 'opus_48000_128' },
          responseType: 'blob',
        })
      )
    )
  })

  it('edits a plan in the creator workspace and keeps generation available', async () => {
    studioBuild.enabled = true
    const user = userEvent.setup()
    vi.mocked(api.get).mockResolvedValue({
      data: { success: true, data: [] },
    })
    vi.mocked(api.post)
      .mockResolvedValueOnce({
        data: {
          success: true,
          data: { sections: [{ section_name: 'Intro', duration_ms: 15000 }] },
        },
      })
      .mockResolvedValueOnce({
        data: new Blob(['audio'], { type: 'audio/mpeg' }),
      })

    renderStudio()

    const prompt = screen.getByRole('textbox', { name: 'Prompt' })
    expect(screen.getByRole('button', { name: 'Length 30s' })).toBeEnabled()
    await user.type(prompt, 'short cinematic intro')
    await user.click(screen.getByRole('button', { name: 'Plan' }))

    const editor = await screen.findByRole('region', {
      name: 'Composition plan',
    })
    expect(prompt).toHaveAttribute(
      'placeholder',
      'Describe how to refine the plan, or generate from the plan above...'
    )
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('button', { name: 'Generate music' })).toBeEnabled()

    await user.click(
      within(editor).getByRole('button', { name: 'Add section' })
    )
    await user.click(
      within(editor).getByRole('switch', { name: 'Strict section timing' })
    )

    await user.click(screen.getByRole('button', { name: 'Generate music' }))
    expect(api.post).toHaveBeenLastCalledWith(
      '/api/user/voices/music',
      expect.objectContaining({
        respect_sections_durations: false,
        composition_plan: expect.objectContaining({
          sections: [
            { section_name: 'Intro', duration_ms: 15000 },
            expect.objectContaining({
              section_name: 'Section 2',
              duration_ms: 15000,
            }),
          ],
        }),
      }),
      expect.objectContaining({ responseType: 'blob' })
    )

    await screen.findByRole('button', { name: 'Download' })
    await user.click(screen.getByRole('button', { name: 'Clear plan' }))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Plan' })).toHaveFocus()
    )
  })

  it('opens creator history and exports stems for the selected take', async () => {
    studioBuild.enabled = true
    const user = userEvent.setup()
    const audio = new Blob(['audio'], { type: 'audio/mpeg' })
    vi.mocked(api.get).mockResolvedValue({ data: { success: true, data: [] } })
    vi.mocked(api.post)
      .mockResolvedValueOnce({ data: audio })
      .mockResolvedValueOnce({
        data: new Blob(['PK'], { type: 'application/zip' }),
      })
    const response = new Response()
    vi.spyOn(response, 'blob').mockResolvedValue(audio)
    const fetchAudio = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response)
    const downloaded = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {})

    renderStudio()

    await user.type(
      screen.getByPlaceholderText('Describe the music you want to create...'),
      'short cinematic intro'
    )
    await user.click(screen.getByRole('button', { name: 'Generate music' }))
    await screen.findByRole('button', { name: 'Download' })

    await user.click(screen.getByRole('tab', { name: 'History' }))
    const history = screen.getByRole('tabpanel', { name: 'History' })
    await user.click(
      within(history).getByRole('button', { name: /short cinematic intro/ })
    )
    expect(screen.getByRole('tab', { name: 'Generate' })).toHaveAttribute(
      'aria-selected',
      'true'
    )

    await user.click(screen.getByRole('button', { name: 'Download' }))
    await user.click(
      screen.getByRole('menuitem', { name: '2 stems (Vocals + Instrumental)' })
    )
    await waitFor(() => expect(downloaded).toHaveBeenCalledOnce())
    expect(fetchAudio).toHaveBeenCalledWith('blob:mock-url')
    expect(api.post).toHaveBeenLastCalledWith(
      '/api/user/voices/music/stem-separation',
      expect.any(FormData),
      expect.objectContaining({ responseType: 'blob' })
    )
    const request = vi.mocked(api.post).mock.lastCall?.[1] as FormData
    expect(request.get('stem_variation_id')).toBe('two_stems_v1')
  })

  it('keeps the playing take in the creator transport while browsing with autoplay off', async () => {
    studioBuild.enabled = true
    const user = userEvent.setup()
    vi.spyOn(
      window.HTMLMediaElement.prototype,
      'paused',
      'get'
    ).mockReturnValue(false)
    vi.mocked(api.get).mockResolvedValue({ data: { success: true, data: [] } })
    vi.mocked(api.post).mockResolvedValue({
      data: new Blob(['audio'], { type: 'audio/mpeg' }),
    })

    renderStudio()
    const transport = within(screen.getByRole('contentinfo'))
    for (const prompt of ['first take', 'second take']) {
      await user.type(
        screen.getByPlaceholderText('Describe the music you want to create...'),
        prompt
      )
      await user.click(screen.getByRole('button', { name: 'Generate music' }))
      expect(await transport.findByText(prompt)).toBeVisible()
    }

    await user.click(screen.getByRole('tab', { name: 'History' }))
    const history = within(screen.getByRole('tabpanel', { name: 'History' }))
    await user.click(history.getByRole('switch', { name: 'Autoplay' }))
    await user.click(
      history.getByRole('button', { name: 'Play', description: 'first take' })
    )
    expect(await transport.findByText('first take')).toBeVisible()
    expect(screen.getByRole('tab', { name: 'History' })).toHaveAttribute(
      'aria-selected',
      'true'
    )
    await user.click(
      history.getByRole('button', { name: 'Play', description: 'second take' })
    )
    expect(await transport.findByText('second take')).toBeVisible()
    await user.click(history.getByRole('button', { name: /first take/ }))

    expect(transport.getByText('second take')).toBeVisible()
    expect(transport.getByRole('button', { name: 'Pause' })).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Play' }))
    expect(await transport.findByText('first take')).toBeVisible()
  })

  it('stops playback and revokes the blob URL when removing the active take', async () => {
    const user = userEvent.setup()
    vi.mocked(api.post).mockResolvedValueOnce({
      data: new Blob(['audio'], { type: 'audio/mpeg' }),
    })
    vi.mocked(api.get).mockResolvedValue({
      data: { success: true, data: [] },
    })

    renderStudio()

    await user.type(
      screen.getByPlaceholderText('Describe the music you want to create...'),
      'piano solo'
    )
    await user.keyboard('{Enter}')

    const library = screen.getByRole('complementary')
    expect(await within(library).findByText('30s')).toBeVisible()

    const pauseMock = vi.mocked(window.HTMLMediaElement.prototype.pause)
    const revokeMock = vi.mocked(URL.revokeObjectURL)
    pauseMock.mockClear()
    revokeMock.mockClear()

    await user.click(
      within(library).getByRole('button', { name: 'Remove from list' })
    )

    expect(pauseMock).toHaveBeenCalled()
    expect(revokeMock).toHaveBeenCalledWith('blob:mock-url')
  })

  it('uploads a local audio file for stem separation from the studio header dialog', async () => {
    const user = userEvent.setup()
    vi.mocked(api.get).mockResolvedValue({
      data: { success: true, data: [] },
    })
    vi.mocked(api.post).mockResolvedValueOnce({
      data: new Blob(['PK'], { type: 'application/zip' }),
    })

    renderStudio()

    await user.click(screen.getByRole('button', { name: 'Separate stems' }))

    const dialog = await screen.findByRole('dialog')
    const fileInput = within(dialog).getByLabelText('Audio file')
    const audioFile = new File(['audio-bytes'], 'demo.mp3', {
      type: 'audio/mpeg',
    })
    await user.upload(fileInput, audioFile)

    await user.click(
      within(dialog).getByRole('button', {
        name: '6 stems (Vocals, Drums, Bass, Guitar, Keys, Other)',
      })
    )
    await user.click(
      within(dialog).getByRole('button', { name: 'Separate stems' })
    )

    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith(
        '/api/user/voices/music/stem-separation',
        expect.any(FormData),
        expect.objectContaining({ responseType: 'blob' })
      )
    )
    const sentForm = vi.mocked(api.post).mock.calls[0]?.[1] as FormData
    expect(sentForm.get('stem_variation_id')).toBe('six_stems_v1')
    expect((sentForm.get('file') as File | null)?.name).toBe('demo.mp3')
  })
})
