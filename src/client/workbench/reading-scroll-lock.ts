import { useCallback, useLayoutEffect, useState, type RefObject } from 'react'
import type { SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'

export type ScrollPillState = 'hidden' | 'bottom' | 'new' | 'streaming'

export type SavedReadingAnchor = {
  anchorKey: string | null
  anchorTop: number
  scrollTop: number
  lastSeenEventSeq: number
}

type LockMode = 'initializing' | 'locked' | 'own-send' | 'navigating'

type TrackedAnchor = {
  el: HTMLElement | null
  key: string | null
  top: number
}

type VisualAnchor = {
  el: HTMLElement | null
  fallbackKey: string | null
  offsetTop: number
  straddleRatio: number | null
}

const BOTTOM_THRESHOLD = 24
const SENT_BUBBLE_TOP_MARGIN = 24
const LAST_ITEM_VISIBLE_MIN_PX = 48
const ANCHOR_SHIFT_EPSILON = 1.5
const ANCHOR_COMPENSATION_TOLERANCE = 10
const MAX_SAVED_ANCHORS = 64
const OWN_SEND_TIMEOUT_MS = 15_000
const TURN_NAV_WINDOW_MS = 500
const INITIAL_SETTLE_GRACE_MS = 150

const CONTENT_ROW_SELECTOR =
  '[data-chat-anchor-key]:not([data-chat-flow-kind="turn-process"]):not([data-chat-empty]):not([data-turn-process-hidden]):not([hidden]):not([hidden] *)'

const READING_GESTURE_EVENTS = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const
const SCROLL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '])

const savedAnchors = new Map<string, SavedReadingAnchor>()

export function clearSavedReadingAnchors() {
  savedAnchors.clear()
}

function rememberAnchor(sessionId: string, anchor: SavedReadingAnchor) {
  savedAnchors.delete(sessionId)
  savedAnchors.set(sessionId, anchor)
  while (savedAnchors.size > MAX_SAVED_ANCHORS) {
    const oldest = savedAnchors.keys().next().value
    if (oldest === undefined) break
    savedAnchors.delete(oldest)
  }
}

function findChatScroller(root: HTMLElement): { scroller: HTMLElement; flow: HTMLElement } | null {
  const flow = root.querySelector<HTMLElement>('[data-chat-flow]')
  if (!flow) return null
  const scroller = flow.closest<HTMLElement>('[data-conversation-scroll]') ?? flow.parentElement
  if (!scroller || !root.contains(scroller)) return null
  return { scroller, flow }
}

const VISUAL_BLOCK_SELECTOR =
  '[data-changed-files], [data-presented-file], [data-plan-card], p, li, pre, blockquote, table, tr, h1, h2, h3, h4'
const CLICK_ANCHOR_SELECTOR =
  'a[href], button[data-ref-chip], [data-changed-files], [data-presented-file], [data-plan-card], ' +
  VISUAL_BLOCK_SELECTOR +
  ', [data-chat-anchor-key]'
const REFINABLE_ROW_HEIGHT = 120
const WIDTH_CHANGE_EPSILON = 0.5

function measureVisualAnchor(el: HTMLElement, scrollerTop: number, fallbackKey: string | null): VisualAnchor {
  const rect = el.getBoundingClientRect()
  if (rect.top < scrollerTop && rect.height > 0) {
    return {
      el,
      fallbackKey,
      offsetTop: 0,
      straddleRatio: Math.max(0, Math.min(0.99, (scrollerTop - rect.top) / rect.height)),
    }
  }
  return {
    el,
    fallbackKey,
    offsetTop: rect.top - scrollerTop,
    straddleRatio: null,
  }
}

function findVisibleVisualBlock(row: HTMLElement, scrollerTop: number): HTMLElement {
  const rowRect = row.getBoundingClientRect()
  if (rowRect.height <= REFINABLE_ROW_HEIGHT) return row
  const blocks = row.querySelectorAll<HTMLElement>(VISUAL_BLOCK_SELECTOR)
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks.item(i)
    const rect = block.getBoundingClientRect()
    if (rect.height === 0) continue
    if (rect.bottom > scrollerTop + 1) return block
  }
  return row
}

function findAnchorElement(flow: HTMLElement, key: string): HTMLElement | null {
  const nodes = flow.querySelectorAll<HTMLElement>('[data-chat-anchor-key]:not([hidden]):not([hidden] *)')
  for (let i = 0; i < nodes.length; i++) {
    const el = nodes.item(i)
    if (el.dataset.chatAnchorKey === key) return el
  }
  return null
}

function findLatestSentBubble(flow: HTMLElement): HTMLElement | null {
  const echoes = flow.querySelectorAll<HTMLElement>('[data-submission-echo]')
  if (echoes.length > 0) {
    const echo = echoes.item(echoes.length - 1)
    return echo.closest<HTMLElement>('[data-chat-anchor-key]') ?? echo
  }
  const users = flow.querySelectorAll<HTMLElement>('[data-chat-flow-kind="user"]:not([hidden]):not([hidden] *)')
  if (users.length > 0) return users.item(users.length - 1)
  return null
}

function parseScrollArgs(
  arg0?: ScrollToOptions | number,
  arg1?: number,
): { top: number | undefined; left: number | undefined; behavior?: ScrollBehavior } {
  if (typeof arg0 === 'number') {
    return { left: arg0, top: typeof arg1 === 'number' ? arg1 : undefined }
  }
  if (arg0 && typeof arg0 === 'object') {
    return { top: arg0.top, left: arg0.left, behavior: arg0.behavior }
  }
  return { top: undefined, left: undefined }
}

function getLatestEventSeq(reference: SessionReference | undefined): number {
  try {
    return reference?.binding.eventSource.getSnapshot().entries.at(-1)?.event.seq ?? -1
  } catch {
    return -1
  }
}

function getSessionSnapshot(reference: SessionReference | undefined): {
  openState?: string
  running?: boolean
  pendingSubmissions?: readonly { requestId: string }[]
} {
  try {
    const snap = reference?.binding.session?.getSnapshot?.()
    if (!snap) return {}
    return {
      openState: snap.openState,
      running: snap.running,
      pendingSubmissions: snap.pendingSubmissions,
    }
  } catch {
    return {}
  }
}

export class ReadingScrollLock {
  private scroller: HTMLElement | null = null
  private flow: HTMLElement | null = null
  private mode: LockMode = 'initializing'
  private anchor: TrackedAnchor = { el: null, key: null, top: 0 }
  private visualAnchor: VisualAnchor = { el: null, fallbackKey: null, offsetTop: 0, straddleRatio: null }
  private lastClientWidth = 0
  private lastFlowWidth = 0
  private lastWrittenTop: number | null = null
  private lastMarginWheelAt = 0
  private hasNewBelow = false
  private running = false
  private lastEventSeq = -1
  private pillState: ScrollPillState = 'hidden'
  private bypassing = false
  private disposed = false
  private restoredSaved = false
  private ownSendTimer: number | null = null
  private navTimer: number | null = null
  private initTimer: number | null = null
  private seenSubmissions = new Set<string>()
  private composerEl: HTMLElement | null = null

  private rawScrollTopGet: ((this: Element) => number) | null = null
  private rawScrollTopSet: ((this: Element, v: number) => void) | null = null
  private ownScrollTopDescriptor: PropertyDescriptor | undefined
  private rawScrollTo: Element['scrollTo'] | undefined
  private hadOwnScrollTo = false
  private rawScrollBy: Element['scrollBy'] | undefined
  private hadOwnScrollBy = false

  private mutationObserver: MutationObserver | null = null
  private resizeObserver: ResizeObserver | null = null
  private unsubSession: (() => void) | null = null
  private unsubEvents: (() => void) | null = null

  constructor(
    private readonly root: HTMLElement,
    private readonly sessionId: string,
    private readonly reference: SessionReference | undefined,
    private readonly onPillChange: (state: ScrollPillState) => void,
  ) {
    const snap = getSessionSnapshot(reference)
    this.running = !!snap.running
    for (const item of snap.pendingSubmissions ?? []) {
      this.seenSubmissions.add(item.requestId)
    }
    this.lastEventSeq = getLatestEventSeq(reference)

    this.subscribeStores()
    this.bindRootListeners()
    this.syncDomAttachment()

    if (typeof MutationObserver !== 'undefined') {
      this.mutationObserver = new MutationObserver(() => {
        if (!this.disposed) this.syncDomAttachment()
      })
      this.mutationObserver.observe(this.root, { childList: true, subtree: true })
    }
  }

  get state(): ScrollPillState {
    return this.pillState
  }

  get currentMode(): LockMode {
    return this.mode
  }

  jumpToBottom(): void {
    const scroller = this.scroller
    if (!scroller) return
    this.clearTimers()
    this.mode = 'navigating'
    this.hasNewBelow = false
    const floor = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
    this.writeRawScrollTop(floor)
    this.captureAndPersistAnchor()
    this.mode = 'locked'
    this.publishPill()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.scroller && this.flow) {
      this.captureAndPersistAnchor()
    }
    this.clearTimers()
    this.detachScroller()
    this.unbindRootListeners()
    this.mutationObserver?.disconnect()
    this.mutationObserver = null
    this.unsubSession?.()
    this.unsubSession = null
    this.unsubEvents?.()
    this.unsubEvents = null
    this.root.style.removeProperty('--rt-composer-height')
  }

  private clearTimers(): void {
    if (this.ownSendTimer !== null) {
      window.clearTimeout(this.ownSendTimer)
      this.ownSendTimer = null
    }
    if (this.navTimer !== null) {
      window.clearTimeout(this.navTimer)
      this.navTimer = null
    }
    if (this.initTimer !== null) {
      window.clearTimeout(this.initTimer)
      this.initTimer = null
    }
  }

  private subscribeStores(): void {
    let binding: SessionReference['binding'] | undefined
    try {
      binding = this.reference?.binding
    } catch {
      return
    }
    const session = binding?.session
    if (session && typeof session.subscribe === 'function') {
      this.unsubSession = session.subscribe(() => {
        if (this.disposed) return
        const snap = getSessionSnapshot(this.reference)
        const wasRunning = this.running
        this.running = !!snap.running

        let hasNewLocalSubmission = false
        for (const item of snap.pendingSubmissions ?? []) {
          if (!this.seenSubmissions.has(item.requestId)) {
            this.seenSubmissions.add(item.requestId)
            hasNewLocalSubmission = true
          }
        }
        if (hasNewLocalSubmission) {
          this.enterOwnSendMode()
        } else if (wasRunning && !this.running && this.mode === 'own-send') {
          this.finishOwnSendMode()
        }

        if (snap.openState === 'open' && this.mode === 'initializing') {
          this.trySettleInitial()
        }
        this.publishPill()
      })
    }

    const eventSource = binding?.eventSource
    if (eventSource && typeof eventSource.subscribe === 'function') {
      this.unsubEvents = eventSource.subscribe(() => {
        if (this.disposed) return
        const newest = getLatestEventSeq(this.reference)
        if (newest <= this.lastEventSeq) return
        this.lastEventSeq = newest
        if (this.mode === 'locked') {
          this.hasNewBelow = true
          this.publishPill()
        }
      })
    }
  }

  private bindRootListeners(): void {
    this.root.addEventListener('click', this.onRootClickCapture, true)
    this.root.addEventListener('keydown', this.onRootKeyDownCapture, true)
    this.root.addEventListener('wheel', this.onRootWheelCapture, { passive: true, capture: true })
  }

  private unbindRootListeners(): void {
    this.root.removeEventListener('click', this.onRootClickCapture, true)
    this.root.removeEventListener('keydown', this.onRootKeyDownCapture, true)
    this.root.removeEventListener('wheel', this.onRootWheelCapture, true)
  }

  private readonly onRootWheelCapture = (event: WheelEvent): void => {
    const target = event.target
    if (!(target instanceof Element) || !this.root.contains(target)) return
    // DSH 0.4+ WidthHandle forwards side-margin wheel events via scroller.scrollBy().
    if (target.closest('[data-width-handle]')) {
      this.lastMarginWheelAt = performance.now()
      this.lastWrittenTop = null
      if (this.mode === 'own-send' || this.mode === 'initializing') {
        this.clearTimers()
        this.mode = 'locked'
        this.captureAndPersistAnchor()
        this.publishPill()
      }
    }
  }

  private readonly onRootClickCapture = (event: MouseEvent): void => {
    const target = event.target
    if (!(target instanceof Element) || !this.root.contains(target)) return
    // TurnNavigator renders <nav><button>...</button></nav> inside the chat view.
    if (target.closest('nav button')) {
      this.enterTurnNavMode()
      return
    }
    // Pin the clicked card/link/block as the visual anchor so opening & closing
    // the right sidebar (which reflows column width) keeps the clicked item in place.
    if (this.scroller && this.flow && this.flow.contains(target)) {
      this.pinClickedVisualAnchor(target)
    }
  }

  private readonly onRootKeyDownCapture = (event: KeyboardEvent): void => {
    if (event.key !== 'Enter' && event.key !== ' ') return
    const target = event.target
    if (!(target instanceof Element) || !this.root.contains(target)) return
    if (target.closest('nav button')) {
      this.enterTurnNavMode()
    }
  }

  private syncDomAttachment(): void {
    const found = findChatScroller(this.root)
    if (!found) {
      if (this.scroller) {
        this.captureAndPersistAnchor()
        this.detachScroller()
        this.publishPill()
      }
      return
    }
    if (found.scroller === this.scroller && found.flow === this.flow) {
      this.syncComposerMeasurement()
      if (this.mode === 'initializing') {
        this.trySettleInitial()
      } else {
        if (this.mode === 'locked' && this.running && this.distanceFromBottom() > BOTTOM_THRESHOLD && !this.isViewingLatestMessage()) {
          this.hasNewBelow = true
        }
        this.publishPill()
      }
      return
    }
    if (this.scroller) {
      this.captureAndPersistAnchor()
      this.detachScroller()
    }
    this.attachScroller(found.scroller, found.flow)
  }

  private attachScroller(scroller: HTMLElement, flow: HTMLElement): void {
    this.scroller = scroller
    this.flow = flow
    this.restoredSaved = false
    this.mode = 'initializing'
    this.lastClientWidth = scroller.clientWidth
    this.lastFlowWidth = flow.clientWidth
    this.lastWrittenTop = null

    this.installScrollInterceptors(scroller)
    scroller.addEventListener('scroll', this.onNativeScroll, { passive: true })
    for (const type of READING_GESTURE_EVENTS) {
      scroller.addEventListener(type, this.onUserReadingGesture, { passive: true, capture: true })
    }

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        if (this.disposed || !this.scroller) return
        this.updateComposerHeightVar()
        this.handleWidthReflow()
        if (this.mode === 'initializing') {
          this.trySettleInitial()
        } else if (this.mode === 'locked') {
          if (this.distanceFromBottom() <= BOTTOM_THRESHOLD) {
            this.hasNewBelow = false
          } else if (this.running && !this.isViewingLatestMessage()) {
            this.hasNewBelow = true
          }
        }
        this.publishPill()
      })
      this.resizeObserver.observe(scroller)
      this.resizeObserver.observe(flow)
    }

    this.syncComposerMeasurement()
    this.trySettleInitial()
  }

  private detachScroller(): void {
    const scroller = this.scroller
    if (!scroller) return
    scroller.removeEventListener('scroll', this.onNativeScroll)
    for (const type of READING_GESTURE_EVENTS) {
      scroller.removeEventListener(type, this.onUserReadingGesture, true)
    }
    this.uninstallScrollInterceptors(scroller)
    this.resizeObserver?.disconnect()
    this.resizeObserver = null
    this.composerEl = null
    this.scroller = null
    this.flow = null
    this.anchor = { el: null, key: null, top: 0 }
    this.visualAnchor = { el: null, fallbackKey: null, offsetTop: 0, straddleRatio: null }
    this.lastClientWidth = 0
    this.lastFlowWidth = 0
    this.lastWrittenTop = null
  }

  private syncComposerMeasurement(): void {
    const nextComposer = this.root.querySelector<HTMLElement>('[data-composer-seat]')
    if (nextComposer !== this.composerEl) {
      if (this.composerEl) this.resizeObserver?.unobserve(this.composerEl)
      this.composerEl = nextComposer
      if (nextComposer) this.resizeObserver?.observe(nextComposer)
    }
    this.updateComposerHeightVar()
  }

  private updateComposerHeightVar(): void {
    if (!this.composerEl || !this.composerEl.isConnected) {
      this.root.style.setProperty('--rt-composer-height', '0px')
      return
    }
    const rectHeight = Math.round(this.composerEl.getBoundingClientRect().height)
    const offsetHeight = this.composerEl.offsetHeight
    const height = Math.max(rectHeight, offsetHeight)
    if (height > 0) {
      this.root.style.setProperty('--rt-composer-height', `${height}px`)
    } else {
      const cssVar = this.scroller?.style.getPropertyValue('--dsh-composer-height').trim()
      this.root.style.setProperty('--rt-composer-height', cssVar || '0px')
    }
  }

  private installScrollInterceptors(scroller: HTMLElement): void {
    const protoDesc = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')
    this.ownScrollTopDescriptor = Object.getOwnPropertyDescriptor(scroller, 'scrollTop')
    const baseDesc = this.ownScrollTopDescriptor ?? protoDesc

    if (baseDesc?.get && baseDesc?.set && baseDesc.configurable !== false) {
      this.rawScrollTopGet = baseDesc.get
      this.rawScrollTopSet = baseDesc.set
      const lock = this
      Object.defineProperty(scroller, 'scrollTop', {
        configurable: true,
        enumerable: baseDesc.enumerable ?? true,
        get() {
          return lock.readRawScrollTop()
        },
        set(value: number) {
          lock.handleProgrammaticScrollTop(Number(value))
        },
      })
    }

    this.hadOwnScrollTo = Object.prototype.hasOwnProperty.call(scroller, 'scrollTo')
    this.rawScrollTo = scroller.scrollTo
    const lock = this
    scroller.scrollTo = function interceptedScrollTo(
      arg0?: ScrollToOptions | number,
      arg1?: number,
    ): void {
      const { top, left, behavior } = parseScrollArgs(arg0, arg1)
      if (top === undefined) {
        if (lock.rawScrollTo) {
          Reflect.apply(lock.rawScrollTo, scroller, arg1 === undefined ? [arg0] : [arg0, arg1])
        }
        return
      }
      lock.handleProgrammaticScrollTo(top, left, behavior)
    }

    this.hadOwnScrollBy = Object.prototype.hasOwnProperty.call(scroller, 'scrollBy')
    this.rawScrollBy = scroller.scrollBy
    scroller.scrollBy = function interceptedScrollBy(
      arg0?: ScrollToOptions | number,
      arg1?: number,
    ): void {
      const { top, left, behavior } = parseScrollArgs(arg0, arg1)
      if (top === undefined) {
        if (lock.rawScrollBy) {
          Reflect.apply(lock.rawScrollBy, scroller, arg1 === undefined ? [arg0] : [arg0, arg1])
        }
        return
      }
      const nextTop = lock.readRawScrollTop() + top
      // Allow DSH 0.4+ side-margin WidthHandle wheel forwarding as user scrolling.
      if (lock.lastMarginWheelAt > 0 && performance.now() - lock.lastMarginWheelAt < 50) {
        lock.lastMarginWheelAt = 0
        lock.writeRawScrollTo(nextTop, left, behavior)
        lock.captureAndPersistAnchor()
        if (lock.distanceFromBottom() <= BOTTOM_THRESHOLD || lock.isViewingLatestMessage()) {
          lock.hasNewBelow = false
        }
        lock.publishPill()
        return
      }
      lock.handleProgrammaticScrollTo(nextTop, left, behavior)
    }
  }

  private uninstallScrollInterceptors(scroller: HTMLElement): void {
    if (this.rawScrollTopSet) {
      if (this.ownScrollTopDescriptor) {
        Object.defineProperty(scroller, 'scrollTop', this.ownScrollTopDescriptor)
      } else {
        delete (scroller as Partial<Record<'scrollTop', unknown>>).scrollTop
      }
    }
    this.rawScrollTopGet = null
    this.rawScrollTopSet = null
    this.ownScrollTopDescriptor = undefined

    if (this.hadOwnScrollTo && this.rawScrollTo) {
      scroller.scrollTo = this.rawScrollTo
    } else {
      delete (scroller as Partial<Record<'scrollTo', unknown>>).scrollTo
    }
    this.rawScrollTo = undefined
    this.hadOwnScrollTo = false

    if (this.hadOwnScrollBy && this.rawScrollBy) {
      scroller.scrollBy = this.rawScrollBy
    } else {
      delete (scroller as Partial<Record<'scrollBy', unknown>>).scrollBy
    }
    this.rawScrollBy = undefined
    this.hadOwnScrollBy = false
  }

  private readRawScrollTop(): number {
    if (!this.scroller) return 0
    if (this.rawScrollTopGet) return this.rawScrollTopGet.call(this.scroller)
    return this.scroller.scrollTop
  }

  private writeRawScrollTop(top: number): void {
    if (!this.scroller) return
    const floor = Math.max(0, this.scroller.scrollHeight - this.scroller.clientHeight)
    const clamped = Math.max(0, Math.min(floor, top))
    this.bypassing = true
    try {
      if (this.rawScrollTopSet) this.rawScrollTopSet.call(this.scroller, clamped)
      else this.scroller.scrollTop = clamped
      this.lastWrittenTop = this.readRawScrollTop()
    } finally {
      this.bypassing = false
    }
  }

  private writeRawScrollTo(top: number, left: number | undefined, behavior: ScrollBehavior | undefined): void {
    if (!this.scroller) return
    this.bypassing = true
    try {
      if (this.rawScrollTo) {
        const opts: ScrollToOptions = { top }
        if (left !== undefined) opts.left = left
        if (behavior !== undefined) opts.behavior = behavior
        Reflect.apply(this.rawScrollTo, this.scroller, [opts])
      } else {
        this.writeRawScrollTop(top)
      }
    } finally {
      this.bypassing = false
    }
  }

  private distanceFromBottom(): number {
    if (!this.scroller) return 0
    const floor = Math.max(0, this.scroller.scrollHeight - this.scroller.clientHeight)
    return Math.max(0, floor - this.readRawScrollTop())
  }

  private trySettleInitial(): void {
    if (!this.scroller || !this.flow || this.mode !== 'initializing') return
    const snap = getSessionSnapshot(this.reference)
    // Wait until the session is open (when a session store is bound).
    if (snap.openState && snap.openState !== 'open') return

    const saved = savedAnchors.get(this.sessionId)
    if (saved) {
      if (!this.restoredSaved) {
        const restored = this.restoreSavedAnchor(saved)
        if (!restored && this.flow.children.length === 0) return
        this.restoredSaved = true
        if (this.lastEventSeq > saved.lastSeenEventSeq && this.distanceFromBottom() > BOTTOM_THRESHOLD) {
          this.hasNewBelow = true
        }
      }
      this.captureAndPersistAnchor()
      this.mode = 'locked'
      this.publishPill()
      return
    }

    // First time opening this session: allow DSH's initial restore() to land once
    // (which immediately locks in afterAllowedProgrammaticScroll). If the thread is
    // short and never needed a scroll write, fall back to locking after layout settles.
    if (this.initTimer === null) {
      this.initTimer = window.setTimeout(() => {
        this.initTimer = null
        if (this.disposed || this.mode !== 'initializing') return
        this.captureAndPersistAnchor()
        this.mode = 'locked'
        this.publishPill()
      }, INITIAL_SETTLE_GRACE_MS)
    }
  }

  private restoreSavedAnchor(saved: SavedReadingAnchor): boolean {
    if (!this.scroller || !this.flow) return false
    if (saved.anchorKey) {
      const row = findAnchorElement(this.flow, saved.anchorKey)
      if (row) {
        const scrollerRect = this.scroller.getBoundingClientRect()
        const rowRect = row.getBoundingClientRect()
        const currentOffset = rowRect.top - scrollerRect.top
        const targetTop = this.readRawScrollTop() + (currentOffset - saved.anchorTop)
        this.writeRawScrollTop(targetTop)
        return true
      }
      if (this.flow.children.length === 0) return false
    }
    this.writeRawScrollTop(saved.scrollTop)
    return true
  }

  private enterOwnSendMode(): void {
    this.clearTimers()
    this.mode = 'own-send'
    this.hasNewBelow = false
    this.ownSendTimer = window.setTimeout(() => {
      this.ownSendTimer = null
      if (!this.disposed && this.mode === 'own-send') {
        this.finishOwnSendMode()
      }
    }, OWN_SEND_TIMEOUT_MS)
    this.publishPill()
  }

  private finishOwnSendMode(): void {
    if (this.ownSendTimer !== null) {
      window.clearTimeout(this.ownSendTimer)
      this.ownSendTimer = null
    }
    this.captureAndPersistAnchor()
    this.mode = 'locked'
    this.publishPill()
  }

  private enterTurnNavMode(): void {
    if (this.navTimer !== null) window.clearTimeout(this.navTimer)
    this.mode = 'navigating'
    this.navTimer = window.setTimeout(() => {
      this.navTimer = null
      if (!this.disposed && this.mode === 'navigating') {
        this.captureAndPersistAnchor()
        this.mode = 'locked'
        this.publishPill()
      }
    }, TURN_NAV_WINDOW_MS)
  }

  private readonly onUserReadingGesture = (event: Event): void => {
    if (event.type === 'keydown') {
      const key = (event as KeyboardEvent).key
      if (!SCROLL_KEYS.has(key)) return
      const target = event.target
      if (target instanceof HTMLElement && (target.isContentEditable || target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) {
        return
      }
    }
    // Any explicit user scroll gesture takes ownership immediately.
    this.lastWrittenTop = null
    if (this.mode === 'locked' && !this.running && (this.distanceFromBottom() <= BOTTOM_THRESHOLD || this.isViewingLatestMessage())) {
      // User already saw the latest message before scrolling away.
      this.hasNewBelow = false
    }
    if (this.mode === 'own-send' || this.mode === 'initializing') {
      this.clearTimers()
      this.mode = 'locked'
      this.captureAndPersistAnchor()
      this.publishPill()
    }
  }

  private readonly onNativeScroll = (): void => {
    if (this.bypassing || this.disposed || !this.scroller) return
    // Ignore the async scroll event triggered by our own programmatic write
    // (such as width-reflow compensation) so the pinned visual anchor stays intact.
    if (this.lastWrittenTop !== null && Math.abs(this.readRawScrollTop() - this.lastWrittenTop) <= 1.5) {
      this.lastWrittenTop = null
      if (this.distanceFromBottom() <= BOTTOM_THRESHOLD || this.isViewingLatestMessage()) {
        this.hasNewBelow = false
      }
      this.publishPill()
      return
    }
    this.lastWrittenTop = null
    if (this.mode === 'initializing') {
      this.trySettleInitial()
    }
    this.captureAndPersistAnchor()
    if (this.distanceFromBottom() <= BOTTOM_THRESHOLD || this.isViewingLatestMessage()) {
      this.hasNewBelow = false
    }
    this.publishPill()
  }

  private pinClickedVisualAnchor(target: Element): void {
    if (!this.scroller || !this.flow) return
    const clicked = target.closest<HTMLElement>(CLICK_ANCHOR_SELECTOR)
    if (!clicked || !this.flow.contains(clicked)) return
    const scrollerRect = this.scroller.getBoundingClientRect()
    const rect = clicked.getBoundingClientRect()
    if (rect.height === 0 || rect.bottom <= scrollerRect.top || rect.top >= scrollerRect.bottom) return
    const outerRow = clicked.closest<HTMLElement>('[data-chat-anchor-key]')
    const fallbackKey = outerRow?.dataset.chatAnchorKey ?? this.anchor.key
    this.visualAnchor = measureVisualAnchor(clicked, scrollerRect.top, fallbackKey)
  }

  /**
   * Keep the reader's pinned paragraph/card at the same vertical position when
   * column width changes (e.g. opening, resizing, or closing the right preview
   * sidebar or team drawer), without overwriting visualAnchor mid-transition.
   */
  handleWidthReflow(): void {
    if (!this.scroller || !this.flow) return
    const scrollerWidth = this.scroller.clientWidth
    const flowWidth = this.flow.clientWidth
    if (scrollerWidth <= 0 && flowWidth <= 0) return
    let changed = false
    if (scrollerWidth > 0) {
      if (this.lastClientWidth <= 0) this.lastClientWidth = scrollerWidth
      else if (Math.abs(scrollerWidth - this.lastClientWidth) > WIDTH_CHANGE_EPSILON) {
        this.lastClientWidth = scrollerWidth
        changed = true
      }
    }
    if (flowWidth > 0) {
      if (this.lastFlowWidth <= 0) this.lastFlowWidth = flowWidth
      else if (Math.abs(flowWidth - this.lastFlowWidth) > WIDTH_CHANGE_EPSILON) {
        this.lastFlowWidth = flowWidth
        changed = true
      }
    }
    if (!changed) return
    if (this.mode === 'initializing') return

    let el = this.visualAnchor.el
    if (el && !this.flow.contains(el)) {
      el = this.visualAnchor.fallbackKey ? findAnchorElement(this.flow, this.visualAnchor.fallbackKey) : null
      this.visualAnchor.el = el
    }
    if (!el) return
    const scrollerTop = this.scroller.getBoundingClientRect().top
    const rect = el.getBoundingClientRect()
    if (rect.height === 0) return
    const currentTop = this.readRawScrollTop()
    const drift =
      this.visualAnchor.straddleRatio !== null
        ? rect.top + this.visualAnchor.straddleRatio * rect.height - scrollerTop
        : rect.top - scrollerTop - this.visualAnchor.offsetTop
    if (Math.abs(drift) > 0.5) {
      this.writeRawScrollTop(currentTop + drift)
    }
    // Sync the outer row anchor offset & persisted fallback without replacing visualAnchor.
    if (this.anchor.el && this.flow.contains(this.anchor.el)) {
      this.anchor.top = this.anchor.el.getBoundingClientRect().top - scrollerTop
      rememberAnchor(this.sessionId, {
        anchorKey: this.anchor.key,
        anchorTop: this.anchor.top,
        scrollTop: this.readRawScrollTop(),
        lastSeenEventSeq: this.lastEventSeq,
      })
    }
  }

  private handleProgrammaticScrollTop(requestedTop: number): void {
    if (this.bypassing) {
      this.writeRawScrollTop(requestedTop)
      return
    }
    const decision = this.resolveProgrammaticScroll(requestedTop)
    if (!decision.allow) return
    this.writeRawScrollTop(decision.top)
    this.afterAllowedProgrammaticScroll(decision)
  }

  private handleProgrammaticScrollTo(
    requestedTop: number,
    left: number | undefined,
    behavior: ScrollBehavior | undefined,
  ): void {
    if (this.bypassing) {
      this.writeRawScrollTo(requestedTop, left, behavior)
      return
    }
    const decision = this.resolveProgrammaticScroll(requestedTop)
    if (!decision.allow) return
    // When clamping an own-send scroll to keep the sent bubble at the top edge,
    // use instant positioning so a smooth animation cannot overshoot past the lock.
    const effectiveBehavior = decision.clamped ? 'instant' : behavior
    this.writeRawScrollTo(decision.top, left, effectiveBehavior)
    this.afterAllowedProgrammaticScroll(decision)
  }

  private afterAllowedProgrammaticScroll(decision: { allow: true; top: number; lockAfter?: boolean }): void {
    if (decision.lockAfter) {
      this.finishOwnSendMode()
      return
    }
    if (this.mode === 'initializing' && !savedAnchors.has(this.sessionId)) {
      const snap = getSessionSnapshot(this.reference)
      if (!snap.openState || snap.openState === 'open') {
        this.clearTimers()
        this.captureAndPersistAnchor()
        this.mode = 'locked'
        this.publishPill()
      }
      return
    }
    this.captureAndPersistAnchor()
    this.publishPill()
  }

  private resolveProgrammaticScroll(requestedTop: number): { allow: false } | { allow: true; top: number; clamped?: boolean; lockAfter?: boolean } {
    if (!this.scroller || !this.flow) return { allow: true, top: requestedTop }
    const currentTop = this.readRawScrollTop()

    if (this.mode === 'navigating') {
      return { allow: true, top: requestedTop }
    }

    if (this.mode === 'initializing') {
      if (savedAnchors.has(this.sessionId)) {
        // Never let DSH's initial followTail() jump past new messages when we have a saved position.
        return { allow: false }
      }
      return { allow: true, top: requestedTop }
    }

    if (this.mode === 'own-send') {
      const sentBubble = findLatestSentBubble(this.flow)
      if (!sentBubble) {
        return { allow: true, top: requestedTop }
      }
      const scrollerTop = this.scroller.getBoundingClientRect().top
      const bubbleTop = sentBubble.getBoundingClientRect().top
      const bubbleAbsTop = currentTop + (bubbleTop - scrollerTop)
      const maxAllowedTop = Math.max(currentTop, bubbleAbsTop - SENT_BUBBLE_TOP_MARGIN)
      if (requestedTop <= maxAllowedTop + 1) {
        return { allow: true, top: requestedTop }
      }
      // The sent message has reached the top reading margin: clamp once so the
      // first screenful of the reply fills the viewport cleanly, then hard-lock.
      if (maxAllowedTop > currentTop + 1) {
        return { allow: true, top: maxAllowedTop, clamped: true, lockAfter: true }
      }
      this.finishOwnSendMode()
      this.noteBlockedDownwardScroll(requestedTop, currentTop)
      return { allow: false }
    }

    // Mode === 'locked': Anchor Conservation Law.
    // Allow programmatic scroll ONLY when it is compensating for content inserted
    // or collapsed ABOVE the reader's current visible anchor (e.g., loading older
    // history at the top or collapsing an earlier tool block).
    if (this.isAnchorCompensation(currentTop, requestedTop)) {
      return { allow: true, top: requestedTop }
    }

    this.noteBlockedDownwardScroll(requestedTop, currentTop)
    return { allow: false }
  }

  private isAnchorCompensation(currentTop: number, requestedTop: number): boolean {
    if (!this.scroller || !this.flow) return false
    let el = this.anchor.el
    if (el && !this.flow.contains(el)) {
      el = this.anchor.key ? findAnchorElement(this.flow, this.anchor.key) : null
      this.anchor.el = el
    }
    if (!el) return false
    const scrollerTop = this.scroller.getBoundingClientRect().top
    const currentOffset = el.getBoundingClientRect().top - scrollerTop
    const drift = currentOffset - this.anchor.top
    if (Math.abs(drift) <= ANCHOR_SHIFT_EPSILON) return false
    const delta = requestedTop - currentTop
    return Math.abs(delta - drift) <= ANCHOR_COMPENSATION_TOLERANCE
  }

  private noteBlockedDownwardScroll(requestedTop: number, currentTop: number): void {
    if (
      requestedTop > currentTop + 2 &&
      this.distanceFromBottom() > BOTTOM_THRESHOLD &&
      !this.isViewingLatestMessage()
    ) {
      this.hasNewBelow = true
      this.publishPill()
    }
  }

  /**
   * True when the user is already viewing the very last turn/message in the
   * transcript (even if that last message is taller than one viewport).
   * In that case there is no newer message below the one they are reading, so
   * we must not nag them with "New content below" / "Generating new content".
   */
  private isViewingLatestMessage(): boolean {
    if (!this.scroller || !this.flow) return false
    const scrollerRect = this.scroller.getBoundingClientRect()
    const scrollerTop = scrollerRect.top
    if (scrollerRect.height <= 0) return false

    let visibleBottom = scrollerRect.bottom
    if (this.composerEl && this.composerEl.isConnected) {
      const composerTop = this.composerEl.getBoundingClientRect().top
      if (composerTop > scrollerTop && composerTop < visibleBottom) {
        visibleBottom = composerTop
      }
    }

    const candidates = this.flow.querySelectorAll<HTMLElement>(CONTENT_ROW_SELECTOR)
    const rows: { el: HTMLElement; rect: DOMRect }[] = []
    for (let i = 0; i < candidates.length; i++) {
      const el = candidates.item(i)
      const rect = el.getBoundingClientRect()
      if (rect.height <= 0) continue
      rows.push({ el, rect })
    }

    // Check if a pending local submission echo sits at the very end without a turn id.
    const echoes = this.flow.querySelectorAll<HTMLElement>('[data-submission-echo]')
    const lastEcho = echoes.length > 0 ? echoes.item(echoes.length - 1) : null
    if (lastEcho) {
      const echoRow = lastEcho.closest<HTMLElement>('[data-chat-anchor-key]') ?? lastEcho
      const echoRect = echoRow.getBoundingClientRect()
      const lastRow = rows.at(-1)
      if (echoRect.height > 0 && (!lastRow || echoRect.top >= lastRow.rect.top - 1)) {
        const visiblePx = Math.min(echoRect.bottom, visibleBottom) - Math.max(echoRect.top, scrollerTop)
        const minNeeded = Math.min(LAST_ITEM_VISIBLE_MIN_PX, Math.max(1, echoRect.height))
        return visiblePx >= minNeeded
      }
    }

    if (rows.length === 0) return false
    const last = rows[rows.length - 1]
    const lastTurn = last.el.getAttribute('data-chat-turn')
    let groupTop = last.rect.top
    let groupBottom = last.rect.bottom

    if (lastTurn !== null && lastTurn !== '') {
      // Group all visible rows belonging to the latest turn (prompt + reply + tail).
      for (let i = rows.length - 2; i >= 0; i--) {
        if (rows[i].el.getAttribute('data-chat-turn') !== lastTurn) break
        groupTop = Math.min(groupTop, rows[i].rect.top)
        groupBottom = Math.max(groupBottom, rows[i].rect.bottom)
      }
    } else if (last.el.dataset.chatFlowKind === 'turn-tail' && rows.length >= 2) {
      const prev = rows[rows.length - 2]
      if (prev.el.dataset.chatFlowKind !== 'user') {
        groupTop = Math.min(groupTop, prev.rect.top)
        groupBottom = Math.max(groupBottom, prev.rect.bottom)
      }
    }

    const totalHeight = Math.max(1, groupBottom - groupTop)
    const visiblePx = Math.min(groupBottom, visibleBottom) - Math.max(groupTop, scrollerTop)
    const minNeeded = Math.min(LAST_ITEM_VISIBLE_MIN_PX, totalHeight)
    return visiblePx >= minNeeded
  }

  private captureAndPersistAnchor(): void {
    if (!this.scroller || !this.flow) return
    const scrollerTop = this.scroller.getBoundingClientRect().top
    const rows = this.flow.querySelectorAll<HTMLElement>(CONTENT_ROW_SELECTOR)
    let picked: HTMLElement | null = null
    for (let i = 0; i < rows.length; i++) {
      const row = rows.item(i)
      const rect = row.getBoundingClientRect()
      if (rect.height === 0) continue
      if (rect.bottom > scrollerTop + 1) {
        picked = row
        break
      }
    }
    if (!picked && rows.length > 0) picked = rows.item(rows.length - 1)

    const key = picked?.dataset.chatAnchorKey ?? null
    const top = picked ? picked.getBoundingClientRect().top - scrollerTop : 0
    this.anchor = { el: picked, key, top }
    if (picked) {
      const visualEl = findVisibleVisualBlock(picked, scrollerTop)
      this.visualAnchor = measureVisualAnchor(visualEl, scrollerTop, key)
    } else {
      this.visualAnchor = { el: null, fallbackKey: null, offsetTop: 0, straddleRatio: null }
    }
    rememberAnchor(this.sessionId, {
      anchorKey: key,
      anchorTop: top,
      scrollTop: this.readRawScrollTop(),
      lastSeenEventSeq: this.lastEventSeq,
    })
  }

  private publishPill(): void {
    const next = this.computePillState()
    if (next === this.pillState) return
    this.pillState = next
    this.onPillChange(next)
  }

  private computePillState(): ScrollPillState {
    if (!this.scroller || !this.flow) return 'hidden'
    if (this.mode === 'initializing') return 'hidden'
    if (this.distanceFromBottom() <= BOTTOM_THRESHOLD) return 'hidden'
    if (this.isViewingLatestMessage()) return 'hidden'
    if (this.running) return 'streaming'
    if (this.hasNewBelow) return 'new'
    return 'bottom'
  }
}

export function useReadingScrollLock(
  containerRef: RefObject<HTMLElement | null>,
  reference: SessionReference | undefined,
  sessionId: string,
): { pillState: ScrollPillState; jumpToBottom: () => void } {
  const [pillState, setPillState] = useState<ScrollPillState>('hidden')
  const [controller, setController] = useState<ReadingScrollLock | null>(null)

  useLayoutEffect(() => {
    const root = containerRef.current
    if (!root || !reference) {
      setController(null)
      setPillState('hidden')
      return
    }
    const lock = new ReadingScrollLock(root, sessionId, reference, setPillState)
    setController(lock)
    return () => {
      lock.dispose()
      setController(null)
      setPillState('hidden')
    }
  }, [containerRef, reference, sessionId])

  const jumpToBottom = useCallback(() => {
    controller?.jumpToBottom()
  }, [controller])

  return { pillState, jumpToBottom }
}
