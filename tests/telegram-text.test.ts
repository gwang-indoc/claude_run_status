import { expect, test } from 'claude-code/testing'

import { completedMessage, startedMessage } from '../hooks/telegram'

test('the two messages name the project and nothing else', () => {
  expect(startedMessage('run_status')).toBe('🚀 run_status · Claude Code started')
  expect(completedMessage('run_status')).toBe('✅ run_status · Claude Code completed')
})
