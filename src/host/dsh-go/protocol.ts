// The optional bridge is installed in the DSH profile, independently of this package.
export interface Scope { sessionId?: string }
export interface Caps { locale: string; components?: string[] }
export type Model = Record<string, unknown>
export type Data = (scope: Scope, emit: (value: Model | null) => void, caps: Caps) => () => void
export type Action = (scope: Scope, event: { action?: string; value?: unknown; locale: string }) => unknown
export interface Panel {
  view: (scope: Scope, caps: Caps) => Model | Promise<Model>
  data: Data
  actions?: Record<string, Action>
}
export interface Bridge {
  panel(id: string, def: Panel): () => void
  strip(id: string, data: Data): () => void
  on(id: string, fn: Action): () => void
  refresh(id: string, scope?: Scope): void
}
declare module '@deepseek-ai/cordis' {
  interface Context { dshGo: Bridge }
}
export const bind = (key: string) => ({ $: 'data.' + key })
export const words = (locale: string) => (zh: string, en: string) => /^en\b/i.test(locale) ? en : zh
export const clip = (value: string, limit: number) => Array.from(value).slice(0, limit).join('')
export const info = (text: unknown) => ({ type: 'text', text })
