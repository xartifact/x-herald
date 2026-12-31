import { UseFormReturn } from 'react-hook-form'

import { CAPABILITY_DEFINITIONS } from '@xartifact/x-herald-shared'
import { CapabilityOverrideField } from '../../../shared/components/capability-override-field'
import { FormField } from '../../../shared/components/ui/form'

import type { ProviderFormData } from './provider-form-types'

interface ProviderCapabilitiesFieldsProps {
  form: UseFormReturn<ProviderFormData>
}

/** 供应商级能力覆盖：最低优先级层，不绑定模型类型，列出全部能力。 */
export function ProviderCapabilitiesFields({ form }: ProviderCapabilitiesFieldsProps) {
  return (
    <div className="space-y-4 pt-4 border-t">
      <div>
        <h4 className="text-sm font-medium">能力覆盖 / Capability Overrides</h4>
        <p className="text-xs text-muted-foreground">
          供应商级为最低优先级，可被模型组、模型实例覆盖；不设置 = 不覆盖
        </p>
      </div>
      <div className="grid grid-cols-2 gap-4">
        {CAPABILITY_DEFINITIONS.map((def) => (
          <FormField
            key={def.key}
            control={form.control}
            name={`capabilityDefaults.${def.key}`}
            render={({ field }) => <CapabilityOverrideField definition={def} field={field} />}
          />
        ))}
      </div>
    </div>
  )
}
