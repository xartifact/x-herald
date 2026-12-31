import { DEFAULT_MODEL_TYPE, isCapabilityApplicable } from '@xartifact/x-herald-shared'
import type {
  CapabilityKey,
  CapabilityValues,
  InstanceConfig,
  InstanceFormData,
  ModelInstance,
} from '@xartifact/x-herald-shared'

export function instanceToForm(instance?: ModelInstance): InstanceFormData {
  return {
    providerId: instance?.providerId ?? '',
    name: instance?.name ?? '',
    actualModelName: instance?.actualModelName ?? '',
    modelType: instance?.modelType ?? DEFAULT_MODEL_TYPE,
    protocol: instance?.protocol ?? null,
    description: instance?.description ?? '',
    weight: instance?.weight ?? 100,
    groupIds: instance?.groupIds ?? [],
    config: instance?.config ?? undefined,
    costPer1kTokens: {
      input: 0,
      output: 0,
      ...instance?.costPer1kTokens,
      _enabled: !!instance?.costPer1kTokens,
    },
  }
}

/** 只保留适用于该模型类型、且有有效值的覆盖字段；全部为空时返回 undefined。 */
function sanitizeOverrides(overrides: CapabilityValues | undefined, modelType: string) {
  const kept: Record<string, boolean | number> = {}
  for (const [key, value] of Object.entries(overrides ?? {})) {
    if (!isCapabilityApplicable(modelType, key as CapabilityKey)) continue
    if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
      kept[key] = value
    }
  }
  return Object.keys(kept).length > 0 ? (kept as CapabilityValues) : undefined
}

function sanitizeConfig(
  config: InstanceConfig | undefined,
  modelType: string,
): InstanceConfig | undefined {
  if (!config) return config
  const { capabilityOverrides, ...rest } = config
  const overrides = sanitizeOverrides(capabilityOverrides, modelType)
  return overrides ? { ...rest, capabilityOverrides: overrides } : rest
}

export function instanceFormToPayload(data: InstanceFormData) {
  const { _enabled, ...cost } = data.costPer1kTokens ?? { _enabled: false, input: 0, output: 0 }
  return {
    providerId: data.providerId,
    name: data.name.trim(),
    actualModelName: data.actualModelName.trim(),
    modelType: data.modelType,
    protocol: data.protocol,
    description: data.description,
    weight: data.weight,
    groupIds: data.groupIds ?? [],
    config: sanitizeConfig(data.config, data.modelType),
    costPer1kTokens: _enabled ? cost : null,
  }
}
