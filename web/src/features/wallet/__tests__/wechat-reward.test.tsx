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
import { render, screen } from '@testing-library/react'
import { createInstance } from 'i18next'
import { I18nextProvider, initReactI18next } from 'react-i18next'
import { beforeEach, expect, it } from 'vitest'

import en from '@/i18n/locales/en.json'
import zh from '@/i18n/locales/zh.json'

import { WechatRewardCard } from '../components/wechat-reward-card'

const i18n = createInstance()

beforeEach(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'zh',
    fallbackLng: false,
    nsSeparator: false,
    resources: { en, zh },
    interpolation: { escapeValue: false },
  })
})

function renderCard(userId?: number) {
  return render(
    <I18nextProvider i18n={i18n}>
      <WechatRewardCard userId={userId} />
    </I18nextProvider>
  )
}

it('shows the signed-in user ID with a copy button and the manual-credit steps', () => {
  renderCard(1024)

  expect(screen.getByRole('img', { name: '微信赞赏码' })).toHaveAttribute(
    'src',
    '/wechat-reward.png'
  )
  expect(screen.getByText('1024')).toBeVisible()
  expect(screen.getByRole('button', { name: '复制用户 ID' })).toBeVisible()
  expect(
    screen.getByText('在付款备注里填你的用户 ID（个人资料顶部的数字序号）。', {
      exact: false,
    })
  ).toBeVisible()
  expect(screen.getByText('1061510738')).toBeVisible()
})

it('keeps the QR and steps but drops the ID row for a caller without one', () => {
  renderCard()

  expect(screen.getByRole('img', { name: '微信赞赏码' })).toBeVisible()
  expect(screen.queryByRole('button', { name: '复制用户 ID' })).toBeNull()
  expect(screen.queryByText('你的用户 ID')).toBeNull()
  expect(screen.getByText('站长核对后人工为你添加额度。')).toBeVisible()
})
