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
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { submitAssistantFeedback } from '../api'
import { AssistantFeedback } from '../components/assistant-feedback'
import type { AssistantFeedbackVerdict, AssistantSupportState } from '../types'

vi.mock('../api', () => ({
  submitAssistantFeedback: vi.fn(async () => undefined),
}))

const QUESTION = 'How do I clone my voice?'
const ANSWER = 'Open Voice Studio.'

function FeedbackHost() {
  const [feedback, setFeedback] = useState<
    AssistantFeedbackVerdict | undefined
  >()
  const [support, setSupport] = useState<AssistantSupportState>()

  return (
    <AssistantFeedback
      assistantId='turn-1:assistant'
      question={QUESTION}
      answer={ANSWER}
      feedback={feedback}
      support={support}
      onFeedback={async (_assistantId, verdict) => {
        setFeedback(verdict)
        await submitAssistantFeedback({
          turnId: 'turn-1',
          verdict,
          question: QUESTION,
          answer: ANSWER,
        })
        return true
      }}
      onSubmitSupport={async () => {
        setSupport({ ticketId: 'ticket-1', cooldownUntil: 2_000_000_000 })
      }}
    />
  )
}

describe('assistant answer feedback', () => {
  afterEach(() => {
    Reflect.deleteProperty(navigator, 'clipboard')
  })

  it('marks a solved answer, thanks the user, and keeps the selected verdict', async () => {
    const user = userEvent.setup()
    render(<FeedbackHost />)

    await user.click(screen.getByRole('button', { name: 'Solved' }))

    expect(submitAssistantFeedback).toHaveBeenCalledWith({
      turnId: 'turn-1',
      verdict: 'solved',
      question: QUESTION,
      answer: ANSWER,
    })
    expect(await screen.findByText('Thanks — marked as solved')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Solved' })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    // The thanks line is transient; the verdict stays visible so it can change.
    await waitFor(
      () =>
        expect(
          screen.queryByText('Thanks — marked as solved')
        ).not.toBeInTheDocument(),
      { timeout: 4000 }
    )
    expect(screen.getByRole('button', { name: 'Solved' })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    expect(
      screen.getByRole('button', { name: 'Not solved' })
    ).toBeInTheDocument()
  })

  it('copies the answer and confirms briefly', async () => {
    const user = userEvent.setup()
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })
    render(<FeedbackHost />)

    await user.click(screen.getByRole('button', { name: 'Copy' }))

    expect(writeText).toHaveBeenCalledWith(ANSWER)
    expect(await screen.findByText('Copied')).toBeVisible()
  })

  it('opens the support form for an unsolved answer and can be re-judged', async () => {
    const user = userEvent.setup()
    render(<FeedbackHost />)

    await user.click(screen.getByRole('button', { name: 'Not solved' }))
    expect(submitAssistantFeedback).toHaveBeenLastCalledWith({
      turnId: 'turn-1',
      verdict: 'unsolved',
      question: QUESTION,
      answer: ANSWER,
    })
    const question = screen.getByLabelText('Describe your question')
    expect(question).toHaveValue(QUESTION)

    await user.click(screen.getByRole('button', { name: 'Solved' }))
    expect(submitAssistantFeedback).toHaveBeenLastCalledWith({
      turnId: 'turn-1',
      verdict: 'solved',
      question: QUESTION,
      answer: ANSWER,
    })
    expect(
      screen.queryByLabelText('Describe your question')
    ).not.toBeInTheDocument()
    expect(submitAssistantFeedback).toHaveBeenCalledTimes(2)
  })

  it('replaces the rating row with a handoff card after the ticket succeeds', async () => {
    const user = userEvent.setup()
    render(<FeedbackHost />)

    await user.click(screen.getByRole('button', { name: 'Not solved' }))
    await user.click(screen.getByRole('button', { name: 'Send to support' }))

    expect(await screen.findByText('Transferred to a human')).toBeVisible()
    expect(
      screen.queryByRole('button', { name: 'Not solved' })
    ).not.toBeInTheDocument()
    expect(
      screen.queryByLabelText('Describe your question')
    ).not.toBeInTheDocument()
  })

  it('shows the submitted ticket number and opens its server-backed reply', async () => {
    const user = userEvent.setup()
    const onViewSupport = vi.fn()
    render(
      <AssistantFeedback
        assistantId='turn-1:assistant'
        question={QUESTION}
        answer={ANSWER}
        support={{ ticketId: 'ticket-1', cooldownUntil: 2_000_000_000 }}
        onFeedback={async () => true}
        onSubmitSupport={async () => undefined}
        onViewSupport={onViewSupport}
      />
    )

    expect(screen.getByText(/ticket-1/)).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'View ticket' }))
    expect(onViewSupport).toHaveBeenCalledWith('ticket-1')
  })
})
