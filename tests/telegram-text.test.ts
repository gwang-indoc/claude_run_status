import { expect, test } from 'claude-code/testing'

import { buildMessages, CHUNK_LIMIT, formatDuration } from '../hooks/telegram'

test('formats durations', () => {
  expect(formatDuration(45_400)).toBe('45s')
  expect(formatDuration(252_000)).toBe('4m 12s')
  expect(formatDuration(3_780_000)).toBe('1h 03m')
})

const RUN = { project: 'run_status', durationMs: 252_000, isAborted: false }

test('a short reply is one message under a header', () => {
  expect(buildMessages({ ...RUN, answer: 'All done.' })).toEqual(['✅ run_status · 4m 12s\n\nAll done.'])
})

test('an interrupted run and an empty reply are labelled', () => {
  expect(buildMessages({ ...RUN, isAborted: true, answer: '' })).toEqual(['⏹ run_status · 4m 12s\n\n(no reply text)'])
})

test('a long reply splits at a line break', () => {
  const answer = `${'a'.repeat(3000)}\n${'b'.repeat(3000)}`
  const out = buildMessages({ ...RUN, answer })
  expect(out.length).toBe(2)
  expect(out[0]!.endsWith('a')).toBe(true)
  expect(out[1]).toBe('b'.repeat(3000))
})

test('a reply with no line breaks splits hard and truncates after three messages', () => {
  const out = buildMessages({ ...RUN, answer: 'x'.repeat(20_000) })
  expect(out.length).toBe(3)
  for (const m of out) expect(m.length <= CHUNK_LIMIT).toBe(true)
  expect(out[2]!.endsWith('… (truncated)')).toBe(true)
})

test('a split never lands inside an emoji', () => {
  const out = buildMessages({ ...RUN, answer: '💃'.repeat(5000) })
  for (const m of out.slice(0, 2)) {
    const last = m.charCodeAt(m.length - 1)
    expect(last >= 0xd800 && last <= 0xdbff).toBe(false)
  }
})
