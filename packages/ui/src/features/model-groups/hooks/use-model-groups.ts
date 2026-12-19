import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'

import { get, post, put, del as deleteRequest, patch } from '../../../shared/lib/api-client'

import type {
  ApiResponse,
  AttachInstancesResult,
  InstanceCost,
  InstanceTestResult,
  ModelGroup,
  ModelGroupDetail,
  ModelInstance,
  RoutingConfig,
} from '@xartifact/x-herald-shared'

// ── Query key factory ──────────────────────────────────────────────

export const modelGroupKeys = {
  all: ['model-groups'] as const,
  lists: () => [...modelGroupKeys.all, 'list'] as const,
  list: (filters: string) => [...modelGroupKeys.lists(), { filters }] as const,
  details: () => [...modelGroupKeys.all, 'detail'] as const,
  detail: (id: string) => [...modelGroupKeys.details(), id] as const,
  instances: () => [...modelGroupKeys.all, 'instances'] as const,
}

// ── Model Group CRUD ───────────────────────────────────────────────

export function useModelGroups() {
  return useQuery({
    queryKey: modelGroupKeys.lists(),
    queryFn: async () => {
      const response = await get<ApiResponse<ModelGroup[]>>('/api/model-groups', {
        extractData: false,
      })
      if (!response.success) throw new Error(response.error || '获取模型组失败')
      return response.data
    },
  })
}

export function useModelGroup(id: string) {
  return useQuery({
    queryKey: modelGroupKeys.detail(id),
    queryFn: async () => {
      const response = await get<ApiResponse<ModelGroupDetail>>(`/api/model-groups/${id}`, {
        extractData: false,
      })
      if (!response.success) throw new Error(response.error || '获取模型组详情失败')
      return response.data
    },
    enabled: !!id,
  })
}

export interface CreateModelGroupData {
  name: string
  displayName: string
  description?: string
  category?: string
  capabilities?: ModelGroup['capabilities']
  supportedProtocols?: string[]
  routingConfig?: RoutingConfig
  metadata?: Record<string, unknown>
}

export function useCreateModelGroup() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (data: CreateModelGroupData) => {
      const response = await post<ApiResponse<ModelGroup>>('/api/model-groups', data, {
        extractData: false,
      })
      if (!response.success) throw new Error(response.error || '创建模型组失败')
      return response.data
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: modelGroupKeys.lists() })
      toast.success('模型组创建成功')
    },
    onError: (error: Error) => {
      toast.error(error.message)
    },
  })
}

export interface UpdateModelGroupVars {
  id: string
  data: Partial<Omit<CreateModelGroupData, 'name'> & { name: string }>
}

export function useUpdateModelGroup() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({ id, data }: UpdateModelGroupVars) => {
      const response = await put<ApiResponse<ModelGroup>>(`/api/model-groups/${id}`, data, {
        extractData: false,
      })
      if (!response.success) throw new Error(response.error || '更新模型组失败')
      return response.data
    },
    onSuccess: (_, variables) => {
      queryClient.invalidateQueries({ queryKey: modelGroupKeys.lists() })
      queryClient.invalidateQueries({ queryKey: modelGroupKeys.detail(variables.id) })
      toast.success('模型组更新成功')
    },
    onError: (error: Error) => {
      toast.error(error.message)
    },
  })
}

export function useDeleteModelGroup() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (id: string) => {
      const response = await deleteRequest<ApiResponse<ModelGroup>>(`/api/model-groups/${id}`, {
        extractData: false,
      })
      if (!response.success) throw new Error(response.error || '删除模型组失败')
      return response.data
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: modelGroupKeys.lists() })
      queryClient.invalidateQueries({ queryKey: modelGroupKeys.instances() })
      toast.success('模型组删除成功')
    },
    onError: (error: Error) => {
      toast.error(error.message)
    },
  })
}

export function useToggleModelGroup() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (id: string) => {
      const response = await patch<ApiResponse<ModelGroup>>(
        `/api/model-groups/${id}/toggle`,
        undefined,
        { extractData: false },
      )
      if (!response.success) throw new Error(response.error || '切换状态失败')
      return response.data
    },
    onSuccess: (_, id) => {
      queryClient.invalidateQueries({ queryKey: modelGroupKeys.lists() })
      queryClient.invalidateQueries({ queryKey: modelGroupKeys.detail(id) })
    },
    onError: (error: Error) => {
      toast.error(error.message)
    },
  })
}

// ── Model Instance CRUD ────────────────────────────────────────────

export function useModelInstances() {
  return useQuery({
    queryKey: modelGroupKeys.instances(),
    queryFn: async () => {
      const response = await get<ApiResponse<ModelInstance[]>>('/api/model-groups/instances', {
        extractData: false,
      })
      if (!response.success) throw new Error(response.error || '获取模型实例列表失败')
      return response.data
    },
  })
}

export function useReorderInstances() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({ groupId, instanceIds }: { groupId: string; instanceIds: string[] }) => {
      const response = await put<ApiResponse<null>>(
        `/api/model-groups/groups/${groupId}/instances/reorder`,
        { instanceIds },
        { extractData: false },
      )
      if (!response.success) throw new Error(response.error || '更新组内顺序失败')
    },
    // 乐观更新：拖拽即时生效；失败回滚，成功由 invalidate 以服务端顺序兜底
    onMutate: async ({ groupId, instanceIds }) => {
      await queryClient.cancelQueries({ queryKey: modelGroupKeys.instances() })
      const previous = queryClient.getQueryData<ModelInstance[]>(modelGroupKeys.instances())
      queryClient.setQueryData<ModelInstance[]>(modelGroupKeys.instances(), (old) => {
        if (!old) return old
        const rank = new Map(instanceIds.map((id, i) => [id, i]))
        return old.map((instance) =>
          rank.has(instance.id)
            ? {
                ...instance,
                groupPriorities: { ...instance.groupPriorities, [groupId]: rank.get(instance.id)! },
              }
            : instance,
        )
      })
      return { previous }
    },
    onError: (error: Error, _vars, context) => {
      if (context?.previous) {
        queryClient.setQueryData(modelGroupKeys.instances(), context.previous)
      }
      toast.error(error.message)
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: modelGroupKeys.instances() })
    },
  })
}

export interface CreateInstanceData {
  groupIds?: string[]
  groupId?: string | null
  providerId: string
  name: string
  actualModelName: string
  description?: string
  weight?: number
  costPer1kTokens?: InstanceCost | null
  config?: ModelInstance['config']
}

export function useCreateModelInstance() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async (data: CreateInstanceData) => {
      const response = await post<ApiResponse<ModelInstance>>('/api/model-groups/instances', data, {
        extractData: false,
      })
      if (!response.success) throw new Error(response.error || '创建模型实例失败')
      return response.data
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: modelGroupKeys.instances() })
      toast.success('模型实例创建成功')
    },
    onError: (error: Error) => {
      toast.error(error.message)
    },
  })
}

export interface UpdateInstanceVars {
  id: string
  data: Partial<Omit<CreateInstanceData, 'groupId'> & { groupIds: string[] }>
}

export function useUpdateModelInstance() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({ id, data }: UpdateInstanceVars) => {
      const response = await put<ApiResponse<ModelInstance>>(
        `/api/model-groups/instances/${id}`,
        data,
        { extractData: false },
      )
      if (!response.success) throw new Error(response.error || '更新模型实例失败')
      return response.data
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: modelGroupKeys.instances() })
      toast.success('模型实例更新成功')
    },
    onError: (error: Error) => {
      toast.error(error.message)
    },
  })
}

export function useDeleteModelInstance() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({ id }: { id: string }) => {
      const response = await deleteRequest<ApiResponse<ModelInstance>>(
        `/api/model-groups/instances/${id}`,
        { extractData: false },
      )
      if (!response.success) throw new Error(response.error || '删除模型实例失败')
      return response.data
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: modelGroupKeys.instances() })
      toast.success('模型实例删除成功')
    },
    onError: (error: Error) => {
      toast.error(error.message)
    },
  })
}

export function useSetInstanceGroups() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({ id, groupIds }: { id: string; groupIds: string[] }) => {
      const response = await put<ApiResponse<ModelInstance>>(
        `/api/model-groups/instances/${id}/groups`,
        { groupIds },
        { extractData: false },
      )
      if (!response.success) throw new Error(response.error || '设置模型组失败')
      return response.data
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: modelGroupKeys.instances() })
      toast.success('模型组设置成功')
    },
    onError: (error: Error) => {
      toast.error(error.message)
    },
  })
}

/** 将已有实例批量挂载到模型组（不创建实例） */
export function useAttachInstancesToGroup() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({ groupId, instanceIds }: { groupId: string; instanceIds: string[] }) => {
      const response = await post<ApiResponse<AttachInstancesResult>>(
        `/api/model-groups/groups/${groupId}/instances`,
        { instanceIds },
        { extractData: false },
      )
      if (!response.success) throw new Error(response.error || '添加实例到模型组失败')
      return response.data
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: modelGroupKeys.instances() })
      toast.success(
        data.skipped > 0
          ? `已添加 ${data.added.length} 个（跳过 ${data.skipped} 个已存在）`
          : '实例已加入模型组',
      )
    },
    onError: (error: Error) => {
      toast.error(error.message)
    },
  })
}

/** 将实例从模型组解绑（不删除实例） */
export function useDetachInstanceFromGroup() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({ groupId, instanceId }: { groupId: string; instanceId: string }) => {
      const response = await deleteRequest<ApiResponse<{ removed: boolean }>>(
        `/api/model-groups/groups/${groupId}/instances/${instanceId}`,
        { extractData: false },
      )
      if (!response.success) throw new Error(response.error || '移出模型组失败')
      return response.data
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: modelGroupKeys.instances() })
    },
    onError: (error: Error) => {
      toast.error(error.message)
    },
  })
}

export function useToggleModelInstance() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: async ({ id }: { id: string }) => {
      const response = await patch<ApiResponse<ModelInstance>>(
        `/api/model-groups/instances/${id}/toggle`,
        undefined,
        { extractData: false },
      )
      if (!response.success) throw new Error(response.error || '切换状态失败')
      return response.data
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: modelGroupKeys.instances() })
    },
    onError: (error: Error) => {
      toast.error(error.message)
    },
  })
}

/**
 * 测试模型实例连通性与可用性（POST /instances/:id/test）。
 * 返回的 result.ok 区分成功/失败，由调用方（如 InstanceTestButton）决定如何提示。
 */
export function useTestInstance() {
  return useMutation({
    mutationFn: async (instanceId: string) => {
      return post<InstanceTestResult>(`/api/model-groups/instances/${instanceId}/test`)
    },
  })
}
