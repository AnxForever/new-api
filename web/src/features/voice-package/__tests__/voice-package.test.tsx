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
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'
import {
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  AxiosError,
  type AxiosAdapter,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from 'axios'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { api } from '@/lib/api'
import { formatQuota } from '@/lib/format'

import { VoiceTeamJoinPage } from '../join'
import { VoicePackageKeysCard } from '../package-keys'
import { VoicePackageOptions } from '../package-options'
import { VoiceTeamCard } from '../team-card'
import type {
  VoicePackageOption,
  VoiceTeam,
  VoiceTeamInvite,
  VoiceTeamMember,
} from '../types'

const originalAdapter = api.defaults.adapter
const clients: QueryClient[] = []

type Call = { method: string; url: string; body: unknown }

function respond(
  config: InternalAxiosRequestConfig,
  data: unknown
): AxiosResponse {
  return {
    data: { success: true, data },
    status: 200,
    statusText: 'OK',
    headers: {},
    config,
  }
}

/** Routes requests by "METHOD url" and records every call. */
function mockApi(routes: Record<string, unknown>) {
  const calls: Call[] = []
  const adapter: AxiosAdapter = async (config) => {
    const method = (config.method ?? 'get').toUpperCase()
    const url = config.url ?? ''
    calls.push({
      method,
      url,
      body: config.data ? JSON.parse(config.data as string) : undefined,
    })
    const key = `${method} ${url}`
    if (!(key in routes)) {
      throw new AxiosError('not found', '404', config, undefined, {
        data: { success: false, message: 'Team not found' },
        status: 404,
        statusText: 'Not Found',
        headers: {},
        config,
      })
    }
    return respond(config, routes[key])
  }
  api.defaults.adapter = adapter
  return calls
}

function withQueryClient(children: ReactNode) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  })
  clients.push(client)
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

function member(overrides: Partial<VoiceTeamMember> = {}): VoiceTeamMember {
  return {
    name: 'Lin',
    is_leader: true,
    is_self: false,
    joined_at: 1_800_000_000,
    ...overrides,
  }
}

function team(overrides: Partial<VoiceTeam> = {}): VoiceTeam {
  return {
    id: 7,
    size: 2,
    status: 'forming',
    is_leader: true,
    invite_code: 'abc123',
    members: [member({ is_self: true })],
    share_money: 34.5,
    share_quota: 4_500_000,
    clone_slots: 12,
    chars: 60_000,
    dedicated: false,
    refunded: false,
    form_deadline: 1_800_086_400,
    start_time: 0,
    end_time: 0,
    created_at: 1_800_000_000,
    ...overrides,
  }
}

function invite(overrides: Partial<VoiceTeamInvite> = {}): VoiceTeamInvite {
  return {
    size: 2,
    status: 'forming',
    members: [member()],
    joined: false,
    share_money: 34.5,
    share_quota: 4_500_000,
    clone_slots: 12,
    chars: 60_000,
    form_deadline: 1_800_086_400,
    ...overrides,
  }
}

async function renderJoinPage(code: string) {
  const root = createRootRoute()
  const join = createRoute({
    getParentRoute: () => root,
    path: '/voice-studio/package/join/$code',
    component: () => <VoiceTeamJoinPage code={code} />,
  })
  const packagePage = createRoute({
    getParentRoute: () => root,
    path: '/voice-studio/package',
    component: () => <h1>Package page</h1>,
  })
  const router = createRouter({
    history: createMemoryHistory({
      initialEntries: [`/voice-studio/package/join/${code}`],
    }),
    routeTree: root.addChildren([join, packagePage]),
  })
  await router.load()
  render(withQueryClient(<RouterProvider router={router} />))
  return router
}

afterEach(async () => {
  cleanup()
  for (const client of clients.splice(0)) {
    await client.cancelQueries()
    client.clear()
  }
  api.defaults.adapter = originalAdapter
})

describe('voice package options', () => {
  const options: VoicePackageOption[] = [
    {
      size: 1,
      share_money: 69,
      share_quota: 9_000_000,
      clone_slots: 24,
      chars: 120_000,
    },
    {
      size: 2,
      share_money: 34.5,
      share_quota: 4_500_000,
      clone_slots: 12,
      chars: 60_000,
    },
  ]

  it('starts a team after the buyer confirms their share', async () => {
    const calls = mockApi({
      'POST /api/user/voice-package/teams': team(),
    })
    const onBought = vi.fn()
    const user = userEvent.setup()
    render(
      withQueryClient(
        <VoicePackageOptions
          options={options}
          formHours={48}
          periodLabel='for a month'
          onBought={onBought}
        />
      )
    )

    const split = screen.getByRole('region', { name: 'Split with 1 friend' })
    expect(split).toHaveTextContent('per person, for a month')
    await user.click(screen.getByRole('button', { name: 'Start a team' }))

    const dialog = await screen.findByRole('alertdialog')
    expect(dialog).toHaveTextContent(formatQuota(4_500_000))
    expect(dialog).toHaveTextContent('48 hours')
    expect(calls).toHaveLength(0)

    await user.click(screen.getByRole('button', { name: 'Pay' }))
    await waitFor(() => expect(onBought).toHaveBeenCalledOnce())
    expect(calls).toEqual([
      {
        method: 'POST',
        url: '/api/user/voice-package/teams',
        body: { size: 2, expected_share_quota: 4_500_000 },
      },
    ])
  })
})

describe('voice team card', () => {
  it('shows the invite link and lets the leader pay the rest', async () => {
    const calls = mockApi({
      'POST /api/user/voice-package/teams/7/solo': team({
        status: 'active',
      }),
    })
    const onChanged = vi.fn()
    const user = userEvent.setup()
    render(
      withQueryClient(
        <VoiceTeamCard
          team={team()}
          soloQuota={9_000_000}
          onChanged={onChanged}
        />
      )
    )

    expect(screen.getByRole('textbox', { name: 'Invite link' })).toHaveValue(
      `${window.location.origin}/voice-studio/package/join/abc123`
    )
    expect(
      screen.getByRole('button', { name: 'Copy invite link' })
    ).toBeInTheDocument()
    expect(screen.getByText('Waiting for a friend')).toBeInTheDocument()

    await user.click(
      screen.getByRole('button', { name: 'Pay the rest and start now' })
    )
    expect(await screen.findByRole('alertdialog')).toHaveTextContent(
      formatQuota(4_500_000)
    )
    await user.click(screen.getByRole('button', { name: 'Pay and start' }))
    await waitFor(() => expect(onChanged).toHaveBeenCalledOnce())
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      'POST /api/user/voice-package/teams/7/solo',
    ])
  })

  it('hides the upgrade from members who did not start the team', () => {
    mockApi({})
    render(
      withQueryClient(
        <VoiceTeamCard
          team={team({ is_leader: false })}
          soloQuota={9_000_000}
          onChanged={vi.fn()}
        />
      )
    )

    expect(
      screen.queryByRole('button', { name: 'Pay the rest and start now' })
    ).not.toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Invite link' })).toBeVisible()
  })

  it('saves the member’s own ElevenLabs address for the workspace invite', async () => {
    const calls = mockApi({
      'POST /api/user/voice-package/teams/7/invite': team({
        invite: {
          email: 'member@example.com',
          status: 'waiting',
          sent_at: 0,
        },
      }),
    })
    const onChanged = vi.fn()
    const user = userEvent.setup()
    render(
      withQueryClient(<VoiceTeamCard team={team()} onChanged={onChanged} />)
    )

    await user.type(
      screen.getByRole('textbox', { name: 'ElevenLabs account email' }),
      'member@example.com'
    )
    await user.click(screen.getByRole('button', { name: 'Invite my account' }))

    await waitFor(() => expect(onChanged).toHaveBeenCalledOnce())
    expect(calls).toEqual([
      {
        method: 'POST',
        url: '/api/user/voice-package/teams/7/invite',
        body: { email: 'member@example.com' },
      },
    ])
  })

  it('shows activation progress and lets the leader cancel before activation', async () => {
    const calls = mockApi({
      'POST /api/user/voice-package/teams/7/cancel': team({
        status: 'refunded',
        refunded: true,
        can_cancel: false,
      }),
    })
    const onChanged = vi.fn()
    const user = userEvent.setup()
    render(
      withQueryClient(
        <VoiceTeamCard
          team={team({
            status: 'provisioning',
            dedicated: false,
            can_cancel: true,
          })}
          onChanged={onChanged}
        />
      )
    )

    expect(
      screen.getByText(
        'Payment received. Your dedicated ElevenLabs account is being prepared; the paid period starts when it is ready.'
      )
    ).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Cancel and refund' }))
    const dialog = await screen.findByRole('alertdialog')
    await user.click(
      within(dialog).getByRole('button', { name: 'Cancel and refund' })
    )
    await waitFor(() => expect(onChanged).toHaveBeenCalledOnce())
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      'POST /api/user/voice-package/teams/7/cancel',
    ])
  })

  it('opens renewal with the quoted share and shows a paid queued period', async () => {
    const calls = mockApi({
      'POST /api/user/voice-package/teams/7/renew': team({
        status: 'queued',
        previous_team_id: 6,
        next_start_time: 1_800_086_400,
      }),
    })
    const onChanged = vi.fn()
    const user = userEvent.setup()
    render(
      withQueryClient(
        <VoiceTeamCard
          team={team({
            status: 'active',
            dedicated: false,
            can_renew: true,
            renewal_quote: {
              share_money: 34.5,
              share_quota: 4_500_000,
              clone_slots: 12,
              chars: 60_000,
              quote_version: 'quote-1',
            },
          })}
          onChanged={onChanged}
        />
      )
    )

    await user.click(screen.getByRole('button', { name: 'Renew this package' }))
    const dialog = await screen.findByRole('alertdialog')
    await user.click(
      within(dialog).getByRole('button', { name: 'Pay and open renewal' })
    )
    await waitFor(() => expect(onChanged).toHaveBeenCalledOnce())
    expect(calls).toEqual([
      {
        method: 'POST',
        url: '/api/user/voice-package/teams/7/renew',
        body: {
          expected_share_quota: 4_500_000,
          expected_quote_version: 'quote-1',
        },
      },
    ])
  })

  it('shows the invitation state of the package workspace', () => {
    mockApi({})
    const { rerender } = render(
      withQueryClient(
        <VoiceTeamCard
          team={team({
            invite: {
              email: 'member@example.com',
              status: 'waiting',
              sent_at: 0,
            },
          })}
          onChanged={vi.fn()}
        />
      )
    )
    expect(
      screen.getByText(
        'Saved. The invitation goes out as soon as your package has its own workspace.'
      )
    ).toBeVisible()
    expect(
      screen.getByRole('textbox', { name: 'ElevenLabs account email' })
    ).toBeDisabled()
    expect(
      screen.getByText(
        'The invitation address cannot be changed after submission. Contact support if you entered it incorrectly.'
      )
    ).toBeVisible()

    rerender(
      withQueryClient(
        <VoiceTeamCard
          team={team({
            invite: {
              email: 'member@example.com',
              status: 'joined',
              sent_at: 1_800_000_100,
            },
          })}
          onChanged={vi.fn()}
        />
      )
    )
    expect(
      screen.getByText('member@example.com is already in the workspace.')
    ).toBeVisible()

    rerender(
      withQueryClient(
        <VoiceTeamCard
          team={team({
            invite: {
              email: 'member@example.com',
              status: 'failed',
              sent_at: 0,
              error: 'package_account_not_ready',
            },
          })}
          onChanged={vi.fn()}
        />
      )
    )
    expect(
      screen.getByText(
        'Your package workspace is not ready yet. Try again in a few minutes.'
      )
    ).toBeVisible()
  })
})

describe('voice package API keys', () => {
  it('creates a key once, shows the package endpoint, and revokes it', async () => {
    const calls = mockApi({
      'GET /api/user/voice-package/keys': {
        keys: [
          {
            id: 4,
            name: 'client',
            key_prefix: 'vpk_abcd1234',
            created_at: 1_800_000_000,
            last_used_at: 0,
          },
        ],
        base_url: 'https://11labs.fans/v1/voice-package',
        speech_url: 'https://11labs.fans/v1/voice-package/audio/speech',
        chars_limit: 60_000,
        chars_used: 1_000,
        period_end: 1_800_086_400,
      },
      'POST /api/user/voice-package/keys': {
        key: 'vpk_abcdefghijklmnopqrstuvwxyz',
        keys: [],
        base_url: 'https://11labs.fans/v1/voice-package',
        speech_url: 'https://11labs.fans/v1/voice-package/audio/speech',
        chars_limit: 60_000,
        chars_used: 1_000,
        period_end: 1_800_086_400,
      },
      'DELETE /api/user/voice-package/keys/4': { revoked: true },
    })
    const user = userEvent.setup()
    render(withQueryClient(<VoicePackageKeysCard />))

    expect(
      await screen.findByRole('textbox', { name: 'Speech endpoint' })
    ).toHaveValue('https://11labs.fans/v1/voice-package/audio/speech')
    expect(screen.getByText('client')).toBeInTheDocument()

    await user.type(
      screen.getByRole('textbox', { name: 'Key name' }),
      'new app'
    )
    await user.click(screen.getByRole('button', { name: 'Create key' }))

    expect(
      await screen.findByRole('textbox', { name: 'New package API key' })
    ).toHaveValue('vpk_abcdefghijklmnopqrstuvwxyz')
    expect(calls).toContainEqual({
      method: 'POST',
      url: '/api/user/voice-package/keys',
      body: { name: 'new app' },
    })

    await user.click(screen.getByRole('button', { name: 'Revoke' }))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Revoke' }))

    await waitFor(() =>
      expect(calls).toContainEqual({
        method: 'DELETE',
        url: '/api/user/voice-package/keys/4',
        body: undefined,
      })
    )
  })
})

describe('voice team join page', () => {
  it('joins after confirming and returns to the package page', async () => {
    const calls = mockApi({
      'GET /api/user/voice-package/join/abc123': invite(),
      'POST /api/user/voice-package/join/abc123': team({
        status: 'active',
        is_leader: false,
      }),
    })
    const user = userEvent.setup()
    const router = await renderJoinPage('abc123')

    expect(
      await screen.findByText('Lin invited you to share a voice package')
    ).toBeInTheDocument()
    await user.click(
      screen.getByRole('button', { name: 'Join and pay my share' })
    )
    expect(await screen.findByRole('alertdialog')).toHaveTextContent(
      formatQuota(4_500_000)
    )
    await user.click(screen.getByRole('button', { name: 'Pay' }))

    await waitFor(() =>
      expect(router.state.location.pathname).toBe('/voice-studio/package')
    )
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1)
  })

  it('tells a member who already joined instead of asking them to pay', async () => {
    mockApi({
      'GET /api/user/voice-package/join/abc123': invite({
        joined: true,
        members: [
          member(),
          member({ name: 'Mei', is_leader: false, is_self: true }),
        ],
      }),
    })
    await renderJoinPage('abc123')

    expect(
      await screen.findByText('You are already in this team')
    ).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Join and pay my share' })
    ).not.toBeInTheDocument()
  })

  it('closes a team that has started', async () => {
    mockApi({
      'GET /api/user/voice-package/join/abc123': invite({
        status: 'active',
      }),
    })
    await renderJoinPage('abc123')

    expect(
      await screen.findByText('This team is no longer taking members')
    ).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: 'Join and pay my share' })
    ).not.toBeInTheDocument()
  })

  it('explains an invite link that does not exist', async () => {
    mockApi({})
    await renderJoinPage('missing')

    expect(
      await screen.findByText('This invite link is not valid')
    ).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'See voice packages' })
    ).toHaveAttribute('href', '/voice-studio/package')
  })
})
