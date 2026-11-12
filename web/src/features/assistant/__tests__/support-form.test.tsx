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
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useAuthStore } from '@/stores/auth-store'

import {
  AssistantRequestError,
  submitAssistantFeedback,
  submitAssistantSupportTicket,
} from '../api'
import { AssistantSupportForm } from '../components/assistant-support-form'

function imageFile(name: string, size = 16, type = 'image/png'): File {
  return new File([new Uint8Array(size)], name, { type })
}

function fileInput(container: HTMLElement): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>('input[type=file]')
  if (!input) throw new Error('The screenshot input is missing')
  return input
}

const source = {
  id: 'studio-guide',
  title: 'Studio guide',
  revision: 2,
  reviewed_at: '2026-11-10T08:00:00Z',
}

describe('assistant support form', () => {
  it('prefills the question and sends the documented multipart fields', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn(async (_formData: FormData) => undefined)
    const { container } = render(
      <AssistantSupportForm
        defaultQuestion='How do I clone my voice?'
        answer='Open Voice Studio.'
        sources={[source]}
        onSubmit={onSubmit}
      />
    )
    expect(screen.getByLabelText('Describe your question')).toHaveValue(
      'How do I clone my voice?'
    )

    fireEvent.change(fileInput(container), {
      target: { files: [imageFile('shot.png')] },
    })
    expect(await screen.findByAltText('Screenshot preview')).toBeVisible()

    await user.click(screen.getByRole('button', { name: 'Send to support' }))

    expect(onSubmit).toHaveBeenCalledTimes(1)
    const formData = onSubmit.mock.calls[0][0] as FormData
    expect(formData.get('question')).toBe('How do I clone my voice?')
    expect(formData.get('answer')).toBe('Open Voice Studio.')
    expect(JSON.parse(String(formData.get('sources')))).toEqual([
      { id: 'studio-guide', title: 'Studio guide' },
    ])
    const images = formData.getAll('images')
    expect(images).toHaveLength(1)
    expect((images[0] as File).name).toBe('shot.png')
    expect(
      await screen.findByText(
        'Sent to a human. The site owner will see your question.'
      )
    ).toBeVisible()
  })

  it('rejects a fourth screenshot before submitting', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn(async (_formData: FormData) => undefined)
    const { container } = render(
      <AssistantSupportForm defaultQuestion='Need help' onSubmit={onSubmit} />
    )

    fireEvent.change(fileInput(container), {
      target: {
        files: [
          imageFile('one.png'),
          imageFile('two.png'),
          imageFile('three.png'),
          imageFile('four.png'),
        ],
      },
    })
    expect(
      await screen.findByText('You can attach up to 3 screenshots.')
    ).toBeVisible()
    expect(screen.getAllByAltText('Screenshot preview')).toHaveLength(3)

    await user.click(screen.getByRole('button', { name: 'Send to support' }))
    const formData = onSubmit.mock.calls[0][0] as FormData
    expect(formData.getAll('images')).toHaveLength(3)
  })

  it.each([
    {
      file: imageFile('huge.png', 5 * 1024 * 1024 + 1),
      message: 'Each screenshot must be under 5 MB.',
    },
    {
      file: imageFile('notes.gif', 16, 'image/gif'),
      message: 'Only PNG, JPEG or WebP screenshots are supported.',
    },
  ])('rejects an unusable screenshot: $message', async ({ file, message }) => {
    const onSubmit = vi.fn(async (_formData: FormData) => undefined)
    const { container } = render(
      <AssistantSupportForm defaultQuestion='Need help' onSubmit={onSubmit} />
    )

    fireEvent.change(fileInput(container), { target: { files: [file] } })

    expect(await screen.findByText(message)).toBeVisible()
    expect(screen.queryByAltText('Screenshot preview')).not.toBeInTheDocument()
    await userEvent.click(
      screen.getByRole('button', { name: 'Send to support' })
    )
    expect(onSubmit).toHaveBeenCalledTimes(1)
    expect(
      (onSubmit.mock.calls[0][0] as FormData).getAll('images')
    ).toHaveLength(0)
  })

  it('shows the failure inline and keeps the form open', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn(async () => {
      throw new AssistantRequestError('support_limit_reached')
    })
    render(
      <AssistantSupportForm
        defaultQuestion='Still broken'
        onSubmit={onSubmit}
      />
    )

    await user.click(screen.getByRole('button', { name: 'Send to support' }))

    expect(
      await screen.findByText('Daily support request limit reached')
    ).toBeVisible()
    expect(screen.getByLabelText('Describe your question')).toHaveValue(
      'Still broken'
    )
    expect(
      screen.getByRole('button', { name: 'Send to support' })
    ).toBeEnabled()
  })

  it('requires a question before sending', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn(async (_formData: FormData) => undefined)
    render(<AssistantSupportForm defaultQuestion='  ' onSubmit={onSubmit} />)

    expect(
      screen.getByRole('button', { name: 'Send to support' })
    ).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Send to support' }))
    expect(onSubmit).not.toHaveBeenCalled()
  })
})

describe('assistant support ticket transport', () => {
  beforeEach(() => {
    useAuthStore.setState(useAuthStore.getInitialState(), true)
    const now = Math.floor(Date.now() / 1000)
    useAuthStore.getState().auth.setBundle({
      access_token: 'test-access-token',
      token_type: 'Bearer',
      access_expires_at: now + 3600,
      user: { id: 1, username: 'alice', role: 1 },
      session: {
        sid: 'session-1',
        current: true,
        login_method: 'password',
        ip: '127.0.0.1',
        user_agent: 'UI test',
        created_at: now,
        last_active_at: now,
        expires_at: now + 3600,
      },
    })
  })

  afterEach(() => {
    useAuthStore.setState(useAuthStore.getInitialState(), true)
    vi.unstubAllGlobals()
  })

  it('posts the FormData as multipart and reads ticket data', async () => {
    const formData = new FormData()
    formData.append('question', 'Need help')
    formData.append('images', imageFile('shot.png'), 'shot.png')
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            success: true,
            data: {
              ticket_id: 'ticket-9',
              deduped: false,
              cooldown_until: 1_900_000_000,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
    )
    vi.stubGlobal('fetch', fetchMock)

    await expect(submitAssistantSupportTicket(formData)).resolves.toEqual({
      ticketId: 'ticket-9',
      deduped: false,
      cooldownUntil: 1_900_000_000,
    })
    const [url, options] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ]
    expect(url).toBe('/api/assistant/support/tickets')
    expect(options.method).toBe('POST')
    expect(options.credentials).toBe('include')
    expect(options.body).toBe(formData)
    const headers = options.headers as Record<string, string>
    // A caller-set Content-Type would strip the multipart boundary.
    expect(headers['Content-Type']).toBeUndefined()
    expect(headers.Authorization).toMatch(/^Bearer \S+$/)
  })

  it('posts the feedback verdict as JSON with session credentials', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
    )
    vi.stubGlobal('fetch', fetchMock)

    await submitAssistantFeedback({
      turnId: 'turn-1',
      verdict: 'unsolved',
      question: 'How do I clone my voice?',
      answer: 'Open Voice Studio.',
    })
    const [url, options] = fetchMock.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ]
    expect(url).toBe('/api/assistant/feedback')
    expect(options.method).toBe('POST')
    expect(options.credentials).toBe('include')
    expect(JSON.parse(String(options.body))).toEqual({
      turn_id: 'turn-1',
      verdict: 'unsolved',
      question: 'How do I clone my voice?',
      answer: 'Open Voice Studio.',
    })
  })

  it('maps a rate-limit response to the support error key', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({ success: false, code: 'support_limit_reached' }),
            { status: 429, headers: { 'Content-Type': 'application/json' } }
          )
      )
    )
    await expect(
      submitAssistantSupportTicket(new FormData())
    ).rejects.toMatchObject({
      name: 'AssistantRequestError',
      code: 'support_limit_reached',
      messageKey: 'Daily support request limit reached',
    })
  })
})
