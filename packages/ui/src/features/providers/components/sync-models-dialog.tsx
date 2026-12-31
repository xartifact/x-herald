import { useState, useEffect, useMemo } from 'react'

import type { ProviderModelInfo } from '@xartifact/x-herald-shared'
import { Loader2, Search } from 'lucide-react'

import { useModelGroups, toGroupMultiSelectOptions } from '../../model-groups'
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Input,
} from '../../../shared/components/ui/index'
import { MultiSelect } from '../../../shared/components/multi-select'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../../shared/components/ui/index'

import { useModelLifecycle, useProviderModels, useSyncProviderModels } from '../hooks/use-providers'
import { SyncModelList } from './sync-model-list'

const EMPTY_MODELS: ProviderModelInfo[] = []

interface SyncModelsDialogProps {
  providerId: string
  providerName: string
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function SyncModelsDialog({
  providerId,
  providerName,
  open,
  onOpenChange,
}: SyncModelsDialogProps) {
  const [selectedModels, setSelectedModels] = useState<Set<string>>(new Set())
  const [selectedGroups, setSelectedGroups] = useState<Set<string>>(new Set())
  const [searchQuery, setSearchQuery] = useState('')

  const {
    data: modelsData,
    isLoading,
    isFetching,
    refetch,
    error,
  } = useProviderModels(providerId, open)
  const models = modelsData?.data ?? EMPTY_MODELS
  const fetchError: string | null = modelsData?.fetchError ?? error?.message ?? null
  const hasError = !!fetchError && models.length === 0
  const { data: groups = [] } = useModelGroups()
  const lifecycle = useModelLifecycle(providerId)
  const syncModels = useSyncProviderModels()

  const groupOptions = useMemo(() => toGroupMultiSelectOptions(groups), [groups])

  const filteredModels = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!q) return models
    return models.filter(
      (m) =>
        m.name.toLowerCase().includes(q) ||
        (m.id ?? '').toLowerCase().includes(q) ||
        (m.description ?? '').toLowerCase().includes(q),
    )
  }, [models, searchQuery])

  useEffect(() => {
    if (open) {
      setSelectedModels(new Set())
      setSelectedGroups(new Set())
      setSearchQuery('')
    }
  }, [open, providerId])

  const handleToggle = (modelId: string) => {
    setSelectedModels((prev) => {
      const next = new Set(prev)
      if (next.has(modelId)) next.delete(modelId)
      else next.add(modelId)
      return next
    })
  }

  const handleSelectAll = (checked: boolean) => {
    setSelectedModels((previous) => {
      const next = new Set(previous)
      for (const model of filteredModels.filter((m) => !m.synced)) {
        if (checked) next.add(model.id)
        else next.delete(model.id)
      }
      return next
    })
  }

  const handleGroupChange = (values: string[]) => {
    setSelectedGroups(new Set(values))
  }

  const handleSync = async () => {
    const toSync = models.filter((m) => !m.synced && selectedModels.has(m.id))
    try {
      await syncModels.mutateAsync({
        providerId,
        models: toSync.map((m) => ({
          id: m.id,
          name: m.name,
          description: m.description,
          contextWindow: m.contextWindow,
          maxOutputTokens: m.maxOutputTokens,
          cost: m.cost,
          capabilities: m.capabilities,
          routerModel: m.loadStatus ? true : undefined,
        })),
        groupIds: [...selectedGroups],
      })
      onOpenChange(false)
    } catch {
      // The mutation reports the error; keep the selection available for retry.
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!syncModels.isPending) onOpenChange(next)
      }}
    >
      <DialogContent className="sm:max-w-[700px] max-h-[85vh] flex flex-col">
        <DialogHeader>
          <DialogTitle>同步模型 - {providerName}</DialogTitle>
          <DialogDescription>从供应商 API 获取可用模型并同步为模型实例</DialogDescription>
        </DialogHeader>

        <div className="mb-2 flex gap-2">
          <div className="relative flex-1">
            <Search className="absolute left-2 top-2.5 h-4 w-4 text-muted-foreground" />
            <Input
              placeholder="搜索模型名称 / ID..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="pl-8"
            />
          </div>
          {models.some((m) => m.loadStatus) && (
            <Button
              variant="outline"
              type="button"
              disabled={isFetching || lifecycle.isPending}
              onClick={() => void refetch()}
            >
              {isFetching ? '刷新中…' : '刷新状态'}
            </Button>
          )}
        </div>
        {hasError && (
          <Alert variant="destructive" className="mb-2">
            <AlertTitle>无法获取模型列表</AlertTitle>
            <AlertDescription>
              {fetchError}。请检查供应商网络/API 后重试。
              <Button variant="outline" size="sm" className="ml-2" onClick={() => refetch()}>
                重试
              </Button>
            </AlertDescription>
          </Alert>
        )}
        <div className="flex-1 overflow-y-auto min-h-0">
          <SyncModelList
            models={filteredModels}
            pending={lifecycle.isPending ? lifecycle.variables?.model : undefined}
            onLifecycle={(command) => {
              const prompt =
                command.action === 'load'
                  ? '加载模型可能会释放其他空闲模型。'
                  : '卸载后，下次请求可能需要冷启动。'
              if (
                confirm(
                  `${prompt}确定${command.action === 'load' ? '加载' : '卸载'} ${providerName} 的 ${command.model} 吗？`,
                )
              )
                lifecycle.mutate(command)
            }}
            isLoading={isLoading}
            onRefetch={refetch}
            selection={{
              selected: selectedModels,
              onToggle: handleToggle,
              onSelectAll: handleSelectAll,
            }}
          />
        </div>

        <div className="space-y-3 pt-3 border-t">
          {groups.length > 0 && (
            <div className="flex items-center gap-3">
              <span className="text-sm text-muted-foreground whitespace-nowrap">绑定模型组：</span>
              <MultiSelect
                className="flex-1"
                options={groupOptions}
                selected={[...selectedGroups]}
                onChange={handleGroupChange}
                placeholder="不绑定（可多选）"
                searchPlaceholder="搜索模型组..."
                emptyText="无匹配的模型组"
              />
            </div>
          )}
          <DialogFooter>
            <Button
              variant="outline"
              disabled={syncModels.isPending}
              onClick={() => onOpenChange(false)}
            >
              取消
            </Button>
            <Button
              onClick={handleSync}
              disabled={selectedModels.size === 0 || syncModels.isPending}
            >
              {syncModels.isPending ? (
                <>
                  <Loader2 className="h-4 w-4 mr-1 animate-spin" />
                  同步中...
                </>
              ) : (
                `同步 ${selectedModels.size} 个模型`
              )}
            </Button>
          </DialogFooter>
        </div>
      </DialogContent>
    </Dialog>
  )
}
