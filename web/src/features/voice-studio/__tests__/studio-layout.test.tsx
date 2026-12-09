/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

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
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import type { ReactNode } from 'react'
import { I18nextProvider, initReactI18next } from 'react-i18next'
import { beforeEach, expect, it, vi } from 'vitest'

import en from '@/i18n/locales/en.json'
import zh from '@/i18n/locales/zh.json'
import { Route as VoiceStudioRoute } from '@/routes/_authenticated/voice-studio'

import { VoiceStudio } from '..'

const { selectVoice, getUserVoices, showVoiceError } = vi.hoisted(() => ({
  selectVoice: vi.fn(),
  getUserVoices: vi.fn(),
  showVoiceError: vi.fn(),
}))
const studioBuild = vi.hoisted(() => ({ enabled: false }))
const officialCatalog = vi.hoisted(() => ({
  official_provider: undefined as string | undefined,
}))

vi.mock('sonner', () => ({ toast: { error: showVoiceError } }))

vi.mock('@/lib/creator-studio', () => ({
  get isCreatorStudio() {
    return studioBuild.enabled
  },
}))

vi.mock('@/features/playground/api', () => ({
  getUserGroups: vi
    .fn()
    .mockResolvedValue([{ value: '语音-官方', label: '语音-官方' }]),
  getUserVoices,
  synthesizeSpeech: vi.fn(),
}))

vi.mock('@/features/playground/hooks/use-speech-groups', () => ({
  useSpeechGroups: () => ({
    groups: [{ value: '语音-官方', label: '语音-官方' }],
    modelsByGroup: {
      '语音-官方': [{ value: 'eleven-v4', label: 'Eleven v4' }],
    },
    isLoading: false,
  }),
}))

vi.mock('@/features/playground/hooks/use-playground-voice', () => ({
  usePlaygroundVoice: () => ({
    config: { model: 'eleven-v4', voiceId: 'Sarah' },
    currentVoice: { name: 'Sarah' },
    catalog: {
      official_provider: officialCatalog.official_provider,
      voices: [
        {
          voice_id: 'my-new-voice',
          name: 'My new voice',
          status: 'ready',
          owned_by_me: true,
        },
        {
          voice_id: 'someone-else',
          name: 'Shared voice',
          status: 'ready',
          owned_by_me: false,
        },
      ],
    },
    isCatalogLoading: false,
    updateConfig: selectVoice,
  }),
}))

vi.mock('@/features/voice-tools/use-user-voice-context', () => ({
  useUserVoiceContext: () => ({
    group: '语音-官方',
    capabilities: { data: { models: [] }, isLoading: false },
    actionReady: () => true,
    actionReason: () => undefined,
    actionModel: () => '',
  }),
}))

vi.mock('@/features/voice-tools/user-voice-jobs', () => ({
  ActionUnavailable: () => null,
  DialogueForm: () => null,
  LongTtsForm: () => null,
  MediaTaskForm: () => null,
  TranscriptionForm: () => null,
}))

vi.mock('@/features/voice-tools/workspace-gallery', () => ({
  WorkspaceGallery: () => <div>saved works</div>,
}))

vi.mock('@/features/playground/components/voice/playground-voice', () => ({
  PlaygroundVoice: ({ savedVoiceTools }: { savedVoiceTools?: ReactNode }) => (
    <div>
      playground
      {savedVoiceTools}
    </div>
  ),
}))

vi.mock('../guide', () => ({
  VoiceStudioGuide: () => <div>guide</div>,
}))

vi.mock('../components/voice-profile-panel', () => ({
  VoiceProfilePanel: () => <div>profiles</div>,
}))

vi.mock('../components/voice-character-panel', () => ({
  VoiceCharacterPanel: () => <div>characters</div>,
}))

const i18n = createInstance()

beforeEach(async () => {
  selectVoice.mockClear()
  showVoiceError.mockClear()
  getUserVoices.mockReset()
  getUserVoices.mockResolvedValue({
    voices: [{ voice_id: 'my-new-voice', owned_by_me: true, status: 'done' }],
  })
  studioBuild.enabled = false
  officialCatalog.official_provider = undefined
  await i18n.use(initReactI18next).init({
    lng: 'zh',
    fallbackLng: false,
    nsSeparator: false,
    resources: { en, zh },
    interpolation: { escapeValue: false },
  })
  window.localStorage.clear()
})

it('scrolls the guide, voice panel and saved-voice cards together', async () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  render(
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <VoiceStudio />
      </I18nextProvider>
    </QueryClientProvider>
  )

  const panel = (await screen.findByText('playground')).closest(
    '.overflow-y-auto'
  )
  if (!panel) throw new Error('the single panel is not inside a scroll owner')
  expect(panel).toHaveClass('min-h-0')
  expect(panel).toHaveClass('flex-1')

  // Every block on the page shares the one scroll owner, so a phone can reach
  // the saved-voice cards below the voice panel.
  for (const text of ['guide', 'playground', 'profiles', 'characters']) {
    expect(panel).toContainElement(await screen.findByText(text))
  }
  // The task tabs stay pinned above the scrolling area.
  expect(panel).not.toContainElement(
    screen.getByRole('button', { name: '单句合成' })
  )
})

it('opens creator voice profiles and character voices from compact disclosures', async () => {
  studioBuild.enabled = true
  const user = userEvent.setup()
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  render(
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <VoiceStudio />
      </I18nextProvider>
    </QueryClientProvider>
  )

  const profiles = await screen.findByRole('button', { name: '语音档案' })
  const characters = screen.getByRole('button', { name: '角色音色' })
  expect(profiles).toHaveAttribute('aria-expanded', 'false')
  expect(characters).toHaveAttribute('aria-expanded', 'false')
  expect(screen.queryByText('profiles')).not.toBeInTheDocument()
  expect(screen.queryByText('characters')).not.toBeInTheDocument()
  expect(screen.queryByText('guide')).not.toBeInTheDocument()

  await user.click(profiles)
  expect(await screen.findByText('profiles')).toBeVisible()
  await user.click(characters)
  expect(await screen.findByText('characters')).toBeVisible()
})

async function renderStudioRoute(initialEntry: string) {
  const root = createRootRoute()
  const auth = createRoute({ getParentRoute: () => root, id: '_authenticated' })
  const page = createRoute({
    getParentRoute: () => auth,
    path: 'voice-studio/',
    validateSearch: VoiceStudioRoute.options.validateSearch,
    component: VoiceStudioRoute.options.component,
  })
  const router = createRouter({
    routeTree: root.addChildren([auth.addChildren([page])]),
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
  })
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  await router.load()
  render(
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <RouterProvider router={router} />
      </I18nextProvider>
    </QueryClientProvider>
  )
  return router
}

it('hides Fish-unsupported tools and explains a direct unsupported link', async () => {
  officialCatalog.official_provider = 'fish'
  await renderStudioRoute('/voice-studio?tool=sfx')

  expect(await screen.findByText(/active Fish voice pool/)).toBeVisible()
  expect(screen.queryByRole('button', { name: '音效' })).not.toBeInTheDocument()
  expect(
    screen.queryByRole('button', { name: '人声分离' })
  ).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: '变声' })).not.toBeInTheDocument()
})

it('restores the selected tool from a direct link and from browser history', async () => {
  const user = userEvent.setup()
  const router = await renderStudioRoute('/voice-studio?tool=works')

  expect(await screen.findByText('saved works')).toBeVisible()
  expect(screen.getByRole('button', { name: '我的作品' })).toHaveAttribute(
    'aria-pressed',
    'true'
  )

  await user.click(screen.getByRole('button', { name: '单句合成' }))
  expect(await screen.findByText('playground')).toBeVisible()
  expect(router.state.location.search).toEqual({ tool: 'single' })

  router.history.back()
  expect(await screen.findByText('saved works')).toBeVisible()
})

it('opens text to speech for an unsupported tool name', async () => {
  await renderStudioRoute('/voice-studio?tool=unsupported')

  expect(await screen.findByText('playground')).toBeVisible()
  expect(screen.getByRole('button', { name: '单句合成' })).toHaveAttribute(
    'aria-pressed',
    'true'
  )
})

it.each([
  { id: 'my-new-voice', selected: true },
  { id: 'someone-else', selected: false },
])(
  'only preselects a voice owned by the caller ($id)',
  async ({ id, selected }) => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    render(
      <QueryClientProvider client={queryClient}>
        <I18nextProvider i18n={i18n}>
          <VoiceStudio requestedVoiceId={id} />
        </I18nextProvider>
      </QueryClientProvider>
    )

    expect(await screen.findByText('playground')).toBeVisible()
    if (selected) {
      await waitFor(() =>
        expect(selectVoice).toHaveBeenCalledExactlyOnceWith('voiceId', id)
      )
    } else {
      expect(selectVoice).not.toHaveBeenCalled()
    }
  }
)

it.each([
  { kind: 'ID', status: 'done', verification: true, reason: '需要语音验证' },
  { kind: 'owned', status: 'done', verification: true, reason: '需要语音验证' },
  { kind: 'owned', status: 'processing', reason: '处理中' },
  { kind: 'ID', status: 'failed', reason: '失败' },
  { kind: 'ID', status: 'stowed', reason: '已收起' },
])(
  'reports an unavailable $kind handoff using the current voice state ($reason)',
  async ({ kind, status, verification, reason }) => {
    getUserVoices.mockResolvedValue({
      voices: [
        {
          voice_id: 'my-new-voice',
          owned_by_me: true,
          status,
          verification_required: verification,
        },
      ],
    })
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    })
    const handoff =
      kind === 'ID'
        ? { requestedVoiceId: 'my-new-voice' }
        : {
            requestedVoiceSelection: {
              group: '语音-官方',
              model: 'eleven-v4',
              owned: true,
              voice: { voice_id: 'my-new-voice', name: 'My new voice' },
            },
          }
    render(
      <QueryClientProvider client={queryClient}>
        <I18nextProvider i18n={i18n}>
          <VoiceStudio {...handoff} />
        </I18nextProvider>
      </QueryClientProvider>
    )

    await waitFor(() =>
      expect(showVoiceError).toHaveBeenCalledExactlyOnceWith(
        '所选音色尚未就绪或当前不可用。',
        expect.objectContaining({ description: reason })
      )
    )
    expect(getUserVoices).toHaveBeenCalledWith('eleven-v4', '语音-官方')
    expect(selectVoice).not.toHaveBeenCalled()
  }
)

it('uses a verified owned voice after the previous directory entry is stale', async () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  render(
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <VoiceStudio
          requestedVoiceSelection={{
            group: '语音-官方',
            model: 'eleven-v4',
            owned: true,
            voice: {
              voice_id: 'my-new-voice',
              name: 'My new voice',
              verification_required: true,
            },
          }}
        />
      </I18nextProvider>
    </QueryClientProvider>
  )

  await waitFor(() =>
    expect(selectVoice).toHaveBeenCalledExactlyOnceWith(
      'voiceId',
      'my-new-voice'
    )
  )
  expect(showVoiceError).not.toHaveBeenCalled()
})
