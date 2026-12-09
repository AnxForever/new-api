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
import { toast } from 'sonner'
import { beforeEach, describe, expect, test, vi } from 'vitest'

import { usePlaygroundVoice } from '@/features/playground/hooks/use-playground-voice'
import { OFFICIAL_VOICE_GROUP } from '@/features/playground/lib/voice/voice-model-options'

import * as apiModule from '../../../api'
import { STORAGE_KEYS } from '../../../constants'
import type { Message } from '../../../types'
import { PlaygroundVoice } from '../playground-voice'

const studioBuild = vi.hoisted(() => ({ enabled: false }))

vi.mock('@/lib/creator-studio', () => ({
  get isCreatorStudio() {
    return studioBuild.enabled
  },
}))

const savedConfig = {
  model: 'eleven-v4',
  provider: 'elevenlabs',
  voiceId: 'eleven-selected-voice',
  voiceProvider: 'elevenlabs',
  libraryVoice: {
    voice_id: 'eleven-selected-voice',
    name: 'My chosen ElevenLabs voice',
    source: 'library',
    provider: 'elevenlabs',
  },
  autoSpeak: false,
  settings: {
    stability: 0.65,
    similarityBoost: 0.8,
    style: 0.2,
    useSpeakerBoost: false,
    speed: 1.1,
    pitch: 3,
    vol: 1.2,
  },
  speechFilter: 'all',
  pronunciations: [],
  segmentChars: 5000,
  segmentationMode: 'auto',
}

const voices = {
  voices: [
    {
      voice_id: 'eleven-selected-voice',
      name: 'My chosen ElevenLabs voice',
      labels: { gender: 'female', language: 'English' },
      source: 'preset',
      status: 'ready',
    },
  ],
  default_voice_id: 'eleven-selected-voice',
}

const miniMaxLibrary = {
  voices: [
    {
      voice_id: '753684223640958',
      name: 'MiniMax Mandarin voice',
      source: 'minimax',
      provider: 'minimax',
      description: 'System voice available on the selected MiniMax provider.',
      preview_proxied: true,
      labels: { language: 'Chinese (Mandarin)' },
    },
  ],
  page: 0,
  has_more: false,
  source: 'minimax',
}

const messages: Message[] = []
const matchMedia = window.matchMedia

function VoiceProviderHarness({
  initialDraft,
  group = 'default',
}: {
  initialDraft?: string
  group?: string
}) {
  const voice = usePlaygroundVoice({ group, messages })

  return (
    <PlaygroundVoice
      groups={[{ value: group, label: group, ratio: 1 }]}
      group={group}
      onGroupChange={vi.fn()}
      voice={voice}
      initialDraft={initialDraft}
    />
  )
}

describe('Playground voice provider selection', () => {
  beforeEach(() => {
    studioBuild.enabled = false
    vi.spyOn(window, 'matchMedia').mockImplementation((query) => {
      const result = matchMedia(query)
      return query === '(min-width: 64rem)'
        ? { ...result, matches: true }
        : result
    })
    window.localStorage.clear()
    window.localStorage.setItem(STORAGE_KEYS.VOICE, JSON.stringify(savedConfig))
    vi.spyOn(apiModule, 'getUserModels').mockResolvedValue([
      { value: 'eleven-v4', label: 'v4' },
      { value: 'speech-2.8-hd', label: 'Speech 2.8 HD' },
      { value: 'speech-2.8-turbo', label: 'Speech 2.8 Turbo' },
    ])
    vi.spyOn(apiModule, 'getUserVoices').mockResolvedValue(voices)
    vi.spyOn(apiModule, 'getUserVoiceLibrary').mockResolvedValue(miniMaxLibrary)
    vi.spyOn(apiModule, 'listVoiceGenerations').mockResolvedValue([])
  })

  test('keeps the draft and selected voice when changing models and blocks mismatched voices', async () => {
    const user = userEvent.setup()
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    render(
      <QueryClientProvider client={queryClient}>
        <VoiceProviderHarness />
      </QueryClientProvider>
    )

    const textInput = await screen.findByPlaceholderText(
      'Enter the text you want to hear...'
    )
    const providerControl = await screen.findByRole('combobox', {
      name: 'Speech provider',
    })
    await user.type(textInput, 'MiniMax voice check')
    await user.click(providerControl)
    await user.click(await screen.findByRole('option', { name: 'MiniMax' }))

    expect(
      await screen.findByText(
        /The selected voice belongs to ElevenLabs, but the selected model uses MiniMax/
      )
    ).toBeInTheDocument()
    expect(textInput).toHaveValue('MiniMax voice check')
    expect(
      screen.getByRole('button', { name: 'Generate speech' })
    ).toBeDisabled()

    const selected = JSON.parse(
      window.localStorage.getItem(STORAGE_KEYS.VOICE) ?? 'null'
    )
    expect(selected).toMatchObject({
      model: 'speech-2.8-turbo',
      voiceId: 'eleven-selected-voice',
      voiceProvider: 'elevenlabs',
      libraryVoice: { voice_id: 'eleven-selected-voice' },
      settings: { speed: 1.1, pitch: 3, vol: 1.2 },
    })
    queryClient.clear()
  })

  test('selecting a MiniMax library voice clears the provider mismatch without starting generation', async () => {
    const user = userEvent.setup()
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    render(
      <QueryClientProvider client={queryClient}>
        <VoiceProviderHarness />
      </QueryClientProvider>
    )

    const providerControl = await screen.findByRole('combobox', {
      name: 'Speech provider',
    })
    await user.type(textInputForSpeech(), 'Preview the selected provider')
    await user.click(providerControl)
    await user.click(await screen.findByRole('option', { name: 'MiniMax' }))

    await screen.findByText(/The selected voice belongs to ElevenLabs/)
    await user.click(screen.getByRole('button', { name: 'Browse library' }))
    await screen.findByText('MiniMax Mandarin voice')
    await user.click(screen.getByRole('button', { name: 'Use' }))

    await waitFor(() => {
      expect(
        screen.queryByText(/The selected voice belongs to ElevenLabs/)
      ).not.toBeInTheDocument()
    })
    expect(textInputForSpeech()).toHaveValue('Preview the selected provider')
    expect(
      screen.getByRole('button', { name: 'Generate speech' })
    ).toBeEnabled()
    const selected = JSON.parse(
      window.localStorage.getItem(STORAGE_KEYS.VOICE) ?? 'null'
    )
    expect(selected).toMatchObject({
      model: 'speech-2.8-turbo',
      voiceId: '753684223640958',
      provider: 'minimax',
      voiceProvider: 'minimax',
      settings: { speed: 1.1, pitch: 3, vol: 1.2 },
    })
    queryClient.clear()
  })

  test('finds a pinned clone by accent and applies its tuning without clearing the script', async () => {
    studioBuild.enabled = true
    vi.spyOn(apiModule, 'getUserVoices').mockResolvedValue({
      ...voices,
      voices: [
        ...voices.voices,
        {
          voice_id: 'my-luna-clone',
          name: 'Luna',
          labels: { language: 'Spanish', accent: 'Madrid', gender: 'female' },
          source: 'cloned',
          status: 'done',
          owned_by_me: true,
          visibility: 'private',
          default_settings: { stability: 0.4, similarity_boost: 0.7 },
        },
      ],
    })
    const user = userEvent.setup()
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    render(
      <QueryClientProvider client={queryClient}>
        <VoiceProviderHarness />
      </QueryClientProvider>
    )

    const editor = await screen.findByRole('textbox', { name: 'Text' })
    await user.type(editor, 'The script stays here')
    const voice = screen.getByRole('combobox', { name: 'Voice' })
    await user.click(voice)
    await user.type(
      await screen.findByRole('combobox', { name: 'Search voices...' }),
      'Madrid'
    )
    await user.click(await screen.findByRole('option', { name: /Luna/ }))

    expect(voice).toHaveTextContent('Luna')
    expect(editor).toHaveValue('The script stays here')
    const selected = JSON.parse(
      window.localStorage.getItem(STORAGE_KEYS.VOICE) ?? 'null'
    )
    expect(selected).toMatchObject({
      voiceId: 'my-luna-clone',
      settings: { stability: 0.4, similarityBoost: 0.7 },
    })
    queryClient.clear()
  })

  test('keeps the draft and settings available when switching between Settings and History', async () => {
    studioBuild.enabled = true
    vi.spyOn(apiModule, 'listVoiceGenerations').mockResolvedValue([
      {
        id: 'saved-clip',
        text: 'A previously saved clip',
        model: 'eleven-v4',
        voice_id: 'eleven-selected-voice',
        voice_name: 'My chosen ElevenLabs voice',
        segment_index: 0,
        segment_total: 0,
        size_bytes: 1024,
        created_at: 1_700_000_000,
      },
    ])
    const user = userEvent.setup()
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    render(
      <QueryClientProvider client={queryClient}>
        <VoiceProviderHarness />
      </QueryClientProvider>
    )

    const editor = await screen.findByRole('textbox', { name: 'Text' })
    const settingsTab = screen.getByRole('tab', { name: 'Settings' })
    expect(settingsTab).toHaveAttribute('aria-selected', 'true')
    const settings = within(screen.getByRole('tabpanel', { name: 'Settings' }))
    const selectors = settings.getAllByRole('combobox')
    expect(selectors[0]).toHaveAccessibleName('Voice')
    expect(selectors[1]).toHaveAccessibleName('Speech model')
    expect(settings.getByRole('group', { name: 'Stability' })).toBeVisible()
    expect(screen.getAllByRole('tab')).toHaveLength(2)

    const advanced = settings.getByRole('button', { name: 'Advanced settings' })
    expect(advanced).toHaveAttribute('aria-expanded', 'false')
    await user.click(advanced)
    expect(
      settings.getByRole('combobox', { name: 'Speech provider' })
    ).toBeVisible()
    await user.type(editor, 'This draft stays in the editor')

    const historyTab = screen.getByRole('tab', { name: 'History' })
    await user.click(historyTab)
    expect(historyTab).toHaveAttribute('aria-selected', 'true')
    expect(
      await within(screen.getByRole('tabpanel')).findByText(
        'A previously saved clip'
      )
    ).toBeVisible()
    expect(editor).toHaveValue('This draft stays in the editor')

    await user.click(settingsTab)
    expect(advanced).toBeVisible()
    expect(advanced).toHaveAttribute('aria-expanded', 'true')
    await user.click(settings.getByRole('button', { name: 'Your voices' }))
    expect(
      settings.getByRole('button', { name: 'Clone a voice' })
    ).toBeVisible()
    expect(
      settings.getByRole('button', { name: 'Describe a voice' })
    ).toBeVisible()
    expect(editor).toHaveValue('This draft stays in the editor')
    expect(
      screen.getByRole('button', { name: 'Generate speech' })
    ).toBeEnabled()
    queryClient.clear()
  })

  test('shows only Fish-supported controls in the official group', async () => {
    studioBuild.enabled = true
    vi.spyOn(apiModule, 'getUserVoices').mockResolvedValue({
      voices: [
        {
          ...voices.voices[0],
          official: true,
          provider: 'fish',
        },
      ],
      default_voice_id: voices.default_voice_id,
      official_provider: 'fish',
      official_capabilities: {
        streaming: true,
        timestamps: true,
        audio_tags: true,
        pronunciation_dictionaries: true,
        audio_effects: false,
        speed: true,
        stability: false,
        similarity_boost: false,
        style: false,
        speaker_boost: false,
        voice_design: false,
      },
    })
    const user = userEvent.setup()
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    render(
      <QueryClientProvider client={queryClient}>
        <VoiceProviderHarness group={OFFICIAL_VOICE_GROUP} />
      </QueryClientProvider>
    )

    const settingsTab = await screen.findByRole('tab', { name: 'Settings' })
    await user.click(settingsTab)
    const settings = within(screen.getByRole('tabpanel', { name: 'Settings' }))
    await user.click(
      settings.getByRole('button', { name: 'Advanced settings' })
    )

    expect(settings.getByRole('group', { name: 'Speed' })).toBeVisible()
    expect(
      settings.queryByRole('group', { name: 'Stability' })
    ).not.toBeInTheDocument()
    expect(
      settings.queryByRole('group', { name: 'Similarity' })
    ).not.toBeInTheDocument()
    expect(
      settings.queryByRole('group', { name: 'Style' })
    ).not.toBeInTheDocument()
    expect(
      settings.queryByRole('group', { name: 'Clone strength' })
    ).not.toBeInTheDocument()
    expect(
      settings.queryByRole('switch', { name: 'Speaker boost' })
    ).not.toBeInTheDocument()
    expect(settings.queryByText('Audio effects')).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Describe a voice' })
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Remix this voice' })
    ).not.toBeInTheDocument()
    queryClient.clear()
  })

  test('opens voice settings and history from the narrow editor footer', async () => {
    studioBuild.enabled = true
    vi.mocked(window.matchMedia).mockImplementation(matchMedia)
    const user = userEvent.setup()
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    render(
      <QueryClientProvider client={queryClient}>
        <VoiceProviderHarness />
      </QueryClientProvider>
    )

    const editor = await screen.findByRole('textbox', { name: 'Text' })
    expect(
      screen.queryByRole('region', { name: 'Get started' })
    ).not.toBeInTheDocument()
    await user.type(editor, 'Keep this script')
    await user.click(screen.getByRole('button', { name: 'Settings' }))
    const settings = await screen.findByRole('dialog', {
      name: 'Text to speech',
    })
    expect(
      within(settings).getByRole('tab', { name: 'Settings' })
    ).toHaveAttribute('aria-selected', 'true')
    await user.keyboard('{Escape}')
    await waitFor(() => expect(settings).not.toBeInTheDocument())

    await user.click(screen.getByRole('button', { name: 'History' }))
    const history = await screen.findByRole('dialog', {
      name: 'Text to speech',
    })
    expect(
      within(history).getByRole('tab', { name: 'History' })
    ).toHaveAttribute('aria-selected', 'true')
    await user.click(within(history).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(history).not.toBeInTheDocument())
    expect(editor).toHaveValue('Keep this script')
    expect(
      screen.getByRole('button', { name: 'Generate speech' })
    ).toBeEnabled()
    queryClient.clear()
  })

  test('places the narrow Generate action before the secondary file actions', async () => {
    studioBuild.enabled = true
    vi.mocked(window.matchMedia).mockImplementation(matchMedia)
    const user = userEvent.setup()
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    render(
      <QueryClientProvider client={queryClient}>
        <VoiceProviderHarness initialDraft='Read this script' />
      </QueryClientProvider>
    )

    const generate = await screen.findByRole('button', {
      name: 'Generate speech',
    })
    const importFile = screen.getByRole('button', { name: 'Import file' })
    await waitFor(() => expect(generate).toBeEnabled())
    generate.focus()
    await user.tab()
    expect(importFile).toHaveFocus()
    queryClient.clear()
  })

  test('loads a desktop starter script for editing without starting synthesis', async () => {
    studioBuild.enabled = true
    const synthesize = vi
      .spyOn(apiModule, 'synthesizeSpeech')
      .mockRejectedValue(new Error('Unexpected synthesis'))
    const user = userEvent.setup()
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    render(
      <QueryClientProvider client={queryClient}>
        <VoiceProviderHarness />
      </QueryClientProvider>
    )

    const editor = await screen.findByRole('textbox', { name: 'Text' })
    const starters = screen.getByRole('region', { name: 'Get started' })
    await user.click(
      within(starters).getByRole('button', { name: 'Narrate a mystery' })
    )

    expect(editor).toHaveValue(
      'At midnight, the clock struck thirteen. Then a letter slipped under the door, addressed to someone who had been missing for twenty years.'
    )
    expect(editor).toHaveFocus()
    expect(starters).not.toBeInTheDocument()
    expect(synthesize).not.toHaveBeenCalled()
    queryClient.clear()
  })

  test('announces active generation and enables the same draft again after a failed request', async () => {
    studioBuild.enabled = true
    let failSpeech: (() => void) | undefined
    const request = new Promise<never>((_resolve, reject) => {
      failSpeech = () => reject(new Error('Test speech failure'))
    })
    vi.spyOn(apiModule, 'synthesizeSpeechStream').mockReturnValue(request)
    const user = userEvent.setup()
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    render(
      <QueryClientProvider client={queryClient}>
        <VoiceProviderHarness initialDraft='Read this script' />
      </QueryClientProvider>
    )

    try {
      const generate = await screen.findByRole('button', {
        name: 'Generate speech',
      })
      await waitFor(() => expect(generate).toBeEnabled())
      await user.click(generate)
      const pending = await screen.findByRole('button', {
        name: 'Generating...',
      })
      expect(pending).toBeDisabled()
      expect(pending).toHaveAttribute('aria-busy', 'true')
    } finally {
      failSpeech?.()
    }

    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Generate speech' })
      ).toBeEnabled()
    )
    expect(screen.getByRole('textbox', { name: 'Text' })).toHaveValue(
      'Read this script'
    )
    queryClient.clear()
  })

  test('opens with a Home draft and preserves edits when the route state changes', async () => {
    studioBuild.enabled = true
    const user = userEvent.setup()
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    const view = render(
      <QueryClientProvider client={queryClient}>
        <VoiceProviderHarness initialDraft='Draft from Home' />
      </QueryClientProvider>
    )

    const editor = await screen.findByRole('textbox', { name: 'Text' })
    expect(editor).toHaveValue('Draft from Home')
    expect(
      screen.queryByRole('region', { name: 'Get started' })
    ).not.toBeInTheDocument()
    await user.type(editor, ', still editing')
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <VoiceProviderHarness initialDraft='A stale draft' />
      </QueryClientProvider>
    )
    expect(editor).toHaveValue('Draft from Home, still editing')
    queryClient.clear()
  })

  test('fills the desktop workspace while keeping long scripts and results in the scrollable editor pane', async () => {
    studioBuild.enabled = true
    window.localStorage.setItem(
      STORAGE_KEYS.VOICE,
      JSON.stringify({ ...savedConfig, segmentationMode: 'line' })
    )
    vi.spyOn(apiModule, 'listVoiceGenerations').mockResolvedValue([
      {
        id: 'saved-clip',
        text: 'Previously generated speech',
        model: 'eleven-v4',
        voice_id: 'eleven-selected-voice',
        voice_name: 'My chosen ElevenLabs voice',
        segment_index: 0,
        segment_total: 0,
        size_bytes: 1024,
        created_at: 1_700_000_000,
      },
    ])
    const user = userEvent.setup()
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    render(
      <QueryClientProvider client={queryClient}>
        <VoiceProviderHarness />
      </QueryClientProvider>
    )

    const editor = await screen.findByRole('textbox', { name: 'Text' })
    await user.click(editor)
    await user.paste('First segment.\nSecond segment.')

    const settings = screen.getByRole('tabpanel', { name: 'Settings' })
    const workspace = settings.closest('aside')?.parentElement
    const editorPane = editor.closest(
      '[data-slot="file-picker"]'
    )?.parentElement
    expect(workspace).toHaveClass('flex-1', 'grid-rows-[minmax(0,1fr)]')
    expect(settings).toHaveClass('overflow-y-auto')
    expect(editorPane).toHaveClass('overflow-y-auto')
    expect(editor).toHaveClass('min-h-28', 'flex-1')
    expect(editorPane).toContainElement(
      screen.getByRole('button', { name: 'Generate all segments (2)' })
    )
    expect(editorPane).toContainElement(
      screen.getByRole('button', { name: 'Download MP3' })
    )
    queryClient.clear()
  })

  test('imports a Markdown script into the creator editor for review', async () => {
    studioBuild.enabled = true
    const user = userEvent.setup()
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    render(
      <QueryClientProvider client={queryClient}>
        <VoiceProviderHarness />
      </QueryClientProvider>
    )

    expect(
      await screen.findByRole('button', { name: 'Import file' })
    ).toBeVisible()
    const script = '# Chapter one\n\nFirst line of the narration.'
    await user.upload(
      screen.getByLabelText('Text file'),
      new File([script], 'chapter.md', { type: 'text/markdown' })
    )

    await waitFor(() => expect(textInputForSpeech()).toHaveValue(script))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    queryClient.clear()
  })

  test('rejects files that exceed the speech editor limit without replacing the current script', async () => {
    studioBuild.enabled = true
    const notify = vi.spyOn(toast, 'error').mockReturnValue('import-error')
    const user = userEvent.setup()
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    render(
      <QueryClientProvider client={queryClient}>
        <VoiceProviderHarness />
      </QueryClientProvider>
    )

    const editor = await screen.findByRole('textbox', { name: 'Text' })
    await user.type(editor, 'Current draft')
    await user.upload(
      screen.getByLabelText('Text file'),
      new File(['a'.repeat(10_001)], 'oversized.txt', { type: 'text/plain' })
    )

    await waitFor(() => expect(notify).toHaveBeenCalled())
    expect(editor).toHaveValue('Current draft')
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    notify.mockRestore()
    queryClient.clear()
  })

  test('restores a history script only after the creator confirms replacing the current draft', async () => {
    studioBuild.enabled = true
    vi.spyOn(apiModule, 'listVoiceGenerations').mockResolvedValue([
      {
        id: 'saved-clip',
        text: 'A previously saved clip',
        model: 'eleven-v4',
        voice_id: 'eleven-selected-voice',
        voice_name: 'My chosen ElevenLabs voice',
        segment_index: 0,
        segment_total: 0,
        size_bytes: 1024,
        created_at: 1_700_000_000,
      },
    ])
    const user = userEvent.setup()
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    render(
      <QueryClientProvider client={queryClient}>
        <VoiceProviderHarness />
      </QueryClientProvider>
    )

    const editor = await screen.findByRole('textbox', { name: 'Text' })
    await user.type(editor, 'Current draft')
    await user.click(screen.getByRole('tab', { name: 'History' }))
    await user.click(
      await screen.findByRole('button', { name: 'Edit in speech editor' })
    )
    let dialog = await screen.findByRole('alertdialog', {
      name: 'Replace text',
    })
    expect(editor).toHaveValue('Current draft')
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(dialog).not.toBeInTheDocument())
    expect(editor).toHaveValue('Current draft')

    await user.click(
      screen.getByRole('button', { name: 'Edit in speech editor' })
    )
    dialog = await screen.findByRole('alertdialog', { name: 'Replace text' })
    await user.click(within(dialog).getByRole('button', { name: 'Replace' }))
    expect(editor).toHaveValue('A previously saved clip')
    expect(
      screen.getByRole('button', { name: 'Generate speech' })
    ).toBeEnabled()
    queryClient.clear()
  })
})

function textInputForSpeech() {
  return screen.getByPlaceholderText('Enter the text you want to hear...')
}
