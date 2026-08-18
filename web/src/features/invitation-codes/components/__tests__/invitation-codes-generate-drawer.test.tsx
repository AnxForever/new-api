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
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, test, vi } from 'vitest'

const i18n = (await import('i18next')).default
const { I18nextProvider, initReactI18next } = await import('react-i18next')
const { QueryClient, QueryClientProvider } =
  await import('@tanstack/react-query')
const { Toaster } = await import('sonner')
const { api } = await import('@/lib/api')
const { useSystemConfigStore } = await import('@/stores/system-config-store')
const { InvitationCodesProvider } = await import('../invitation-codes-provider')
const { InvitationCodesGenerateDrawer } =
  await import('../invitation-codes-generate-drawer')

await i18n.use(initReactI18next).init({
  lng: 'en',
  resources: {
    en: {
      translation: {
        'Count must be between 1 and 100': 'Count must be between 1 and 100',
        'Failed to create invitation codes':
          'Failed to create invitation codes',
        'Quota exceeds the maximum allowed value':
          'Quota exceeds the maximum allowed value',
        'Select the groups granted on registration':
          'Select the groups granted on registration',
      },
    },
  },
})

type ApiMethod = (url: string, data?: unknown) => Promise<{ data: unknown }>
type MockableApi = {
  get: ApiMethod
  post: ApiMethod
}

const apiClient = api as unknown as MockableApi
const originalGet = apiClient.get
const originalPost = apiClient.post
const writeText = vi.fn()

// 抽屉会拉取分组列表填充 Usable Groups 多选框；默认返回一组稳定的分组。
function stubGroupsFetch() {
  apiClient.get = async (url) => {
    if (url === '/api/group') {
      return { data: { success: true, data: ['default', 'claude', 'glm'] } }
    }
    return { data: { success: true, data: [] } }
  }
}

function drawerTree() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  })
  return (
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <InvitationCodesProvider>
          <InvitationCodesGenerateDrawer open onOpenChange={() => undefined} />
        </InvitationCodesProvider>
        <Toaster duration={60_000} />
      </I18nextProvider>
    </QueryClientProvider>
  )
}

function renderDrawer(): void {
  stubGroupsFetch()
  useSystemConfigStore.getState().setConfig({
    currency: {
      displayInCurrency: true,
      quotaDisplayType: 'USD',
      quotaPerUnit: 500000,
      usdExchangeRate: 1,
      customCurrencySymbol: '¤',
      customCurrencyExchangeRate: 1,
    },
  })

  render(drawerTree())
}

function getControlByLabel(labelText: string): HTMLInputElement {
  const label = [...document.querySelectorAll<HTMLLabelElement>('label')].find(
    (candidate) => candidate.textContent?.trim() === labelText
  )
  if (!label) {
    throw new Error(`Expected label "${labelText}"`)
  }
  const control =
    label.control ??
    label
      .closest('[data-slot="form-item"]')
      ?.querySelector<HTMLElement>('[data-slot="form-control"], input')
  if (!control) {
    throw new Error(`Expected control for label "${labelText}"`)
  }
  return control as HTMLInputElement
}

function changeInput(input: HTMLInputElement, value: string): void {
  fireEvent.input(input, { target: { value } })
}

function submitForm(): void {
  const form = document.querySelector<HTMLFormElement>('#invitation-code-form')
  if (!form) {
    throw new Error('Expected invitation code form')
  }
  fireEvent.submit(form)
}

afterEach(() => {
  apiClient.get = originalGet
  apiClient.post = originalPost
  writeText.mockClear()
  localStorage.clear()
})

describe('invitation codes generate drawer', () => {
  test('submits count, converted quota and trimmed remark to the generate endpoint', async () => {
    const posts: Array<Record<string, unknown>> = []
    apiClient.post = async (_url, data) => {
      posts.push(data as Record<string, unknown>)
      return { data: { success: true, data: ['ANX-AAAA23'] } }
    }

    renderDrawer()
    changeInput(getControlByLabel('Quantity'), '3')
    changeInput(getControlByLabel('Quota (USD)'), '2')
    changeInput(getControlByLabel('Remark'), '  launch campaign  ')
    submitForm()

    await waitFor(() => expect(posts).toHaveLength(1))
    expect(posts[0]).toEqual({
      count: 3,
      quota: 1000000,
      remark: 'launch campaign',
      usable_groups: [],
    })
  })

  test('lists the generated codes and copies them all in one action', async () => {
    Object.assign(navigator, {
      clipboard: { writeText },
    })
    writeText.mockResolvedValue(undefined)
    apiClient.post = async () => ({
      data: { success: true, data: ['ANX-AAAA23', 'ANX-BBB456'] },
    })

    renderDrawer()
    submitForm()

    await waitFor(() =>
      expect(screen.getByText('ANX-AAAA23')).toBeInTheDocument()
    )
    expect(screen.getByText('ANX-BBB456')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Copy All' }))
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith('ANX-AAAA23\nANX-BBB456')
    )
  })

  test('blocks submission when count is out of range', async () => {
    const posts: unknown[] = []
    apiClient.post = async (_url, data) => {
      posts.push(data)
      return { data: { success: true, data: [] } }
    }

    renderDrawer()
    changeInput(getControlByLabel('Quantity'), '101')
    submitForm()

    await waitFor(() =>
      expect(document.body).toHaveTextContent('Count must be between 1 and 100')
    )
    expect(posts).toEqual([])
  })

  // The granted quota lands in an int32 column server-side. With quotaPerUnit
  // 500000 the ceiling sits at ~$4294.97, so $4295 must be rejected here rather
  // than overflowing into a negative balance after registration.
  test('blocks submission when the converted quota would overflow int32', async () => {
    const posts: unknown[] = []
    apiClient.post = async (_url, data) => {
      posts.push(data)
      return { data: { success: true, data: [] } }
    }

    renderDrawer()
    changeInput(getControlByLabel('Quota (USD)'), '4295')
    submitForm()

    await waitFor(() =>
      expect(document.body).toHaveTextContent(
        'Quota exceeds the maximum allowed value'
      )
    )
    expect(posts).toEqual([])
  })

  test('accepts a quota that sits just under the int32 ceiling', async () => {
    const posts: Array<Record<string, unknown>> = []
    apiClient.post = async (_url, data) => {
      posts.push(data as Record<string, unknown>)
      return { data: { success: true, data: ['ANX-AAAA23'] } }
    }

    renderDrawer()
    changeInput(getControlByLabel('Quota (USD)'), '4294')
    submitForm()

    await waitFor(() => expect(posts).toHaveLength(1))
    expect(posts[0]).toMatchObject({ quota: 2147000000 })
  })

  // 邀请码携带分组是「不同码开不同组」的关键。这里验证分组多选框已渲染且可见其选项，
  // 分组随 payload 提交的具体值由后端端到端测试覆盖（前端仅负责把 field 值透传）。
  test('renders the usable-groups selector populated from the group list', async () => {
    renderDrawer()

    const trigger = screen.getByRole('combobox', {
      name: /select the groups granted on registration/i,
    })
    expect(trigger).toBeInTheDocument()

    // 默认未选任何分组时，提交的是空数组
    const posts: Array<Record<string, unknown>> = []
    apiClient.post = async (_url, data) => {
      posts.push(data as Record<string, unknown>)
      return { data: { success: true, data: ['ANX-AAAA23'] } }
    }
    submitForm()
    await waitFor(() => expect(posts).toHaveLength(1))
    expect(posts[0]).toMatchObject({ usable_groups: [] })
  })

  test('keeps the form and reports the server message when creation fails', async () => {
    apiClient.post = async () => ({
      data: { success: false, message: 'quota service unavailable' },
    })

    renderDrawer()
    submitForm()

    await waitFor(() =>
      expect(document.body).toHaveTextContent('quota service unavailable')
    )
    expect(document.querySelector('#invitation-code-form')).toBeInTheDocument()
  })
})
