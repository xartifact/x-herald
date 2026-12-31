import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import { ModelGroupCard } from './model-group-card'
import type { ModelGroup } from '@xartifact/x-herald-shared'

function makeGroup(overrides: Partial<ModelGroup> = {}): ModelGroup {
  return {
    id: 'g1',
    name: 'Agent',
    aliases: null,
    displayName: 'Agent',
    description: null,
    category: 'chat',
    capabilities: {},
    supportedProtocols: null,
    enabled: true,
    routingConfig: null,
    metadata: null,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    ...overrides,
  } as ModelGroup
}

/** The capabilities block lives on the "组配置" tab, which starts collapsed. */
async function renderSettingsTab(group: ModelGroup) {
  const utils = render(
    <ModelGroupCard
      group={group}
      instances={[]}
      onEdit={vi.fn()}
      onDelete={vi.fn()}
      onAddInstance={vi.fn()}
      onEditInstance={vi.fn()}
      onDeleteInstance={vi.fn()}
      onToggleInstance={vi.fn()}
      onReorderInstances={vi.fn()}
      getProviderName={() => 'provider'}
    />,
  )
  await userEvent.click(screen.getByRole('tab', { name: '组配置' }))
  return utils
}

describe('ModelGroupCard capabilities', () => {
  // Regression: a group created via CLI with sparse capabilities ({streaming:true})
  // used to crash the whole page on `undefined.toLocaleString()`.
  it('renders a group whose capabilities are an empty object', async () => {
    await renderSettingsTab(makeGroup({ capabilities: {} }))
    expect(screen.getByText(/上下文窗口/)).toBeTruthy()
  })

  it('renders a group whose capabilities only carry one boolean', async () => {
    await renderSettingsTab(makeGroup({ capabilities: { streaming: true } }))
    expect(screen.getByText(/上下文窗口/)).toBeTruthy()
    expect(screen.getByText(/流式输出 · 支持/)).toBeTruthy()
    expect(screen.getByText(/视觉 · 未开启/)).toBeTruthy()
  })

  it('renders a group with no capabilities at all', async () => {
    await renderSettingsTab(
      makeGroup({ capabilities: null as unknown as ModelGroup['capabilities'] }),
    )
    expect(screen.getByText(/上下文窗口/)).toBeTruthy()
  })

  it('shows real values when capabilities are complete', async () => {
    await renderSettingsTab(
      makeGroup({
        capabilities: {
          streaming: true,
          functionCalling: true,
          vision: true,
          jsonMode: false,
          fim: true,
          maxTokens: 64000,
          contextWindow: 200000,
        },
      }),
    )
    expect(screen.getByText(/200,000/)).toBeTruthy()
    expect(screen.getByText('中间补全（FIM） · 支持')).toBeTruthy()
    expect(screen.getByText(/64,000/)).toBeTruthy()
  })
})
