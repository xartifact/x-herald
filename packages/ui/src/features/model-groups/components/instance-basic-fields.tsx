import { UseFormReturn } from 'react-hook-form'

import { MODEL_TYPES, PROTOCOL_OPTIONS } from '@xartifact/x-herald-shared'
import type { ModelGroup, Provider } from '@xartifact/x-herald-shared'
import { MultiSelect } from '../../../shared/components/multi-select'
import { toGroupMultiSelectOptions } from '../lib/group-options'
import {
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '../../../shared/components/ui/form'
import { Input } from '../../../shared/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../../shared/components/ui/select'
const AUTO_PROTOCOL = 'auto'

// Record<string, any> defined locally // TODO(6): from apps/web

interface InstanceBasicFieldsProps {
  form: UseFormReturn<Record<string, any>>
  providers: Provider[]
  groups?: ModelGroup[]
}

export function InstanceBasicFields({ form, providers, groups = [] }: InstanceBasicFieldsProps) {
  const groupOptions = toGroupMultiSelectOptions(groups)
  const providerId = form.watch('providerId') as string | undefined
  const enabledProtocols = PROTOCOL_OPTIONS.filter(
    (p) => providers.find((x) => x.id === providerId)?.protocols?.[p.value]?.enabled,
  )
  return (
    <div className="space-y-4">
      <FormField
        control={form.control}
        name="providerId"
        render={({ field }) => (
          <FormItem>
            <FormLabel>供应商 *</FormLabel>
            <Select onValueChange={field.onChange} value={field.value}>
              <FormControl>
                <SelectTrigger>
                  <SelectValue placeholder="选择供应商" />
                </SelectTrigger>
              </FormControl>
              <SelectContent>
                {providers.map((provider) => (
                  <SelectItem key={provider.id} value={provider.id}>
                    {provider.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <FormMessage />
          </FormItem>
        )}
      />

      <div className="grid grid-cols-2 gap-4 items-start">
        <FormField
          control={form.control}
          name="modelType"
          render={({ field }) => (
            <FormItem>
              <FormLabel>模型类型 / Model Type *</FormLabel>
              <Select
                value={field.value}
                onValueChange={(next) => {
                  field.onChange(next)
                  const suggested = MODEL_TYPES.find((t) => t.value === next)
                  const suggestedProtocol =
                    suggested && 'suggestedProtocol' in suggested
                      ? suggested.suggestedProtocol
                      : null
                  if (
                    suggestedProtocol &&
                    enabledProtocols.some((p) => p.value === suggestedProtocol)
                  ) {
                    form.setValue('protocol', suggestedProtocol, { shouldDirty: true })
                  }
                }}
              >
                <FormControl>
                  <SelectTrigger>
                    <SelectValue placeholder="选择模型类型" />
                  </SelectTrigger>
                </FormControl>
                <SelectContent>
                  {MODEL_TYPES.map((t) => (
                    <SelectItem key={t.value} value={t.value}>
                      {t.labelZh} / {t.labelEn}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <FormDescription>
                {MODEL_TYPES.find((t) => t.value === field.value)?.descriptionZh}
              </FormDescription>
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="protocol"
          render={({ field }) => (
            <FormItem>
              <FormLabel>绑定协议 / Protocol</FormLabel>
              <Select
                value={field.value ?? AUTO_PROTOCOL}
                onValueChange={(next) => field.onChange(next === AUTO_PROTOCOL ? null : next)}
                disabled={!providerId}
              >
                <FormControl>
                  <SelectTrigger>
                    <SelectValue placeholder="选择协议" />
                  </SelectTrigger>
                </FormControl>
                <SelectContent>
                  <SelectItem value={AUTO_PROTOCOL}>自动 / Auto</SelectItem>
                  {enabledProtocols.map((p) => (
                    <SelectItem key={p.value} value={p.value}>
                      {p.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <FormDescription>仅可选择供应商已启用的协议；自动 = 按客户端协议选择</FormDescription>
              <FormMessage />
            </FormItem>
          )}
        />
      </div>

      <div className="grid grid-cols-2 gap-4">
        <FormField
          control={form.control}
          name="name"
          render={({ field }) => (
            <FormItem>
              <FormLabel>实例名称 *</FormLabel>
              <FormControl>
                <Input placeholder="OpenAI GPT-4" {...field} />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="actualModelName"
          render={({ field }) => (
            <FormItem>
              <FormLabel>实际模型名称 *</FormLabel>
              <FormControl>
                <Input placeholder="gpt-4-turbo-preview" {...field} />
              </FormControl>
              <FormDescription>供应商 API 中的模型名称</FormDescription>
              <FormMessage />
            </FormItem>
          )}
        />
      </div>

      <div className="grid grid-cols-2 gap-4 items-start">
        <FormField
          control={form.control}
          name="weight"
          render={({ field }) => (
            <FormItem>
              <FormLabel>权重</FormLabel>
              <FormControl>
                <Input
                  type="number"
                  min={0}
                  {...field}
                  onChange={(e) =>
                    field.onChange(e.target.value === '' ? undefined : Number(e.target.value))
                  }
                />
              </FormControl>
              <FormDescription>用于加权路由</FormDescription>
              <FormMessage />
            </FormItem>
          )}
        />
        <div aria-hidden="true" />
      </div>

      {groupOptions.length > 0 && (
        <FormField
          control={form.control}
          name="groupIds"
          render={({ field }) => (
            <FormItem>
              <FormLabel>加入的模型组</FormLabel>
              <FormControl>
                <MultiSelect
                  options={groupOptions}
                  selected={(field.value as string[]) ?? []}
                  onChange={(v) => field.onChange(v)}
                  placeholder="选择模型组..."
                  searchPlaceholder="搜索模型组..."
                  emptyText="无匹配的模型组"
                />
              </FormControl>
              <FormDescription>一个实例可加入多个模型组</FormDescription>
              <FormMessage />
            </FormItem>
          )}
        />
      )}
    </div>
  )
}
