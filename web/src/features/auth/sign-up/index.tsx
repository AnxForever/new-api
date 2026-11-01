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
// 二创：注册页（stylekit 风格头部 + 邀请码）
import { Link } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'

import { useStatus } from '@/hooks/use-status'

import { AuthLayout } from '../auth-layout'
import { TermsFooter } from '../components/terms-footer'
import { SignUpForm } from './components/sign-up-form'

export function SignUp() {
  const { t } = useTranslation()
  const { status } = useStatus()

  return (
    <AuthLayout>
      <div className='mb-5'>
        <div className='mb-4 flex items-center justify-between'>
          <span className='inline-flex items-center gap-2.5'>
            <span className='bg-foreground text-background flex h-8 w-8 items-center justify-center font-serif text-xs font-bold shadow-[4px_4px_0_var(--accent)]'>
              ANX
            </span>
            <span className='text-muted font-mono text-[11px] tracking-[0.22em] uppercase'>
              Anx
            </span>
          </span>
          <span className='text-muted font-mono text-[10px] tracking-[0.18em] uppercase'>
            {status?.register_invitation_code_enabled ? t('Invite only') : t('Sign up')}
          </span>
        </div>
        <h1 className='mb-2 font-serif text-4xl leading-[1.05] md:text-[2.75rem]'>
          {t('Create an account')}
        </h1>
        <p className='text-muted max-w-sm text-sm leading-relaxed'>
          {status?.register_invitation_code_enabled
            ? t('Register with your invitation code to get started')
            : '使用 QQ 邮箱验证后即可注册，无需邀请码。'}
        </p>
        <p className='text-muted mt-3 text-xs leading-relaxed'>
          {t('Already have an account?')}{' '}
          <Link
            to='/sign-in'
            className='hover:text-primary font-medium underline underline-offset-4'
          >
            {t('Sign in')}
          </Link>
          .
        </p>
      </div>

      <SignUpForm />

      <TermsFooter
        variant='sign-up'
        status={status}
        className='mt-5 text-center'
      />
    </AuthLayout>
  )
}
