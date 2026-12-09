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
export {
  CLONE_ACCENTS,
  CLONE_LANGUAGES,
} from '@/features/playground/lib/voice/clone-options'

export const CLONE_PREVIEW_TEXT: Record<string, string> = {
  Chinese: '你好，这是我的自定义音色试听。',
  English: 'Hello, this is a preview of my cloned voice.',
  Japanese: 'こんにちは、これは私のクローン音声のプレビューです。',
  Korean: '안녕하세요, 제 복제 음성 미리보기입니다.',
  Vietnamese: 'Xin chào, đây là bản xem trước giọng nói của tôi.',
}

/** ElevenLabs guidance: 5s minimum per file and 10s across all samples, so a
 * single uploaded sample needs 10s. 1–2 minutes is the sweet spot, and more
 * than 3 minutes can make the clone worse. */
export const SAMPLE_LIMITS = {
  minSeconds: 10,
  recommendedSeconds: 30,
  maxSeconds: 180,
  maxBytes: 20 * 1024 * 1024,
}
