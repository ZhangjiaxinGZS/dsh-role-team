import { useLayoutEffect, useRef, useSyncExternalStore } from 'react'
import { useNavigation } from './navigation.js'

const query = '(max-width: 768px)'
function media() {
  return typeof window === 'undefined' ? undefined : window.matchMedia?.(query)
}
function subscribe(listener: () => void) {
  const match = media()
  match?.addEventListener?.('change', listener)
  return () => match?.removeEventListener?.('change', listener)
}
export function useIsMobile() {
  return useSyncExternalStore(subscribe, () => media()?.matches ?? false, () => false)
}

/** Keep the current detail mounted when a wide, split workspace becomes a phone screen. */
export function useMobileStack(mobile: boolean, detail: 'team' | 'role', hasSelection: boolean) {
  const [screen, setScreen] = useNavigation('mobileScreen')
  const previousMobile = useRef(mobile)
  const enteringMobile = mobile && !previousMobile.current && hasSelection
  useLayoutEffect(() => {
    previousMobile.current = mobile
    if (enteringMobile) setScreen(detail)
  }, [mobile, detail, enteringMobile])
  return { listScreen: mobile && screen !== detail && !enteringMobile, setScreen }
}
