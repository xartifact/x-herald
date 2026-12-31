import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { useForm } from 'react-hook-form'

import type { ModelGroup, Provider } from '@xartifact/x-herald-shared'
import { Form } from '../../../shared/components/ui/form'
import { InstanceCapabilitiesFields } from './instance-capabilities-fields'

const provider = {
  id: 'p1',
  capabilityDefaults: { streaming: true, contextWindow: 4096 },
} as unknown as Provider
const group = (id: string, capabilities: ModelGroup['capabilities']) =>
  ({ id, capabilities }) as unknown as ModelGroup

function Wrapper({
  modelType,
  groupIds = [],
  groups = [],
}: {
  modelType: string
  groupIds?: string[]
  groups?: ModelGroup[]
}) {
  const form = useForm<Record<string, any>>({
    defaultValues: { modelType, providerId: 'p1', groupIds, config: {} },
  })
  return (
    <Form {...form}>
      <InstanceCapabilitiesFields form={form} providers={[provider]} groups={groups} />
    </Form>
  )
}

describe('InstanceCapabilitiesFields', () => {
  it('shows only applicable capabilities for an embedding instance', () => {
    render(<Wrapper modelType="embedding" />)

    expect(screen.getByText(/上下文窗口/)).toBeInTheDocument()
    expect(screen.queryByText(/流式输出/)).not.toBeInTheDocument()
    expect(screen.getByText('继承值：4,096（来自供应商）')).toBeInTheDocument()
  })

  it('ungrouped instances inherit from the provider', () => {
    render(<Wrapper modelType="text_generation" />)

    expect(screen.getByText('继承值：启用（来自供应商）')).toBeInTheDocument()
  })

  it('a single selected group overrides the provider in the hint', () => {
    render(
      <Wrapper
        modelType="text_generation"
        groupIds={['g1']}
        groups={[group('g1', { streaming: false })]}
      />,
    )

    expect(screen.getByText('继承值：禁用（来自模型组）')).toBeInTheDocument()
  })

  it('notes multi-group membership and falls back to the provider layer', () => {
    render(
      <Wrapper
        modelType="text_generation"
        groupIds={['g1', 'g2']}
        groups={[group('g1', { streaming: false }), group('g2', { streaming: false })]}
      />,
    )

    expect(screen.getByText('属于多个模型组，实际按请求命中的组计算')).toBeInTheDocument()
    expect(screen.getByText('继承值：启用（来自供应商）')).toBeInTheDocument()
  })
})
