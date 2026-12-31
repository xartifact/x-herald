import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { useForm } from 'react-hook-form'
import type { UseFormReturn } from 'react-hook-form'

import { Form } from '../../../shared/components/ui/form'
import { CapabilitiesFields } from './capabilities-fields'

function Wrapper({ category }: { category: string }) {
  const form = useForm({ defaultValues: { category, capabilities: { contextWindow: 8192 } } })
  return (
    <Form {...form}>
      <CapabilitiesFields form={form as unknown as UseFormReturn<Record<string, unknown>>} />
    </Form>
  )
}

describe('CapabilitiesFields', () => {
  it('shows only the context window for system_one groups', () => {
    render(<Wrapper category="system_one" />)

    expect(screen.getByText(/上下文窗口/)).toBeInTheDocument()
    expect(screen.queryByText(/流式输出/)).not.toBeInTheDocument()
    expect(screen.queryByText(/视觉输入/)).not.toBeInTheDocument()
  })

  it('shows every capability for chat groups with three-state selects', () => {
    render(<Wrapper category="chat" />)

    expect(screen.getByText(/流式输出/)).toBeInTheDocument()
    expect(screen.getByText(/视觉输入/)).toBeInTheDocument()
    expect(screen.getAllByText('不覆盖 / 继承').length).toBeGreaterThan(0)
  })
})
