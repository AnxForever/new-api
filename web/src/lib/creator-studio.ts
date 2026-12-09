export const isCreatorStudio =
  import.meta.env.VITE_ANX_CREATOR_STUDIO === 'true'

export const creatorStudioName = 'Anx Studio'

declare module '@tanstack/history' {
  interface HistoryState {
    creatorVoiceId?: string
    creatorSpeechDraft?: string
  }
}
