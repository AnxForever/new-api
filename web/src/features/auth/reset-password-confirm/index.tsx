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
import { zodResolver } from '@hookform/resolvers/zod'
import { useQueryClient } from '@tanstack/react-query'
import {
  Link,
  useLocation,
  useNavigate,
  useRouter,
} from '@tanstack/react-router'
import { useEffect, useState } from 'react'
import { useForm, useWatch } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import type { z } from 'zod'

import { PasswordInput } from '@/components/password-input'
import {
  PasswordConfirmationStatus,
  PasswordStrength,
} from '@/components/password-strength'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { resetPassword } from '@/features/auth/api'
import { resetPasswordFormSchema } from '@/features/auth/constants'
import { clearAuthenticatedClientState } from '@/lib/auth-session'
import { AuthOperationError } from '@/lib/secure-verification'
import {
  getServerErrorMessage,
  requireServerSuccess,
} from '@/lib/server-error-message'
import { statusQueryOptions } from '@/lib/status-query'

import { AuthLayout } from '../auth-layout'

declare module '@tanstack/history' {
  interface HistoryState {
    resetEmail?: string
  }
}

type ResetPasswordFormValues = z.infer<typeof resetPasswordFormSchema>

function readPasswordResetLink(href: string) {
  const url = new URL(href, window.location.origin)
  const fragment = new URLSearchParams(url.hash.slice(1))
  // Old mail left literal plus signs in email parameters. New mail encodes them.
  const query = new URLSearchParams(url.search.replaceAll('+', '%2B'))
  const params =
    fragment.has('email') || fragment.has('token') ? fragment : query
  const emails = params.getAll('email')
  const tokens = params.getAll('token')
  const credentials =
    emails.length === 1 && tokens.length === 1 && emails[0] && tokens[0]
      ? { email: emails[0], token: tokens[0] }
      : null
  const hasCredentials = [fragment, query].some(
    (source) => source.has('email') || source.has('token')
  )
  return { href, cleanHref: hasCredentials ? url.pathname : href, credentials }
}

export function ResetPasswordConfirm() {
  const { t } = useTranslation()
  const navigate = useNavigate()
  const { history } = useRouter()
  const href = useLocation({ select: (location) => location.href })
  const [resetLink] = useState(() => readPasswordResetLink(href))
  const queryClient = useQueryClient()
  const form = useForm<ResetPasswordFormValues>({
    resolver: zodResolver(resetPasswordFormSchema),
    defaultValues: { password: '', confirmPassword: '' },
  })
  const password = useWatch({ control: form.control, name: 'password' })
  const confirmation = useWatch({
    control: form.control,
    name: 'confirmPassword',
  })
  const credentials = resetLink.credentials
  const { errors, isSubmitting } = form.formState

  useEffect(() => {
    if (href === resetLink.href && href !== resetLink.cleanHref) {
      history.replace(resetLink.cleanHref, history.location.state)
    }
  }, [history, href, resetLink.cleanHref, resetLink.href])

  async function onSubmit(values: ResetPasswordFormValues) {
    if (!credentials) return
    const failureMessage = t('Failed to reset password')

    try {
      const status = await queryClient.fetchQuery({
        ...statusQueryOptions,
        staleTime: 0,
      })
      if (!status) throw new AuthOperationError(failureMessage)
      requireServerSuccess(
        await resetPassword(
          { ...credentials, password: values.password },
          status.password_login_encryption_enabled === true,
          failureMessage
        )
      )
    } catch (error) {
      const message = getServerErrorMessage(
        AuthOperationError.from(error, failureMessage),
        failureMessage
      )
      form.setError('root', { message })
      return
    }

    form.reset()
    clearAuthenticatedClientState(queryClient)
    toast.success(t('auth.resetPasswordConfirm.success'))
    await navigate({
      to: '/sign-in',
      replace: true,
      state: { resetEmail: credentials.email },
    })
  }

  return (
    <AuthLayout>
      <div className='w-full space-y-5'>
        <div className='space-y-2'>
          <h2 className='text-center text-2xl font-semibold tracking-tight sm:text-left'>
            {t('Reset password')}
          </h2>
          {credentials && (
            <p className='text-muted-foreground text-sm'>
              {t('auth.resetPasswordConfirm.description')}
            </p>
          )}
        </div>

        {credentials ? (
          <Form {...form}>
            <form onSubmit={form.handleSubmit(onSubmit)} className='grid gap-4'>
              <div className='grid gap-2'>
                <Label htmlFor='reset-email'>{t('Email')}</Label>
                <Input
                  id='reset-email'
                  name='username'
                  type='email'
                  autoComplete='username'
                  value={credentials.email}
                  readOnly
                />
              </div>
              <FormField
                control={form.control}
                name='password'
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>{t('New password')}</FormLabel>
                    <FormControl describedBy='reset-password-strength'>
                      <PasswordInput autoComplete='new-password' {...field} />
                    </FormControl>
                    <PasswordStrength
                      id='reset-password-strength'
                      value={password}
                    />
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                control={form.control}
                name='confirmPassword'
                render={({ field, fieldState }) => (
                  <FormItem>
                    <FormLabel>{t('Confirm password')}</FormLabel>
                    <FormControl describedBy='reset-password-confirmation'>
                      <PasswordInput autoComplete='new-password' {...field} />
                    </FormControl>
                    <PasswordConfirmationStatus
                      id='reset-password-confirmation'
                      password={password}
                      confirmation={confirmation}
                      hasFieldError={Boolean(fieldState.error)}
                    />
                    <FormMessage />
                  </FormItem>
                )}
              />
              {errors.root?.message && (
                <Alert variant='destructive'>
                  <AlertDescription>{errors.root.message}</AlertDescription>
                </Alert>
              )}
              <Button type='submit' disabled={isSubmitting}>
                {t('Reset password')}
              </Button>
            </form>
          </Form>
        ) : (
          <Alert variant='destructive'>
            <AlertDescription>
              {t('Invalid reset link, please request a new password reset.')}
            </AlertDescription>
          </Alert>
        )}

        <div className='flex flex-wrap justify-between gap-2 text-sm'>
          <Link
            to='/forgot-password'
            replace
            className='text-primary font-medium underline underline-offset-4'
          >
            {t('Request a new reset link')}
          </Link>
          <Link
            to='/sign-in'
            replace
            className='text-muted-foreground underline underline-offset-4'
          >
            {t('Back to login')}
          </Link>
        </div>
      </div>
    </AuthLayout>
  )
}
