import { UseFormReturn } from 'react-hook-form'

import {
  CAPABILITY_DEFINITIONS,
  applicableCapabilityKeysForCategory,
} from '@xartifact/x-herald-shared'
import { CapabilityOverrideField } from '../../../shared/components/capability-override-field'
import { FormField } from '../../../shared/components/ui/form'

interface CapabilitiesFieldsProps {
  form: UseFormReturn<Record<string, unknown>>
}

export function CapabilitiesFields({ form }: CapabilitiesFieldsProps) {
  const category = (form.watch('category') as string | undefined) ?? ''
  const applicable = applicableCapabilityKeysForCategory(category)
  return (
    <div className="space-y-4 pt-4 border-t">
      <div>
        <h4 className="text-sm font-medium">能力覆盖 / Capability Overrides</h4>
        <p className="text-xs text-muted-foreground">
          模型组级覆盖供应商默认值，可被模型实例覆盖；不设置 = 继承供应商
        </p>
      </div>
      <div className="grid grid-cols-2 gap-4">
        {CAPABILITY_DEFINITIONS.filter((def) => applicable.includes(def.key)).map((def) => (
          <FormField
            key={def.key}
            control={form.control}
            name={`capabilities.${def.key}`}
            render={({ field }) => <CapabilityOverrideField definition={def} field={field} />}
          />
        ))}
      </div>
    </div>
  )
}
