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
import userEvent from '@testing-library/user-event'
import { createInstance } from 'i18next'
import { I18nextProvider, initReactI18next } from 'react-i18next'
import { beforeAll, expect, test } from 'vitest'

import { Main } from '@/components/layout/components/main'
import { SkipToMain } from '@/components/skip-to-main'
import en from '@/i18n/locales/en.json'

const i18n = createInstance()

beforeAll(async () => {
  await i18n.use(initReactI18next).init({
    lng: 'en',
    fallbackLng: false,
    nsSeparator: false,
    resources: { en },
    interpolation: { escapeValue: false },
  })
})

test('moves keyboard focus to the main landmark when skipping navigation', async () => {
  const user = userEvent.setup()
  render(
    <I18nextProvider i18n={i18n}>
      <SkipToMain />
      <Main>
        <button type='button'>Content action</button>
      </Main>
    </I18nextProvider>
  )

  const skip = screen.getByRole('link', { name: 'Skip to Main' })
  const main = screen.getByRole('main')
  expect(skip).toHaveAttribute('href', '#content')
  expect(main).toHaveAttribute('id', 'content')
  expect(main).toHaveAttribute('tabindex', '-1')

  await user.click(skip)

  expect(main).toHaveFocus()
})
