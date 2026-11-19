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

export const MAX_DIALOGUE_CHARS = 2000
export const MAX_DIALOGUE_TURNS = 64
export const MAX_DIALOGUE_VOICES = 10

export interface DialogueLine {
  key: string
  speaker: string
  text: string
}

/**
 * Split the script into turns. A line without a `Name:` prefix continues the
 * previous speaker, matching the site's dialogue tools.
 */
export function parseDialogueLines(script: string): DialogueLine[] {
  const lines: DialogueLine[] = []
  let active = ''
  const push = (speaker: string, text: string) => {
    const trimmed = text.trim()
    if (!trimmed) return
    lines.push({ key: `${lines.length}`, speaker, text: trimmed })
  }
  for (const raw of script.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    const turn = line.match(/^([^:\r\n]{1,40})[:：]\s*(.*)$/)
    if (turn) {
      active = turn[1].trim()
      push(active, turn[2])
      continue
    }
    if (active) push(active, line)
  }
  return lines
}

export type DialogueLimit = 'chars' | 'turns' | 'voices'

export type DialogueStats = {
  lines: DialogueLine[]
  speakers: string[]
  totalChars: number
  overLimit: DialogueLimit | null
}

export function dialogueStats(script: string): DialogueStats {
  const lines = parseDialogueLines(script)
  const speakers = [...new Set(lines.map((line) => line.speaker))]
  const totalChars = lines.reduce((sum, line) => sum + [...line.text].length, 0)
  let overLimit: DialogueLimit | null = null
  if (totalChars > MAX_DIALOGUE_CHARS) overLimit = 'chars'
  else if (lines.length > MAX_DIALOGUE_TURNS) overLimit = 'turns'
  else if (speakers.length > MAX_DIALOGUE_VOICES) overLimit = 'voices'
  return { lines, speakers, totalChars, overLimit }
}
