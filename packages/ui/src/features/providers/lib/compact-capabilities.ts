import type { CapabilityValues } from '@xartifact/x-herald-shared'

/** 去掉 undefined / NaN 字段，使被清空的能力在提交时真正从稀疏对象中移除。 */
export function compactCapabilities(values: CapabilityValues | undefined): CapabilityValues {
  return Object.fromEntries(
    Object.entries(values ?? {}).filter(
      ([, value]) => value !== undefined && !(typeof value === 'number' && Number.isNaN(value)),
    ),
  ) as CapabilityValues
}
