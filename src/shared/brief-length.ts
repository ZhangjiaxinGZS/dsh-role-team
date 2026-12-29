export const CHARTER_UNIT_LIMIT = 900
export const GROUP_BRIEF_UNIT_LIMIT = 800
export const STANDING_RULES_UNIT_LIMIT = 400
export const BRIEF_UNIT_LIMIT = 1000
export const BRIEF_RAW_LIMIT = 12000
export const STANDING_RULES_RAW_LIMIT = 6000

// Stop at Markdown delimiters and CJK punctuation so adjacent prose still counts.
const url = /(?<![a-z\d+.-])(?:[a-z][a-z\d+.-]*:\/\/|mailto:)(?:[^\s<>"'`\[\]()，。；：！？、（）「」【】]|\([^\s()]*\)|\[[^\s\[\]]*\])+/giu
const email = /(?<![a-z\d._%+-])[a-z\d._%+-]+@(?:[a-z\d-]+\.)+[a-z]{2,63}\b/gi
const quotedPath = /(["'`])((?:[a-z]:[\\/]|~?\/|\.{1,2}\/|[\p{L}\p{N}_.-]+[\\/])[^\r\n"'`]*)\1/giu
const filePath = /(?<![\p{L}\p{M}\p{N}_.-])(?:[a-z]:[\\/]|~?\/|\.{1,2}\/|[\p{L}\p{M}\p{N}_.-]+[\\/])[\p{L}\p{M}\p{N}_.~@%+\\/#?&=-]*/giu
// A letter suffix distinguishes bare domains from versions. A capitalized word
// following a period (e.g. “Finished.Next”) starts a sentence, unlike a DNS suffix.
const host = /(?<![a-zA-Z0-9_.\\/-])(?:(?:[a-zA-Z0-9-]+\.)+(?:[a-z]{2,63}|[A-Z]{2,63})|localhost|(?:127\.\d{1,3}|192\.168)(?:\.\d{1,3}){2}|\[::1\])(?![a-zA-Z0-9_-])(?::\d+)?(?:[/?#][^\s<>"'`\[\]()，。；：！？、（）「」【】]*)?/gu
const listMarker = /^ {0,3}(?:[-*+]|\d{1,9}[.)])[\t ]+(?:\[[ xX]\][\t ]+)?/gm
const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}ー]/gu
const word = /[\p{L}\p{Nd}][\p{L}\p{M}\p{Nd}]*(?:['’][\p{L}\p{Nd}][\p{L}\p{M}\p{Nd}]*)*/gu

function isFilePath(candidate: string): boolean {
  if (/^(?:[a-z]:[\\/]|~?\/|\.{1,2}\/)/i.test(candidate)) return true
  const path = candidate.split(/[?#]/, 1)[0].replace(/\.+$/, '')
  if (/[\\/][^\\/]+\.[\p{L}\p{N}]+$/u.test(path)) return true
  // A single slash also separates ordinary alternatives and ratios.
  return /^[\w./-]+$/.test(path) && (path.endsWith('/') || path.indexOf('/') !== path.lastIndexOf('/'))
}

export function countBriefUnits(text: string): number {
  const prose = text.replace(listMarker, '').replace(url, ' ').replace(email, ' ')
    .replace(quotedPath, (match, _quote, path: string) => isFilePath(path) ? ' ' : match)
    .replace(host, ' ').replace(filePath, path => isFilePath(path) ? ' ' : path)
  let characters = 0
  const words = prose.normalize('NFC').replace(cjk, () => {
    characters++
    return ' '
  })
  return characters + (words.match(word)?.length ?? 0)
}
