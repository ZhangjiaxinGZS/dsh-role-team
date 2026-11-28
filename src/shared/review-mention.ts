export const reviewSource = 'role-team-review'

export function reviewMention(title: string, runId: string) {
  const label = title.replace(/[\\[\]]/gu, '\\$&').replaceAll('dsh-session:', 'dsh-session\\:').replace(/[\r\n]+/gu, ' ')
  return `@[${label}](role-team-review:${runId})`
}

export function nextReviewMention(text: string, from: number) {
  const token = /@\[((?:\\[\\\[\]:]|[^\\\[\]\r\n])+)\]\(role-team-review:([\w-]{1,128})\)/gu
  token.lastIndex = from
  const m = token.exec(text)
  if (m) return { start: m.index, end: token.lastIndex, label: m[1].replace(/\\([\\\[\]:])/gu, '$1'), runId: m[2] }
}
