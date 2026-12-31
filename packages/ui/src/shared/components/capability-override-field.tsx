import type { Ref } from 'react'

import type { CapabilityDefinition, CapabilitySource } from '@xartifact/x-herald-shared'
import { FormControl, FormDescription, FormItem, FormLabel } from './ui/form'
import { Input } from './ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select'

export const CAPABILITY_SOURCE_LABELS: Record<CapabilitySource, string> = {
  provider: '供应商',
  group: '模型组',
  instance: '实例',
}

export interface InheritedCapability {
  value: boolean | number
  source: CapabilitySource
}

/** 与具体表单类型无关的 RHF `field` 子集（供应商 / 模型组 / 实例表单共用）。 */
interface CapabilityFieldBinding {
  name: string
  value: unknown
  onChange: (value: boolean | number | undefined) => void
  onBlur: () => void
  ref: Ref<HTMLInputElement>
}

interface CapabilityOverrideFieldProps {
  definition: CapabilityDefinition
  field: CapabilityFieldBinding
  /** 上层解析出的继承值；undefined 表示上层均未设置 */
  inherited?: InheritedCapability
  /** 上层均未设置时的提示，默认「未设置」 */
  emptyHint?: string
}

const INHERIT = 'inherit'
const ENABLED = 'enabled'
const DISABLED = 'disabled'

function formatInherited({ value, source }: InheritedCapability): string {
  const shown = typeof value === 'boolean' ? (value ? '启用' : '禁用') : value.toLocaleString()
  return `继承值：${shown}（来自${CAPABILITY_SOURCE_LABELS[source]}）`
}

/**
 * 稀疏能力覆盖的三态控件：布尔 = 不覆盖 / 启用 / 禁用（undefined / true / false），
 * 数值 = 留空表示不覆盖。必须在 `FormField` 的 render 内使用。
 */
export function CapabilityOverrideField({
  definition,
  field,
  inherited,
  emptyHint = '未设置',
}: CapabilityOverrideFieldProps) {
  const hint = inherited ? formatInherited(inherited) : emptyHint
  return (
    <FormItem>
      <FormLabel>
        {definition.labelZh} / {definition.labelEn}
      </FormLabel>
      {definition.kind === 'boolean' ? (
        <Select
          value={field.value === undefined ? INHERIT : field.value ? ENABLED : DISABLED}
          onValueChange={(value) =>
            field.onChange(value === INHERIT ? undefined : value === ENABLED)
          }
        >
          <FormControl>
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
          </FormControl>
          <SelectContent>
            <SelectItem value={INHERIT}>不覆盖 / 继承</SelectItem>
            <SelectItem value={ENABLED}>启用</SelectItem>
            <SelectItem value={DISABLED}>禁用</SelectItem>
          </SelectContent>
        </Select>
      ) : (
        <FormControl>
          <Input
            type="number"
            min={1}
            step={1}
            placeholder={inherited ? String(inherited.value) : '不覆盖'}
            name={field.name}
            ref={field.ref}
            onBlur={field.onBlur}
            value={typeof field.value === 'number' ? field.value : ''}
            onChange={(e) => field.onChange(parseInt(e.target.value, 10) || undefined)}
          />
        </FormControl>
      )}
      <FormDescription>{hint}</FormDescription>
    </FormItem>
  )
}
