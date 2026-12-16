import { expect, it } from 'bun:test'
import { compareParameters } from './request-trace'
it('compares only sampled inference parameters, including false and zero', () => {
  const input = {
    model: 'm',
    temperature: 0,
    logprobs: false,
    top_p: 1,
    messages: ['private'],
    thinking: { type: 'disabled', secret: 'private' },
  }
  const result = compareParameters(input, null, [
    { op: 'replace', path: '/temperature', value: 1 },
    { op: 'remove', path: '/top_p' },
    { op: 'add', path: '/max_tokens', value: 32 },
  ])
  expect(result).toMatchObject({
    temperature: { change: 'changed', before: 0, after: 1 },
    logprobs: { change: 'unchanged', before: false },
    thinking: { change: 'unknown' },
    top_p: { change: 'removed' },
    max_tokens: { change: 'added' },
  })
  expect(JSON.stringify(result)).not.toContain('private')
  expect(compareParameters(input, null, []).temperature.change).toBe('unchanged')
  expect(
    compareParameters(input, { model: 'm', max_completion_tokens: 32 }, null).max_completion_tokens
      .change,
  ).toBe('added')
  for (const v of [null, { truncated: true }, 'truncated'])
    expect(compareParameters(v, null, []).temperature.change).toBe('unknown')
  expect(compareParameters(input, null, null).temperature.change).toBe('unknown')
})
