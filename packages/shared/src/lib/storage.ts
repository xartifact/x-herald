/**
 * 安全的浏览器存储访问。
 *
 * `localStorage` 在若干真实环境里会**抛异常而不是返回 null**：
 *   - 浏览器隐私模式 / 第三方 iframe 上下文 → `SecurityError`
 *   - 站点数据被策略禁用 → `Access to storage is not allowed from this context`
 *
 * 直接调用会让 `async` 函数里的读取变成未捕获的 promise rejection
 * （生产实测：`Uncaught (in promise) Error: Access to storage is not allowed`），
 * 并且让后续请求丢掉鉴权头。
 *
 * 这里统一兜底：不可用时退回进程内 Map，同一会话内行为保持一致；
 * 页面刷新后回到未登录态是预期降级，不是错误。
 *
 * 缓存的是**被验证过的那个 storage 对象引用**，而不是一个布尔值：
 * 测试或 iframe 会替换 `globalThis.localStorage`，换了对象就必须重新探测。
 */

const memory = new Map<string, string>()

/** 最近一次通过探测的对象；`null` 表示确认不可用。 */
let verified: Storage | null | undefined

/** `globalThis.localStorage` itself can throw on access (Safari private mode). */
function currentStorage(): Storage | null {
  try {
    return globalThis.localStorage ?? null
  } catch {
    return null
  }
}

function resolveStorage(): Storage | null {
  const candidate = currentStorage()
  if (candidate === null) {
    verified = null
    return null
  }
  if (verified === candidate) return candidate

  // 读一次写一次才算确认可用：某些环境 getItem 正常、setItem 抛 QuotaExceeded。
  const probe = '__x_herald_storage_probe__'
  try {
    candidate.setItem(probe, '1')
  } catch {
    verified = null
    return null
  }
  try {
    candidate.removeItem(probe)
  } catch {
    // 探测键残留不影响功能；不因此判定整个存储不可用。
  }
  verified = candidate
  return candidate
}

export function isStorageAvailable(): boolean {
  return resolveStorage() !== null
}

export function storageGet(key: string): string | null {
  const storage = resolveStorage()
  if (!storage) return memory.get(key) ?? null
  try {
    return storage.getItem(key)
  } catch {
    verified = null
    return memory.get(key) ?? null
  }
}

export function storageSet(key: string, value: string): void {
  memory.set(key, value)
  const storage = resolveStorage()
  if (!storage) return
  try {
    storage.setItem(key, value)
  } catch {
    // 配额满或被拒绝：内存副本已写入，会话内继续可用。
  }
}

export function storageRemove(key: string): void {
  memory.delete(key)
  const storage = resolveStorage()
  if (!storage) return
  try {
    storage.removeItem(key)
  } catch {
    /* ignore */
  }
}

/** 测试用：清空内存副本与探测缓存。 */
export function resetStorageState(): void {
  memory.clear()
  verified = undefined
}
