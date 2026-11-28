import { createContext } from 'react'
import type { SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionTarget, Ui } from '../ui.js'

type Entry = { ref: SessionReference; address: string; users: number; ready: boolean }

function hasAttachments({ ref }: Entry) {
  try {
    const ctx = ref.binding.ctx
    return !!ctx.get('conversation')?.input?.for(ctx)?.state.getSnapshot().attachmentIds.length
  } catch {
    // Older hosts may not expose an input facade for this session.
    return false
  }
}

// Only writable chat panes participate. A seat reset or fresh training replaces the owner's generation.
export class WorkspaceSessions {
  private entries = new Map<string, Entry>()

  isReady(owner: string, sessionId: string) {
    const entry = this.entries.get(owner)
    return entry?.ready && entry.ref.sessionId === sessionId
  }

  acquire(owner: string, target: SessionTarget, retain: Ui['retain']) {
    const address = typeof target === 'string' ? target : JSON.stringify([target.parentSessionId, target.childSessionId, target.mode])
    let entry = this.entries.get(owner)
    if (entry && entry.address !== address) {
      this.forget(owner)
      entry = undefined
    }
    if (entry && !entry.users) {
      // The host can retire a generation while its pane is hidden.
      try {
        void entry.ref.binding
      } catch {
        this.forget(owner)
        entry = undefined
      }
    }
    if (!entry) {
      const ref = retain(target)
      const acquired = { ref, address, users: 0, ready: false }
      void ref.ready.then(() => { acquired.ready = true }, () => {
        if (this.entries.get(owner) === acquired) this.forget(owner)
      })
      entry = acquired
    }
    this.entries.delete(owner)
    this.entries.set(owner, entry)
    entry.users++
    this.trim()
    return {
      reference: entry.ref,
      ready: entry.ready,
      release: () => {
        entry.users--
        if (!entry.users && this.entries.get(owner) !== entry) entry.ref.release()
        else this.trim()
      },
    }
  }

  forget(owner: string, sessionId?: string) {
    const entry = this.entries.get(owner)
    if (!entry || (sessionId !== undefined && entry.ref.sessionId !== sessionId)) return
    this.entries.delete(owner)
    if (!entry.users) entry.ref.release()
  }

  clear() {
    for (const owner of this.entries.keys()) this.forget(owner)
  }

  private trim() {
    while (this.entries.size > 8) {
      const idle = [...this.entries].filter(([, entry]) => !entry.users)
      const victim = idle.find(([, entry]) => !hasAttachments(entry)) ?? idle[0]
      if (!victim) return // All visible panes keep their own references.
      this.forget(victim[0])
    }
  }
}

export const SessionCache = createContext<WorkspaceSessions | null>(null)
