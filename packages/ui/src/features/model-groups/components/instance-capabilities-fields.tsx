import { UseFormReturn } from 'react-hook-form'

import {
  CAPABILITY_DEFINITIONS,
  applicableCapabilityKeys,
  resolveCapabilities,
} from '@xartifact/x-herald-shared'
import type { ModelGroup, Provider } from '@xartifact/x-herald-shared'
import { CapabilityOverrideField } from '../../../shared/components/capability-override-field'
import { FormField } from '../../../shared/components/ui/form'

interface InstanceCapabilitiesFieldsProps {
  form: UseFormReturn<Record<string, any>>
  providers: Provider[]
  groups?: ModelGroup[]
}

/**
 * 模型实例能力覆盖（instance.config.capabilityOverrides）。
 *
 * 三层稀疏覆盖链，逐字段后者优先：
 *   provider.capabilityDefaults < group.capabilities < instance.config.capabilityOverrides
 * 字段缺省 = 本层不覆盖、继承上层；全部未设置时网关保持透明（仅显式 false 才会拒绝）。
 * 可配置的能力随实例的模型类型而变（如 embedding 没有流式/视觉/工具调用）。
 *
 * 继承提示：未分组实例继承供应商；仅属于一个模型组时叠加该组；
 * 属于多个模型组时实际取值取决于请求命中的组，提示只显示供应商层。
 */
export function InstanceCapabilitiesFields({
  form,
  providers,
  groups = [],
}: InstanceCapabilitiesFieldsProps) {
  const modelType = (form.watch('modelType') as string | undefined) ?? ''
  const providerId = form.watch('providerId') as string | undefined
  const groupIds = (form.watch('groupIds') as string[] | undefined) ?? []

  const applicable = applicableCapabilityKeys(modelType)
  const provider = providers.find((item) => item.id === providerId)
  const singleGroup = groupIds.length === 1 ? groups.find((g) => g.id === groupIds[0]) : undefined
  const { values, sources } = resolveCapabilities(modelType, {
    provider: provider?.capabilityDefaults,
    group: singleGroup?.capabilities,
  })

  return (
    <div className="space-y-4 pt-4 border-t">
      <div>
        <h4 className="text-sm font-medium">能力覆盖 / Capability Overrides</h4>
        <p className="text-xs text-muted-foreground">
          优先级：供应商 &lt; 模型组 &lt; 模型实例；不设置 = 继承上层
        </p>
        {groupIds.length > 1 && (
          <p className="text-xs text-muted-foreground">属于多个模型组，实际按请求命中的组计算</p>
        )}
      </div>

      {applicable.length === 0 ? (
        <p className="text-sm text-muted-foreground">该模型类型没有可配置的能力</p>
      ) : (
        <div className="grid grid-cols-2 gap-4">
          {CAPABILITY_DEFINITIONS.filter((def) => applicable.includes(def.key)).map((def) => {
            const value = values[def.key]
            const source = sources[def.key]
            return (
              <FormField
                key={def.key}
                control={form.control}
                name={`config.capabilityOverrides.${def.key}`}
                render={({ field }) => (
                  <CapabilityOverrideField
                    definition={def}
                    field={field}
                    inherited={value !== undefined && source ? { value, source } : undefined}
                  />
                )}
              />
            )
          })}
        </div>
      )}
    </div>
  )
}
