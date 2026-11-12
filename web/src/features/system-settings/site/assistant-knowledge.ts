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
import { nanoid } from 'nanoid'
import { z } from 'zod'

export const MAX_KNOWLEDGE_ENTRIES = 50
export const KNOWLEDGE_KINDS = [
  'answer',
  'procedure',
  'conditions',
  'troubleshooting',
] as const
export const KNOWLEDGE_SURFACES = [
  'site',
  'third_party',
  'official_account',
] as const
export const KNOWLEDGE_TASKS = [
  'voice_adjust',
  'voice_clone',
  'voice_library',
  'voice_client',
  'voice_troubleshoot',
] as const
export const KNOWLEDGE_PROTOCOLS = ['openai_tts', 'elevenlabs'] as const
export const KNOWLEDGE_VOICE_ORIGINS = [
  'own_clone',
  'site_public_clone',
  'external_shared',
  'preset',
] as const
export const KNOWLEDGE_REQUIRES = [
  'customization_goal',
  'client_protocol',
  'voice_origin',
] as const
const MAX_KNOWLEDGE_BYTES = 256 * 1024
const controlCharacters = /\p{Cc}/u

function containsKnowledgeCredential(text: string): boolean {
  if (/sk-[A-Za-z0-9_-]{16,}|[A-Za-z0-9]{48,}/u.test(text)) return true
  for (const match of text.matchAll(/bearer\s+([A-Za-z0-9._-]{12,})/giu)) {
    if (!['your_api_key', 'your-api-key'].includes(match[1].toLowerCase())) {
      return true
    }
  }
  return false
}

export function validKnowledgeSourceURL(value: string): boolean {
  if (value === '') return true
  if ([...value].length > 500) return false
  let path = value
  for (let depth = 0; depth <= 6; depth += 1) {
    if (
      !path.startsWith('/') ||
      path.startsWith('//') ||
      /[\\?]/u.test(path) ||
      controlCharacters.test(path) ||
      containsKnowledgeCredential(path)
    ) {
      return false
    }
    let decoded: string
    try {
      decoded = decodeURIComponent(path)
    } catch {
      return depth > 0 && !/%[0-9a-f]{2}/iu.test(path)
    }
    if (decoded === path) return true
    path = decoded
  }
  return false
}

const knowledgeScopeSchema = z
  .object({
    surfaces: z
      .array(z.enum(KNOWLEDGE_SURFACES))
      .min(1)
      .refine((values) => new Set(values).size === values.length)
      .optional(),
    tasks: z
      .array(z.enum(KNOWLEDGE_TASKS))
      .min(1)
      .refine((values) => new Set(values).size === values.length)
      .optional(),
    protocols: z
      .array(z.enum(KNOWLEDGE_PROTOCOLS))
      .min(1)
      .refine((values) => new Set(values).size === values.length)
      .optional(),
    voice_origins: z
      .array(z.enum(KNOWLEDGE_VOICE_ORIGINS))
      .min(1)
      .refine((values) => new Set(values).size === values.length)
      .optional(),
  })
  .strict()
  .refine((scope) =>
    Object.values(scope).some((values) => values !== undefined)
  )

export const knowledgeContentSchema = z.object({
  kind: z.enum(KNOWLEDGE_KINDS).optional(),
  scope: knowledgeScopeSchema.optional(),
  requires: z
    .array(z.enum(KNOWLEDGE_REQUIRES))
    .min(1)
    .refine((values) => new Set(values).size === values.length)
    .optional(),
  title: z
    .string()
    .refine(
      (value) =>
        value.trim() !== '' &&
        [...value].length <= 160 &&
        !controlCharacters.test(value),
      'Knowledge title must contain 1 to 160 characters without control characters'
    ),
  content: z
    .string()
    .refine(
      (value) =>
        value.trim() !== '' &&
        [...value].length <= 2000 &&
        !controlCharacters.test(value.replaceAll(/[\r\n\t]/gu, '')),
      'Knowledge content must contain 1 to 2000 characters'
    ),
  source_url: z
    .string()
    .refine(
      validKnowledgeSourceURL,
      'Knowledge sources must use site-relative paths without query parameters'
    )
    .optional(),
  keywords: z
    .array(
      z
        .string()
        .refine(
          (value) =>
            value.trim() !== '' &&
            [...value].length <= 40 &&
            !controlCharacters.test(value),
          'Each keyword must contain 1 to 40 characters without control characters'
        )
    )
    .max(20, 'Use at most 20 keywords')
    .optional(),
})

const knowledgeEntrySchema = knowledgeContentSchema
  .extend({
    id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u),
    revision: z.number().int().min(1).max(2147483647),
    reviewed_at: z.string().max(64).optional(),
    reviewed_hash: z.string().optional(),
  })
  .strict()
  .refine((entry) => {
    if (!entry.reviewed_at && !entry.reviewed_hash) return true
    return Boolean(
      entry.reviewed_at &&
      entry.reviewed_hash &&
      /^[a-f0-9]{64}$/u.test(entry.reviewed_hash) &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(
        entry.reviewed_at
      ) &&
      Number.isFinite(Date.parse(entry.reviewed_at))
    )
  }, 'Assistant knowledge changes require a new review')

export type AssistantKnowledgeEntry = z.infer<typeof knowledgeEntrySchema>
export type KnowledgeContent = z.infer<typeof knowledgeContentSchema>

function knowledgeMetadataFields(entry: KnowledgeContent): string[] {
  const groups = [
    entry.scope?.surfaces ?? [],
    entry.scope?.tasks ?? [],
    entry.scope?.protocols ?? [],
    entry.scope?.voice_origins ?? [],
    entry.requires ?? [],
  ]
  return [
    entry.kind ?? '',
    ...groups.flatMap((values) => [String(values.length), ...values]),
  ]
}

export function parseKnowledgeEntries(raw: string): AssistantKnowledgeEntry[] {
  if (new TextEncoder().encode(raw).byteLength > MAX_KNOWLEDGE_BYTES) {
    throw new Error('Assistant knowledge catalog is too large')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error('Assistant knowledge must be a valid entry list')
  }
  const result = z
    .array(knowledgeEntrySchema)
    .max(MAX_KNOWLEDGE_ENTRIES)
    .safeParse(parsed)
  if (!result.success) {
    throw new Error('Assistant knowledge must be a valid entry list')
  }
  const ids = new Set<string>()
  for (const entry of result.data) {
    if (ids.has(entry.id)) {
      throw new Error('Assistant knowledge entry IDs must be unique')
    }
    ids.add(entry.id)
    const text = [
      entry.id,
      entry.title,
      entry.content,
      entry.source_url ?? '',
      ...(entry.keywords ?? []),
    ].join('\n')
    if (containsKnowledgeCredential(text)) {
      throw new Error('Assistant knowledge must not contain credentials')
    }
  }
  return result.data
}

export function serializeKnowledgeEntries(
  entries: AssistantKnowledgeEntry[]
): string {
  const raw = JSON.stringify(entries, null, 2)
  parseKnowledgeEntries(raw)
  return raw
}

export async function knowledgeReviewHash(
  entry: AssistantKnowledgeEntry
): Promise<string> {
  if (!globalThis.crypto?.subtle) {
    throw new Error(
      'Knowledge review requires HTTPS or a trusted local browser connection'
    )
  }
  const encoder = new TextEncoder()
  const hasMetadata =
    entry.kind !== undefined ||
    entry.scope !== undefined ||
    entry.requires !== undefined
  const fields = [
    hasMetadata ? 'assistant-knowledge-v2' : 'assistant-knowledge-v1',
    entry.id,
    entry.title,
    entry.content,
    entry.source_url ?? '',
    String(entry.revision),
    entry.reviewed_at ?? '',
    ...(hasMetadata ? knowledgeMetadataFields(entry) : []),
    ...(entry.keywords ?? []),
  ]
  const canonical = fields
    .map((field) => `${encoder.encode(field).byteLength}:${field}`)
    .join('')
  const digest = await globalThis.crypto.subtle.digest(
    'SHA-256',
    encoder.encode(canonical)
  )
  return Array.from(new Uint8Array(digest), (value) =>
    value.toString(16).padStart(2, '0')
  ).join('')
}

export async function validateKnowledgeReviews(
  entries: AssistantKnowledgeEntry[]
): Promise<void> {
  for (const entry of entries) {
    if (
      entry.reviewed_hash &&
      entry.reviewed_hash !== (await knowledgeReviewHash(entry))
    ) {
      throw new Error('Assistant knowledge changes require a new review')
    }
  }
}

export async function editKnowledgeEntry(
  original: AssistantKnowledgeEntry | null,
  content: KnowledgeContent,
  approve: boolean
): Promise<AssistantKnowledgeEntry> {
  if (approve && !globalThis.crypto?.subtle) {
    throw new Error(
      'Knowledge review requires HTTPS or a trusted local browser connection'
    )
  }
  const changed =
    original !== null &&
    (original.title !== content.title ||
      original.content !== content.content ||
      (original.source_url ?? '') !== (content.source_url ?? '') ||
      JSON.stringify(original.keywords ?? []) !==
        JSON.stringify(content.keywords ?? []) ||
      JSON.stringify(knowledgeMetadataFields(original)) !==
        JSON.stringify(knowledgeMetadataFields(content)))
  const entry: AssistantKnowledgeEntry = {
    title: content.title,
    content: content.content,
    source_url: content.source_url,
    keywords: content.keywords,
    kind: content.kind,
    scope: content.scope,
    requires: content.requires,
    id: original?.id ?? `kb_${nanoid()}`,
    revision: (original?.revision ?? 1) + (changed ? 1 : 0),
  }
  if (approve && original && !changed) {
    entry.reviewed_at = original.reviewed_at
    entry.reviewed_hash = original.reviewed_hash
  }
  parseKnowledgeEntries(JSON.stringify([entry]))
  if (approve && !entry.reviewed_hash) {
    entry.reviewed_at = new Date().toISOString()
    entry.reviewed_hash = await knowledgeReviewHash(entry)
  }
  return entry
}

export function importPublicFAQs(
  existing: AssistantKnowledgeEntry[],
  raw: unknown
): AssistantKnowledgeEntry[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error('No public FAQ entries are available to import')
  }
  const entries = [...existing]
  for (const item of raw) {
    const faq = z
      .object({ question: z.string(), answer: z.string() })
      .safeParse(item)
    if (!faq.success) {
      throw new Error('Public FAQ entries do not fit the knowledge limits')
    }
    const title = faq.data.question
    const content = faq.data.answer
    if (
      entries.some(
        (entry) => entry.title === title && entry.content === content
      )
    ) {
      continue
    }
    entries.push({ id: `kb_${nanoid()}`, title, content, revision: 1 })
  }
  return parseKnowledgeEntries(JSON.stringify(entries))
}

export function importVoiceHelpDrafts(
  existing: AssistantKnowledgeEntry[],
  raw: unknown
): AssistantKnowledgeEntry[] {
  const drafts = z.array(knowledgeContentSchema.strict()).min(1).safeParse(raw)
  if (!drafts.success) {
    throw new Error('Assistant knowledge must be a valid entry list')
  }
  const entries = [...existing]
  for (const draft of drafts.data) {
    if (
      entries.some(
        (entry) =>
          entry.title === draft.title && entry.content === draft.content
      )
    ) {
      continue
    }
    entries.push({ ...draft, id: `kb_${nanoid()}`, revision: 1 })
  }
  serializeKnowledgeEntries(entries)
  return entries
}

export function knowledgeErrorKey(error: unknown): string {
  const safeMessages = new Set([
    'Assistant knowledge catalog is too large',
    'Assistant knowledge must be a valid entry list',
    'Assistant knowledge entry IDs must be unique',
    'Assistant knowledge must not contain credentials',
    'Assistant knowledge changes require a new review',
    'Knowledge review requires HTTPS or a trusted local browser connection',
    'No public FAQ entries are available to import',
    'Public FAQ entries do not fit the knowledge limits',
    'Knowledge changed while editing. Reopen the entry and try again.',
  ])
  if (error instanceof Error && safeMessages.has(error.message)) {
    return error.message
  }
  return 'Unable to prepare knowledge entry. Please try again.'
}
