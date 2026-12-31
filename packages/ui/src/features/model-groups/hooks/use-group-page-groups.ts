import { zodResolver } from '@hookform/resolvers/zod'
import { groupFormSchema } from './management-form-schema'
import { useState } from 'react'

import { useForm } from 'react-hook-form'

import type { GroupFormData } from '@xartifact/x-herald-ui'
import {
  CAPABILITY_DEFINITIONS,
  applicableCapabilityKeysForCategory,
  type CapabilityKey,
  type ModelCapabilities,
  type ModelGroup,
} from '@xartifact/x-herald-shared'
import {
  useModelGroups,
  useCreateModelGroup,
  useUpdateModelGroup,
  useDeleteModelGroup,
} from './use-model-groups'

const CAPABILITY_KEYS: readonly string[] = CAPABILITY_DEFINITIONS.map((def) => def.key)

/**
 * 去掉不适用于该分类的能力字段与无效值；非能力的额外键（cost / headers /
 * thinking_level_map 等）原样保留。
 */
function sanitizeGroupCapabilities(capabilities: ModelCapabilities, category: string) {
  const applicable = applicableCapabilityKeysForCategory(category)
  const result: ModelCapabilities = {}
  for (const [key, value] of Object.entries(capabilities)) {
    if (!CAPABILITY_KEYS.includes(key)) {
      result[key] = value
    } else if (
      applicable.includes(key as CapabilityKey) &&
      (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)))
    ) {
      result[key] = value
    }
  }
  return result
}

export function useGroupPageGroups() {
  const [editingGroupId, setEditingGroupId] = useState<string | null>(null)
  const [groupDialogOpen, setGroupDialogOpen] = useState(false)

  const {
    data: groups = [],
    isLoading: groupsLoading,
    error: groupsError,
    refetch: refetchGroups,
  } = useModelGroups()
  const createGroup = useCreateModelGroup()
  const updateGroup = useUpdateModelGroup()
  const deleteGroup = useDeleteModelGroup()

  const groupForm = useForm<GroupFormData>({
    resolver: zodResolver(groupFormSchema),
    defaultValues: {
      name: '',
      aliases: '',
      displayName: '',
      description: '',
      category: 'chat',
      capabilities: {},
      routingStrategy: 'priority',
      fallbackEnabled: true,
    },
  })

  const handleAddGroup = () => {
    setEditingGroupId(null)
    groupForm.reset()
    setGroupDialogOpen(true)
  }

  const handleEditGroup = (group: ModelGroup) => {
    setEditingGroupId(group.id)
    groupForm.reset({
      name: group.name,
      aliases: group.aliases?.join(', ') || '',
      displayName: group.displayName,
      description: group.description || '',
      category: group.category as GroupFormData['category'],
      capabilities: group.capabilities,
      routingStrategy: group.routingConfig?.strategy ?? 'priority',
      fallbackEnabled: group.routingConfig?.fallbackEnabled ?? true,
    })
    setGroupDialogOpen(true)
  }

  const handleDeleteGroup = async (id: string, name: string) => {
    if (
      !confirm(`确定要删除模型组 "${name}" 吗？

此操作不可撤销。`)
    )
      return
    await deleteGroup.mutateAsync(id)
  }

  const onGroupSubmit = async (data: GroupFormData) => {
    const aliases = data.aliases
      ? data.aliases
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : []
    const payload = {
      name: data.name,
      aliases,
      displayName: data.displayName,
      description: data.description,
      category: data.category,
      capabilities: sanitizeGroupCapabilities(data.capabilities, data.category),
      routingConfig: {
        ...groups.find((group) => group.id === editingGroupId)?.routingConfig,
        strategy: data.routingStrategy,
        fallbackEnabled: data.fallbackEnabled,
      },
    }
    try {
      if (editingGroupId) {
        await updateGroup.mutateAsync({ id: editingGroupId, data: payload })
      } else {
        await createGroup.mutateAsync(payload)
      }
      setGroupDialogOpen(false)
      setEditingGroupId(null)
      groupForm.reset()
    } catch {
      // Mutation shows the error; retain the edited values.
    }
  }

  return {
    groups,
    groupsLoading,
    groupsError,
    refetchGroups,
    editingGroupId,
    groupDialogOpen,
    setGroupDialogOpen,
    groupForm,
    groupSubmitPending: createGroup.isPending || updateGroup.isPending,
    handleAddGroup,
    handleEditGroup,
    handleDeleteGroup,
    onGroupSubmit,
  }
}
