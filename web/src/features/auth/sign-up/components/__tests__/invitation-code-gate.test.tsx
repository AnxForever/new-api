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
import { render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, test, vi } from 'vitest'

// 只 mock 组件外部的边界：状态接口、路由跳转、人机校验、OAuth 面板。
// 被测对象仍是 SignUpForm 自身的邀请码显示/校验逻辑。
const statusValue: { register_invitation_code_enabled?: boolean } = {}

vi.mock('@/hooks/use-status', () => ({
  useStatus: () => ({ status: statusValue, isLoading: false, error: null }),
}))
vi.mock('@/features/auth/hooks/use-auth-redirect', () => ({
  useAuthRedirect: () => ({
    redirectToLogin: vi.fn(),
    handleLoginSuccess: vi.fn(),
  }),
}))
vi.mock('@/features/auth/hooks/use-turnstile', () => ({
  useTurnstile: () => ({
    isTurnstileEnabled: false,
    turnstileSiteKey: '',
    turnstileToken: '',
    setTurnstileToken: vi.fn(),
    validateTurnstile: () => true,
  }),
}))
vi.mock('@/features/auth/hooks/use-email-verification', () => ({
  useEmailVerification: () => ({
    isSending: false,
    secondsLeft: 0,
    isActive: false,
    sendCode: vi.fn(),
  }),
}))
vi.mock('@/features/auth/components/oauth-providers', () => ({
  OAuthProviders: () => null,
}))

const i18n = (await import('i18next')).default
const { I18nextProvider, initReactI18next } = await import('react-i18next')
const { SignUpForm } = await import('../sign-up-form')

await i18n.use(initReactI18next).init({
  lng: 'en',
  resources: { en: { translation: { 'Invitation Code': 'Invitation Code' } } },
})

function renderForm() {
  render(
    <I18nextProvider i18n={i18n}>
      <SignUpForm />
    </I18nextProvider>
  )
}

function invitationField(): HTMLElement | null {
  const label = [...document.querySelectorAll<HTMLLabelElement>('label')].find(
    (candidate) => candidate.textContent?.includes('Invitation Code')
  )
  return label ?? null
}

beforeEach(() => {
  delete statusValue.register_invitation_code_enabled
})

describe('sign-up invitation code gate', () => {
  // 这是「邮箱注册被堵死」的回归点：开关关闭时如果仍渲染必填邀请码框，
  // 用户没有可填的码，整条注册流程就走不下去。
  test('hides the invitation code field when the switch is off', async () => {
    statusValue.register_invitation_code_enabled = false
    renderForm()

    await waitFor(() =>
      expect(screen.getByLabelText(/username/i)).toBeInTheDocument()
    )
    expect(invitationField()).toBeNull()
  })

  test('shows the invitation code field when the switch is on', async () => {
    statusValue.register_invitation_code_enabled = true
    renderForm()

    await waitFor(() => expect(invitationField()).not.toBeNull())
  })
})
