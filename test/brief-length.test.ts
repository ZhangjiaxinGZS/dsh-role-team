import { expect, it } from 'vitest'
import { BRIEF_RAW_LIMIT, BRIEF_UNIT_LIMIT, countBriefUnits } from '../src/shared/brief-length.js'
import { runtimeMethods } from '../src/shared/runtime.js'

it.each([
  ['全局目标。かな カナ 한국 𠮷', 11],
  ["Don't change 12 targets; déjà ready.", 6],
  ['正文API v1.2.3 ready. Next step!', 9],
  ['**确认** [report](https://example.org/a?q=1#b)，保留。', 5],
  ['[report](https://example.org/plan_(draft)) after', 2],
  ['[release](docs/plan.md#details) and [local](http://192.168.1.31:8787)', 3],
  ['http://localhost:80/a file:///tmp/据.csv mailto:a+b@example.org ops.qa+1@example.co.uk ftp://a.b/file http://[::1]:8787/?q[]=1', 0],
  ['(/Users/zjx/Desktop/thunder-lake/哥飞节日站分析/work/a.json)，继续', 2],
  ['~/docs/result ./目录/文件 ../notes docs/qa-gate.md docs/ 资料/报告.csv', 0],
  [String.raw`C:\data\报告.txt "C:\My Files\report.txt" ` + '`/my files/data.txt`', 0],
  ['boothflick.com, gefei.thunderlake-zz.workers.dev/a?b=1 localhost:8787 127.0.0.1:9999 [::1]:8080', 0],
  ['Done.Next step. Version 2.4.1', 7],
  ['1. **Goal**\n- [x] Done\n- [ ] Pending', 3],
  ['# ** > | - …，。；：！？ / ( ) [ ]', 0],
] as const)('counts %s', (text, expected) => {
  expect(countBriefUnits(text)).toBe(expected)
})

it.each([
  ['目标/规矩/决定', 6], ['桌面/手机交互', 6], ['read/write', 2], ['120/120', 2],
  ['src/host/中文', 4], ['目标/next/步骤', 5], ['read/write.', 2],
  ['/Users/zjx/Desktop/thunder-lake/哥飞节日站分析/work/a.json', 0],
  ['/games/minellion', 0], ['./docs/guide.md', 0], ['../目录/清单', 0], ['~/清单', 0],
  [String.raw`C:\目录\文件`, 0], [String.raw`docs\清单.md`, 0],
  ['docs/qa-gate.md', 0], ['src/host/briefs.ts', 0], ['work/清单.json', 0],
  ['research/wave9-adversarial-trial/', 0], ['src/host/team-runtime', 0],
] as const)('distinguishes paths from prose with or without quotes: %s', (text, expected) => {
  for (const quote of ['', '"', "'", '`']) {
    expect(countBriefUnits(quote + text + quote)).toBe(expected)
  }
})

it('separates adjacent CJK units from words in other scripts', () => {
  expect(countBriefUnits('проверка完成δοκιμή カナΕλλάδα 테스트')).toBe(10)
})

it('accepts a 1000-word brief at the raw RPC limit and rejects one more raw character', () => {
  const text = 'deliverable '.repeat(1000)
  expect(countBriefUnits(text)).toBe(BRIEF_UNIT_LIMIT)
  expect(countBriefUnits(text + '字')).toBe(BRIEF_UNIT_LIMIT + 1)
  expect(text.length).toBe(BRIEF_RAW_LIMIT)
  const input = {runId:'test', expectedHash:null, text}
  const schema = runtimeMethods.saveTeamBrief[0]
  expect(schema.safeParse(input).success).toBe(true)
  expect(schema.safeParse({...input, text:text + '!'}).success).toBe(false)
})
