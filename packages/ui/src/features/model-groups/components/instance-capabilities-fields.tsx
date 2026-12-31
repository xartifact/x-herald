import { UseFormReturn } from 'react-hook-form'

import {
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
} from '../../../shared/components/ui/form'
import { Switch } from '../../../shared/components/ui/switch'
import { Input } from '../../../shared/components/ui/input'
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from '../../../shared/components/ui/select'

interface InstanceCapabilitiesFieldsProps {
  form: UseFormReturn<Record<string, unknown>>
}

/**
 * 模型实例能力覆盖（instance.config.capabilityOverrides）。
 *
 * 优先级链（代理请求时）：
 *   instance.config.capabilityOverrides > group.capabilities > accessModel.capabilities
 *
 * 注意：实例级覆盖只影响代理请求行为（如过滤不支持的参数），
 * 不影响 /v1/models 端点展示的 capabilities（那是 AM/Group 级）。
 */
export function InstanceCapabilitiesFields({ form }: InstanceCapabilitiesFieldsProps) {
  return (
    <div className="space-y-4 pt-4 border-t">
      <div>
        <h4 className="text-sm font-medium">能力覆盖</h4>
        <p className="text-xs text-muted-foreground">
          覆盖模型组的默认能力声明。能力探测不会改写这些设置。
        </p>
      </div>

      <FormField
        control={form.control}
        name="config.routerModel"
        render={({ field }) => (
          <FormItem className="flex items-center justify-between gap-4">
            <div>
              <FormLabel>优先使用已加载的多模态模型</FormLabel>
              <FormDescription>
                仅适用于 llama.cpp Router。能力路由会读取上游模型清单，未加载的实例仍可冷启动。
              </FormDescription>
            </div>
            <FormControl>
              <Switch checked={field.value === true} onCheckedChange={field.onChange} />
            </FormControl>
          </FormItem>
        )}
      />
      <div className="grid grid-cols-2 gap-4">
        {[
          ['streaming', '流式输出'],
          ['functionCalling', '函数调用'],
          ['vision', '视觉能力'],
          ['fim', '中间补全（FIM）'],
          ['jsonMode', 'JSON 模式'],
        ].map(([key, label]) => (
          <FormField
            key={key}
            control={form.control}
            name={`config.capabilityOverrides.${key}`}
            render={({ field }) => (
              <FormItem>
                <FormLabel>{label}</FormLabel>
                <Select
                  value={
                    field.value === undefined ? 'inherit' : field.value ? 'enabled' : 'disabled'
                  }
                  onValueChange={(value) =>
                    field.onChange(value === 'inherit' ? undefined : value === 'enabled')
                  }
                >
                  <FormControl>
                    <SelectTrigger>
                      <SelectValue />
                    </SelectTrigger>
                  </FormControl>
                  <SelectContent>
                    <SelectItem value="inherit">继承模型组</SelectItem>
                    <SelectItem value="enabled">启用</SelectItem>
                    <SelectItem value="disabled">禁用</SelectItem>
                  </SelectContent>
                </Select>
              </FormItem>
            )}
          />
        ))}
      </div>

      <div className="grid grid-cols-2 gap-4">
        <FormField
          control={form.control}
          name="config.capabilityOverrides.maxTokens"
          render={({ field }) => (
            <FormItem>
              <FormLabel>最大输出 Tokens</FormLabel>
              <FormControl>
                <Input
                  type="number"
                  min={1}
                  placeholder="4096"
                  {...field}
                  value={field.value ?? ''}
                  onChange={(e) =>
                    field.onChange(
                      e.target.value === '' ? undefined : parseInt(e.target.value) || undefined,
                    )
                  }
                />
              </FormControl>
              <FormDescription>覆盖组级默认值</FormDescription>
            </FormItem>
          )}
        />
        <FormField
          control={form.control}
          name="config.capabilityOverrides.contextWindow"
          render={({ field }) => (
            <FormItem>
              <FormLabel>上下文窗口</FormLabel>
              <FormControl>
                <Input
                  type="number"
                  min={1}
                  placeholder="128000"
                  {...field}
                  value={field.value ?? ''}
                  onChange={(e) =>
                    field.onChange(
                      e.target.value === '' ? undefined : parseInt(e.target.value) || undefined,
                    )
                  }
                />
              </FormControl>
              <FormDescription>覆盖组级默认值</FormDescription>
            </FormItem>
          )}
        />
      </div>
    </div>
  )
}
