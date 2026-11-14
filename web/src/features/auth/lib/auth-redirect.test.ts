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
import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import {
  useAuthStore,
  type AuthBundle,
  type AuthUser,
} from '@/stores/auth-store'

import { useAuthRedirect } from '../hooks/use-auth-redirect'
import { getSavedLanguage, sanitizeAuthRedirect } from './auth-redirect'

const { navigate } = vi.hoisted(() => ({ navigate: vi.fn() }))
vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-router')>()),
  useNavigate: () => navigate,
}))

const origin = 'https://dashboard.example.com'

describe('authentication redirect validation', () => {
  test('preserves safe internal paths, search parameters, and fragments', () => {
    expect(sanitizeAuthRedirect('/console?tab=usage#recent', origin)).toBe(
      '/console?tab=usage#recent'
    )
    expect(
      sanitizeAuthRedirect(
        'https://dashboard.example.com/dashboard?tab=quota#daily',
        origin
      )
    ).toBe('/dashboard?tab=quota#daily')
  })

  test('rejects external and ambiguously parsed redirect targets', () => {
    const unsafeTargets: unknown[] = [
      undefined,
      '',
      'dashboard',
      '//attacker.example/path',
      'https://attacker.example/path',
      'javascript:alert(1)',
      '/\\attacker.example/path',
      'https:\\attacker.example/path',
    ]

    for (const target of unsafeTargets) {
      expect(sanitizeAuthRedirect(target, origin)).toBe(null)
    }
  })

  test('rejects invalid or non-HTTP application origins', () => {
    expect(sanitizeAuthRedirect('/dashboard', 'not-an-origin')).toBe(null)
    expect(sanitizeAuthRedirect('/dashboard', 'file:///tmp/app')).toBe(null)
  })
})

describe('saved authentication language', () => {
  const user: AuthUser = { id: 1, username: 'user', role: 1 }

  test('prefers the explicit user language', () => {
    expect(
      getSavedLanguage({
        ...user,
        language: 'ja',
        setting: { language: 'fr' },
      })
    ).toBe('ja')
  })

  test('reads object and JSON string settings', () => {
    expect(getSavedLanguage({ ...user, setting: { language: 'fr' } })).toBe(
      'fr'
    )
    expect(getSavedLanguage({ ...user, setting: '{"language":"ru"}' })).toBe(
      'ru'
    )
  })

  test('ignores malformed and non-string setting languages', () => {
    expect(getSavedLanguage({ ...user, setting: '{' })).toBe(undefined)
    expect(getSavedLanguage({ ...user, setting: { language: 123 } })).toBe(
      undefined
    )
  })
})

describe('authentication goal navigation', () => {
  const bundle: AuthBundle = {
    access_token: 'local-test-access',
    token_type: 'Bearer',
    access_expires_at: 9999999999,
    user: { id: 9, username: 'local-customer', role: 1 },
    session: {
      sid: 'local-test-session',
      current: true,
      login_method: 'password',
      ip: '',
      user_agent: '',
      created_at: 1,
      last_active_at: 1,
      expires_at: 9999999999,
    },
  }
  beforeEach(() => {
    useAuthStore.getState().auth.reset('complete')
    navigate.mockReset()
  })
  afterEach(() => {
    useAuthStore.getState().auth.reset('idle')
  })

  test.each([
    ['/studio/?from=home#prompt', true],
    ['/studio?from=home', true],
    ['/docs/#client', true],
    ['/voices?source=home', true],
    ['/voice-studio?from=home#start', false],
    ['/keys', false],
    ['/studio-other', false],
  ])(
    'chooses full-document navigation only for a known static path: %s',
    async (target, reloadDocument) => {
      const { result } = renderHook(() => useAuthRedirect())
      await act(async () => {
        await result.current.handleLoginSuccess(bundle, target)
      })
      const expected = {
        href: target,
        replace: true,
        ...(reloadDocument ? { reloadDocument: true } : {}),
      }
      expect(navigate).toHaveBeenCalledWith(expected)
    }
  )

  test.each([
    'https://attacker.example/collect',
    '//attacker.example/collect',
    'javascript:alert(1)',
    '/\\attacker.example/collect',
  ])(
    'rejects an unsafe target before selecting a navigation strategy: %s',
    async (target) => {
      const { result } = renderHook(() => useAuthRedirect())
      await act(async () => {
        await result.current.handleLoginSuccess(bundle, target)
      })
      expect(navigate).toHaveBeenCalledWith({
        href: '/dashboard',
        replace: true,
      })
    }
  )

  test('keeps a validated goal when registration sends the user back to sign in', () => {
    const { result } = renderHook(() => useAuthRedirect())
    act(() => result.current.redirectToLogin('/voice-studio?from=home#start'))
    expect(navigate).toHaveBeenCalledWith({
      to: '/sign-in',
      search: { redirect: '/voice-studio?from=home#start' },
      replace: true,
    })
  })
})
