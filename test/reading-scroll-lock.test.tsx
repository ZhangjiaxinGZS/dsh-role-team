// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import en from '../locales/en-US.json' with { type: 'json' }
import { Client, type Ui } from '../src/client/ui.js'
import { SessionPane, sessionTarget } from '../src/client/workbench/SessionPane.js'
import {
  ReadingScrollLock,
  clearSavedReadingAnchors,
  type ScrollPillState,
} from '../src/client/workbench/reading-scroll-lock.js'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({
  Menu: ({ anchor }: { anchor: unknown }) => anchor,
  Tooltip: ({ children }: { children: unknown }) => children,
  HoverCard: ({ anchor }: { anchor: unknown }) => anchor,
  MenuItemButton: 'button',
  Modal: ({ children }: { children: unknown }) => children,
  MarkdownText: ({ text }: { text: string }) => text,
  useModalLayer: () => {},
  IconEditOutlineRegular: () => null,
  IconCopyOutlineRegular: () => null,
  IconTrashOutlineRegular: () => null,
  IconArchiveOutlineRegular: () => null,
  IconCloseOutlineRegular: () => null,
  IconChevronRightOutlineRegular: () => null,
  IconPanelLeftOutlineRegular: () => null,
  IconPlusOutlineRegular: () => null,
  IconFlatListOutlineRegular: () => null,
  IconSettingsOutlineRegular: () => null,
  IconEllipsisOutlineRegular: () => null,
  IconUsersOutlineRegular: () => null,
  IconRefreshOutlineRegular: () => null,
  IconChevronDownOutlineRegular: () => <span data-testid="chevron-down">↓</span>,
}))

type MockSessionState = {
  openState: 'loading' | 'open'
  running: boolean
  pendingSubmissions: { requestId: string }[]
}

function createMockReference(sessionId: string, initial?: Partial<MockSessionState>) {
  let state: MockSessionState = {
    openState: 'open',
    running: false,
    pendingSubmissions: [],
    ...initial,
  }
  let entries: { event: { seq: number; type: string } }[] = [{ event: { seq: 1, type: 'message' } }]
  const sessionListeners = new Set<() => void>()
  const eventListeners = new Set<() => void>()

  const reference = {
    sessionId,
    ready: Promise.resolve(),
    release: vi.fn(),
    binding: {
      session: {
        getSnapshot: () => state,
        subscribe: (fn: () => void) => {
          sessionListeners.add(fn)
          return () => sessionListeners.delete(fn)
        },
      },
      eventSource: {
        getSnapshot: () => ({ entries }),
        subscribe: (fn: () => void) => {
          eventListeners.add(fn)
          return () => eventListeners.delete(fn)
        },
      },
    },
  } as unknown as SessionReference

  return {
    reference,
    setState(patch: Partial<MockSessionState>) {
      state = { ...state, ...patch }
      for (const fn of sessionListeners) fn()
    },
    pushEvent(seq: number, type = 'assistant/delta') {
      entries = [...entries, { event: { seq, type } }]
      for (const fn of eventListeners) fn()
    },
  }
}

/**
 * Virtualized scroller harness for jsdom: backs `scrollTop`, `scrollHeight`,
 * `clientHeight`, `scrollTo`, and row `getBoundingClientRect()` with live
 * geometry so every ReadingScrollLock invariant is exercised deterministically.
 */
function createScrollerHarness(options: { clientWidth?: number; clientHeight?: number; scrollHeight?: number; initialTop?: number } = {}) {
  const root = document.createElement('section')
  const scroller = document.createElement('div')
  scroller.setAttribute('data-conversation-scroll', '')
  const flow = document.createElement('div')
  flow.setAttribute('data-chat-flow', '')
  scroller.append(flow)
  root.append(scroller)
  document.body.append(root)

  let rawTop = options.initialTop ?? 0
  let clientWidth = options.clientWidth ?? 1000
  let clientHeight = options.clientHeight ?? 600
  let scrollHeight = options.scrollHeight ?? 1200

  Object.defineProperty(scroller, 'clientWidth', {
    configurable: true,
    get: () => clientWidth,
  })
  Object.defineProperty(scroller, 'clientHeight', {
    configurable: true,
    get: () => clientHeight,
  })
  Object.defineProperty(scroller, 'scrollHeight', {
    configurable: true,
    get: () => scrollHeight,
  })
  Object.defineProperty(scroller, 'scrollTop', {
    configurable: true,
    enumerable: true,
    get: () => rawTop,
    set: (v: number) => {
      const floor = Math.max(0, scrollHeight - clientHeight)
      rawTop = Math.max(0, Math.min(floor, Number(v)))
    },
  })
  const rawScrollToSpy = vi.fn((arg0?: ScrollToOptions | number, arg1?: number) => {
    const top = typeof arg0 === 'number' ? arg1 : arg0?.top
    if (typeof top === 'number') {
      const floor = Math.max(0, scrollHeight - clientHeight)
      rawTop = Math.max(0, Math.min(floor, top))
    }
  })
  scroller.scrollTo = rawScrollToSpy as unknown as Element['scrollTo']
  scroller.getBoundingClientRect = () =>
    ({ top: 100, bottom: 100 + clientHeight, left: 0, right: 800, width: 800, height: clientHeight, x: 0, y: 100, toJSON: () => ({}) }) as DOMRect

  const rowRects = new Map<HTMLElement, { contentTop: number; height: number }>()

  function addRow(
    key: string,
    contentTop: number,
    height: number,
    kind = 'assistant-step',
    extraAttr?: string,
    turn?: number,
  ) {
    const row = document.createElement('div')
    row.setAttribute('data-chat-anchor-key', key)
    row.setAttribute('data-chat-flow-kind', kind)
    if (turn !== undefined) row.setAttribute('data-chat-turn', String(turn))
    if (extraAttr) row.setAttribute(extraAttr, '')
    row.textContent = key
    rowRects.set(row, { contentTop, height })
    row.getBoundingClientRect = () => {
      const spec = rowRects.get(row)!
      const screenTop = 100 + spec.contentTop - rawTop
      return {
        top: screenTop,
        bottom: screenTop + spec.height,
        left: 0,
        right: 800,
        width: 800,
        height: spec.height,
        x: 0,
        y: screenTop,
        toJSON: () => ({}),
      } as DOMRect
    }
    flow.append(row)
    return row
  }

  return {
    root,
    scroller,
    flow,
    rawScrollToSpy,
    addRow,
    setRowGeometry: (el: HTMLElement, contentTop: number, height: number) => {
      rowRects.set(el, { contentTop, height })
    },
    setClientWidth: (w: number) => { clientWidth = w },
    getRawTop: () => rawTop,
    setScrollHeight: (h: number) => { scrollHeight = h },
    shiftAllRows: (delta: number) => {
      for (const [el, spec] of rowRects) {
        rowRects.set(el, { ...spec, contentTop: spec.contentTop + delta })
      }
      scrollHeight += delta
    },
    simulateUserScroll: (nextTop: number) => {
      const floor = Math.max(0, scrollHeight - clientHeight)
      rawTop = Math.max(0, Math.min(floor, nextTop))
      scroller.dispatchEvent(new Event('scroll'))
    },
    cleanup: () => {
      root.remove()
    },
  }
}

beforeEach(() => {
  clearSavedReadingAnchors()
})

afterEach(() => {
  cleanup()
  document.body.innerHTML = ''
  vi.useRealTimers()
})

describe('ReadingScrollLock', () => {
  it('allows initial landing once, then blocks streaming auto-follow and host teammate report yanks', () => {
    const h = createScrollerHarness({ clientHeight: 600, scrollHeight: 1200, initialTop: 0 })
    h.addRow('turn-1', 0, 500)
    h.addRow('turn-2', 520, 660)
    const mock = createMockReference('rt-root-lead')
    const pills: ScrollPillState[] = []
    const lock = new ReadingScrollLock(h.root, 'rt-root-lead', mock.reference, (s) => pills.push(s))

    // Initial landing from ChatView.restore() is allowed once.
    h.scroller.scrollTop = 600
    expect(h.getRawTop()).toBe(600)
    expect(lock.currentMode).toBe('locked')

    // Now AI starts streaming a long reply + teammate reports arrive (NO pendingSubmissions change).
    mock.setState({ running: true })
    h.setScrollHeight(2400)
    h.addRow('report-from-dev', 1200, 300, 'user')
    mock.pushEvent(2, 'user/message')

    // ChatView tries both scrollTop assignment and smooth scrollTo to chase the tail / ownInput yank.
    h.scroller.scrollTop = 1800
    h.scroller.scrollTo({ top: 1800, behavior: 'smooth' })
    h.scroller.scrollBy({ top: 400 })

    // Screen MUST NOT move a single pixel!
    expect(h.getRawTop()).toBe(600)
    expect(lock.state).toBe('streaming')

    // When AI finishes generating, pill switches to 'new' ("下面有新内容").
    mock.setState({ running: false })
    expect(lock.state).toBe('new')

    // Clicking jumpToBottom moves once to the bottom and immediately re-locks.
    lock.jumpToBottom()
    expect(h.getRawTop()).toBe(1800)
    expect(lock.state).toBe('hidden')
    expect(lock.currentMode).toBe('locked')

    // Subsequent new message arriving below the fold STILL must not drag the reader down!
    h.addRow('report-from-qa', 2500, 480, 'user')
    h.setScrollHeight(3000)
    h.scroller.scrollTop = 2400
    expect(h.getRawTop()).toBe(1800)
    expect(lock.state).toBe('new')

    lock.dispose()
    h.cleanup()
  })

  it('follows human composer send until sent bubble reaches top margin, then freezes for comfortable top-down reading', () => {
    const h = createScrollerHarness({ clientHeight: 600, scrollHeight: 1200, initialTop: 0 })
    h.addRow('turn-1', 0, 560)
    h.addRow('turn-2', 580, 600)
    const mock = createMockReference('rt-root-seo')
    const lock = new ReadingScrollLock(h.root, 'rt-root-seo', mock.reference, () => {})

    // Settle initial landing at bottom (600).
    h.scroller.scrollTop = 600
    expect(lock.currentMode).toBe('locked')

    // Human submits a message in the local composer -> pendingSubmissions gains a new requestId.
    h.addRow('human-msg', 1200, 60, 'user', 'data-submission-echo')
    h.setScrollHeight(1280)
    mock.setState({ running: true, pendingSubmissions: [{ requestId: 'req-1' }] })
    expect(lock.currentMode).toBe('own-send')

    // ChatView scrolls to show the sent bubble (680 <= maxAllowedTop 1176) -> allowed.
    h.scroller.scrollTop = 680
    expect(h.getRawTop()).toBe(680)
    expect(lock.currentMode).toBe('own-send')

    // AI streams first 400px of reply -> sent bubble rises toward top edge (1080 <= 1176) -> allowed.
    h.setScrollHeight(1680)
    h.scroller.scrollTop = 1080
    expect(h.getRawTop()).toBe(1080)
    expect(lock.currentMode).toBe('own-send')

    // AI streams 1500px more -> ChatView tries to scroll to 2580, which would push the human's
    // sent message and the start of AI's answer off the top of the screen!
    // ReadingScrollLock clamps at bubbleAbsTop - 24 = 1176 and hard-locks!
    h.setScrollHeight(3180)
    h.scroller.scrollTo({ top: 2580, behavior: 'smooth' })
    expect(h.getRawTop()).toBe(1176)
    expect(lock.currentMode).toBe('locked')

    // Further streaming attempts on the SAME last turn are completely blocked,
    // AND because the reader is already viewing the latest turn, no "new content below"
    // pill nags them until a newer turn arrives below!
    h.addRow('ai-reply-1', 1280, 2900, 'assistant-step', undefined, 3)
    h.setScrollHeight(4200)
    h.scroller.scrollTop = 3600
    expect(h.getRawTop()).toBe(1176)
    expect(lock.state).toBe('hidden')

    // Once a NEWER turn (Turn 4) arrives below Turn 3 while user is still reading Turn 3
    // (now 2nd from last), the pill appears immediately!
    h.addRow('turn-4-report', 4220, 300, 'user', undefined, 4)
    h.setScrollHeight(4540)
    mock.pushEvent(5, 'user/message')
    expect(lock.state).toBe('streaming')

    lock.dispose()
    h.cleanup()
  })

  it('hides the new-content pill while reading the very last turn, and shows it only when reading 2nd/3rd/4th from last', () => {
    const h = createScrollerHarness({ clientHeight: 600, scrollHeight: 4200, initialTop: 0 })
    // 4 turns; Turn 4 is a very long final reply (1800px tall).
    h.addRow('t1-u', 0, 80, 'user', undefined, 1)
    h.addRow('t1-a', 90, 500, 'assistant-step', undefined, 1)
    h.addRow('t2-u', 610, 80, 'user', undefined, 2)
    h.addRow('t2-a', 700, 600, 'assistant-step', undefined, 2)
    h.addRow('t3-u', 1320, 80, 'user', undefined, 3)
    h.addRow('t3-a', 1410, 850, 'assistant-step', undefined, 3)
    h.addRow('t4-u', 2280, 80, 'user', undefined, 4)
    h.addRow('t4-a', 2370, 1800, 'assistant-step', undefined, 4)

    const mock = createMockReference('rt-root-last-turn')
    const lock = new ReadingScrollLock(h.root, 'rt-root-last-turn', mock.reference, () => {})
    // Initial landing settles at bottom, then user scrolls to the top of Turn 4 (the LAST turn).
    h.scroller.scrollTop = 3600
    h.simulateUserScroll(2260)

    // Even while Turn 4 is still streaming or emits new events, user is ALREADY reading the last turn -> hidden!
    mock.setState({ running: true })
    mock.pushEvent(2, 'assistant/delta')
    expect(lock.state).toBe('hidden')
    mock.setState({ running: false })
    mock.pushEvent(3, 'assistant/final')
    expect(lock.state).toBe('hidden')

    // User scrolls up to Turn 3 (2nd from last) with NO new turn after Turn 4 -> quiet 'bottom' arrow only (not 'new').
    h.scroller.dispatchEvent(new Event('wheel', { bubbles: true }))
    h.simulateUserScroll(1320)
    expect(lock.state).toBe('bottom')

    // Now Turn 5 arrives below while user is reading Turn 3 (now 3rd from last) -> shows 'new'!
    h.addRow('t5-u', 4200, 120, 'user', undefined, 5)
    h.addRow('t5-a', 4330, 900, 'assistant-step', undefined, 5)
    h.setScrollHeight(5250)
    mock.pushEvent(4, 'user/message')
    expect(lock.state).toBe('new')

    // Scrolling to Turn 4 (still 2nd from last, Turn 5 is below viewport) -> STILL shows 'new'!
    h.simulateUserScroll(2300)
    expect(lock.state).toBe('new')

    // Scrolling into the top of Turn 5 (now reading the LAST turn, even though 600px of Turn 5 extends below) -> hides immediately!
    h.simulateUserScroll(4180)
    expect(lock.state).toBe('hidden')

    lock.dispose()
    h.cleanup()
  })

  it('still shows the new-content pill when the latest turn is hidden behind the sticky composer', () => {
    const h = createScrollerHarness({ clientHeight: 600, scrollHeight: 1600, initialTop: 0 })
    const composer = document.createElement('div')
    composer.setAttribute('data-composer-seat', '')
    // Sticky composer occupies the bottom 120px of the 600px scroller (screen Y 580..700).
    composer.getBoundingClientRect = () =>
      ({ top: 580, bottom: 700, left: 0, right: 800, width: 800, height: 120, x: 0, y: 580, toJSON: () => ({}) }) as DOMRect
    h.scroller.append(composer)

    h.addRow('t1-a', 0, 470, 'assistant-step', undefined, 1)
    // Turn 2 starts at contentTop 500 -> at scrollTop 0, screen Y = 600 (inside scroller bottom 700, but BEHIND composer top 580!).
    h.addRow('t2-u', 500, 100, 'user', undefined, 2)
    h.addRow('t2-a', 610, 900, 'assistant-step', undefined, 2)

    const mock = createMockReference('rt-root-composer-occlude')
    const lock = new ReadingScrollLock(h.root, 'rt-root-composer-occlude', mock.reference, () => {})
    h.scroller.scrollTop = 1000
    h.simulateUserScroll(0)
    mock.pushEvent(2, 'user/message')

    // Turn 2 is completely covered by the sticky composer, so user is still viewing Turn 1 (2nd from last) -> shows 'new'!
    expect(lock.state).toBe('new')

    lock.dispose()
    h.cleanup()
  })

  it('cancels own-send follow immediately on any user wheel or scroll gesture', () => {
    const h = createScrollerHarness({ clientHeight: 600, scrollHeight: 1200, initialTop: 0 })
    h.addRow('turn-1', 0, 1180)
    const mock = createMockReference('rt-root-dev')
    const lock = new ReadingScrollLock(h.root, 'rt-root-dev', mock.reference, () => {})
    h.scroller.scrollTop = 600

    mock.setState({ running: true, pendingSubmissions: [{ requestId: 'req-2' }] })
    expect(lock.currentMode).toBe('own-send')

    // User immediately scrolls up with mouse wheel.
    h.scroller.dispatchEvent(new Event('wheel', { bubbles: true }))
    expect(lock.currentMode).toBe('locked')

    h.setScrollHeight(2000)
    h.scroller.scrollTop = 1400
    expect(h.getRawTop()).toBe(600)

    lock.dispose()
    h.cleanup()
  })

  it('allows anchor-preserving scroll compensation when older history prepends above the viewport', () => {
    const h = createScrollerHarness({ clientHeight: 600, scrollHeight: 1200, initialTop: 0 })
    h.addRow('old-1', 0, 300)
    h.addRow('old-2', 320, 400)
    h.addRow('old-3', 740, 440)
    const mock = createMockReference('rt-root-history')
    const lock = new ReadingScrollLock(h.root, 'rt-root-history', mock.reference, () => {})
    h.scroller.scrollTop = 600
    expect(lock.currentMode).toBe('locked')

    // User scrolls to top (0) to read old-1.
    h.simulateUserScroll(0)
    expect(h.getRawTop()).toBe(0)

    // Older history (900px tall) prepends ABOVE old-1, shifting all rows down by +900px.
    h.shiftAllRows(900)
    // ChatViewport compensates scrollTop from 0 -> 900 to keep old-1 at screen Y = 0.
    h.scroller.scrollTop = 900
    expect(h.getRawTop()).toBe(900)

    // Meanwhile, a downward auto-follow jump to bottom (1500) is STILL blocked because
    // old-1 did not shift by +600!
    h.scroller.scrollTop = 1500
    expect(h.getRawTop()).toBe(900)

    lock.dispose()
    h.cleanup()
  })

  it('allows explicit TurnNavigator clicks and restores saved reading position across seat switches', () => {
    vi.useFakeTimers()
    const h = createScrollerHarness({ clientHeight: 600, scrollHeight: 2000, initialTop: 0 })
    h.addRow('turn-1', 0, 500)
    h.addRow('turn-2', 520, 600)
    h.addRow('turn-3', 1140, 840)
    const nav = document.createElement('nav')
    const navBtn = document.createElement('button')
    navBtn.textContent = 'Turn 1'
    nav.append(navBtn)
    h.root.append(nav)

    const mock = createMockReference('rt-root-switch')
    const lock1 = new ReadingScrollLock(h.root, 'rt-root-switch', mock.reference, () => {})
    h.scroller.scrollTop = 1400
    expect(lock1.currentMode).toBe('locked')

    // User clicks TurnNavigator to jump to Turn 1 (top = 0).
    navBtn.click()
    h.scroller.scrollTop = 0
    expect(h.getRawTop()).toBe(0)
    vi.advanceTimersByTime(550)
    expect(lock1.currentMode).toBe('locked')

    // User scrolls to turn-2 (scrollTop = 520), then switches away (dispose).
    h.simulateUserScroll(520)
    lock1.dispose()

    // While user is away, 2 new turns arrive below (scrollHeight grows to 3200, seq advances).
    h.setScrollHeight(3200)
    h.addRow('turn-4', 2000, 1180)
    mock.pushEvent(10, 'assistant/final')

    // User switches back to this member pane (new ReadingScrollLock instance).
    // Even if scroller starts at 0 or ChatView tries to jump to the new bottom (2600),
    // ReadingScrollLock restores the user right back to turn-2 (520) and shows 'new' pill!
    h.simulateUserScroll(0)
    const lock2 = new ReadingScrollLock(h.root, 'rt-root-switch', mock.reference, () => {})
    expect(h.getRawTop()).toBe(520)
    expect(lock2.currentMode).toBe('locked')
    expect(lock2.state).toBe('new')

    h.scroller.scrollTop = 2600
    expect(h.getRawTop()).toBe(520)

    lock2.dispose()
    // Native descriptors are cleanly restored after dispose.
    h.scroller.scrollTop = 2600
    expect(h.getRawTop()).toBe(2600)
    h.cleanup()
  })

  it('renders the floating pill in SessionPane and jumps to bottom on click', async () => {
    const mock = createMockReference('rt-root-pane')
    let scrollerEl!: HTMLDivElement
    let scrollHeight = 1200
    let rawTop = 0
    const clientHeight = 600

    const ui = {
      t: (k: keyof typeof en.ui) => en.ui[k],
      retain: () => mock.reference,
      sessionList: { getSnapshot: () => ({ phase: 'ready', byId: {} }), subscribe: () => () => {} },
      SessionProvider: ({ children }: { children: unknown }) => children,
      chat: () => (
        <div
          data-conversation-scroll=""
          ref={(el) => {
            if (!el || el === scrollerEl) return
            scrollerEl = el
            Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => clientHeight })
            Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => scrollHeight })
            Object.defineProperty(el, 'scrollTop', {
              configurable: true,
              enumerable: true,
              get: () => rawTop,
              set: (v: number) => {
                rawTop = Math.max(0, Math.min(Math.max(0, scrollHeight - clientHeight), Number(v)))
              },
            })
            el.getBoundingClientRect = () =>
              ({ top: 0, bottom: 600, left: 0, right: 800, width: 800, height: 600, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect
          }}
        >
          <div data-chat-flow="">
            <div data-chat-anchor-key="m-1">Hello</div>
          </div>
        </div>
      ),
    } as unknown as Ui

    render(
      <Client.Provider value={ui}>
        <SessionPane target={sessionTarget('rt-root-pane')} />
      </Client.Provider>,
    )

    await screen.findByText('Hello')
    // Initial landing to bottom (600) succeeds and engages lock.
    act(() => {
      scrollerEl.scrollTop = 600
    })
    expect(rawTop).toBe(600)

    // New content grows below and ChatView attempts auto-follow -> blocked, pill appears!
    act(() => {
      scrollHeight = 2000
      mock.setState({ running: true })
      mock.pushEvent(2, 'assistant/delta')
      scrollerEl.scrollTop = 1400
    })
    expect(rawTop).toBe(600)
    const pill = await screen.findByRole('button', { name: en.ui.scrollGenerating })
    expect(pill).toBeTruthy()

    // Clicking the pill jumps to bottom and hides the pill.
    fireEvent.click(pill)
    expect(rawTop).toBe(1400)
    expect(screen.queryByRole('button', { name: en.ui.scrollGenerating })).toBeNull()
  })

  it('keeps the clicked file card in place when the right sidebar opens (narrows) and closes (widens back)', () => {
    const h = createScrollerHarness({ clientWidth: 1000, clientHeight: 600, scrollHeight: 4000, initialTop: 0 })
    const rowAbove = h.addRow('turn-1', 0, 2900)
    const cardRow = h.addRow('turn-2', 3000, 80, 'turn-tail', 'data-changed-files')
    const linkBtn = document.createElement('button')
    linkBtn.textContent = 'keyword-radar-editable.html'
    cardRow.append(linkBtn)
    h.addRow('turn-3', 3120, 860)

    const mock = createMockReference('rt-root-reflow')
    const lock = new ReadingScrollLock(h.root, 'rt-root-reflow', mock.reference, () => {})

    // Settle initial open, then user scrolls to 2600 so cardRow is at screen offset 400 (3000 - 2600).
    h.scroller.scrollTop = 3400
    h.simulateUserScroll(2600)
    expect(cardRow.getBoundingClientRect().top - h.scroller.getBoundingClientRect().top).toBe(400)

    // User clicks the HTML file card -> right sidebar slides open, shrinking width 1000 -> 560.
    // Narrower lines cause content above to grow from 2900px -> 5300px (+2400px reflow).
    linkBtn.click()
    h.setClientWidth(560)
    h.setRowGeometry(rowAbove, 0, 5300)
    h.setRowGeometry(cardRow, 5400, 80)
    h.setScrollHeight(6400)
    lock.handleWidthReflow()

    // scrollTop compensates to 5000 so cardRow stays right at offset 400 (zero jump!).
    expect(h.getRawTop()).toBe(5000)
    expect(cardRow.getBoundingClientRect().top - h.scroller.getBoundingClientRect().top).toBe(400)
    // Simulate browser firing async scroll event after our programmatic realignment.
    h.scroller.dispatchEvent(new Event('scroll'))

    // User closes the right sidebar -> width expands 560 -> 1000, reflowing content back to original heights.
    h.setClientWidth(1000)
    h.setRowGeometry(rowAbove, 0, 2900)
    h.setRowGeometry(cardRow, 3000, 80)
    h.setScrollHeight(4000)
    lock.handleWidthReflow()

    // scrollTop returns to the EXACT original position (2600) and cardRow is right back at offset 400!
    expect(h.getRawTop()).toBe(2600)
    expect(cardRow.getBoundingClientRect().top - h.scroller.getBoundingClientRect().top).toBe(400)

    lock.dispose()
    h.cleanup()
  })

  it('preserves fractional reading line inside a tall straddling paragraph across right-sidebar open and close', () => {
    const h = createScrollerHarness({ clientWidth: 1000, clientHeight: 600, scrollHeight: 4000, initialTop: 0 })
    const above = h.addRow('turn-1', 0, 2780)
    const tallPara = h.addRow('turn-2', 2800, 400)
    h.addRow('turn-3', 3220, 760)

    const mock = createMockReference('rt-root-straddle')
    const lock = new ReadingScrollLock(h.root, 'rt-root-straddle', mock.reference, () => {})
    h.scroller.scrollTop = 3400

    // User is reading exactly 50% into tallPara (scrollTop = 3000 -> top = -200, height = 400, ratio = 0.5).
    h.simulateUserScroll(3000)

    // Right sidebar opens (width 1000 -> 560): above grows to 4780, tallPara starts at 4800 and reflows to 720px tall.
    h.setClientWidth(560)
    h.setRowGeometry(above, 0, 4780)
    h.setRowGeometry(tallPara, 4800, 720)
    h.setScrollHeight(6600)
    lock.handleWidthReflow()

    // Exact 50% line of tallPara is 4800 + 0.5 * 720 = 5160!
    expect(h.getRawTop()).toBe(5160)
    h.scroller.dispatchEvent(new Event('scroll'))

    // Right sidebar closes (width 560 -> 1000): content reflows back to original geometry.
    h.setClientWidth(1000)
    h.setRowGeometry(above, 0, 2780)
    h.setRowGeometry(tallPara, 2800, 400)
    h.setScrollHeight(4000)
    lock.handleWidthReflow()

    // Exact original pixel restored (3000)!
    expect(h.getRawTop()).toBe(3000)

    lock.dispose()
    h.cleanup()
  })
})
