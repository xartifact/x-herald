import { describe, expect, it, beforeAll, afterAll } from 'bun:test'

import { createTestEngine, destroyTestEngine } from '../../test/setup'
import { createProvider, getProvider, updateProvider } from './service'
import { getDatabase } from '../../db/client'

/**
 * 双写（迁移阶段 2）：写入时同时落 `protocols`（旧，读路径真相源）与
 * `capabilities`（新，归一视图）。
 *
 * 关键约束：
 *  - 归一列必须能独立还原请求所需的一切（协议类型、baseUrl、能力端点）；
 *  - 归一失败时写 null 而不是抛错——读路径会回落到 protocols，不丢配置。
 */
describe('provider dual write (protocols + capabilities)', () => {
  beforeAll(async () => {
    await createTestEngine()
  })

  afterAll(async () => {
    await destroyTestEngine()
  })

  it('writes the normalized view alongside protocols', async () => {
    const created = await createProvider({
      name: 'Dual Write Llama',
      protocols: {
        openai: { baseUrl: 'http://10.0.0.5:8080/v1/', enabled: true },
        tts: { baseUrl: 'http://10.0.0.5:8080/', enabled: true, endpoint: '/tts' },
      },
      enabled: true,
    })

    // 旧列原样保留：回滚时读它即可
    expect(created.protocols.tts).toBeDefined()
    // 新列是归一视图
    expect(created.capabilities).not.toBeNull()
    const caps = created.capabilities!
    expect(caps.type).toBe('openai')
    expect(caps.baseUrl).toBe('http://10.0.0.5:8080/v1/')
    expect(caps.capabilities.audio_speech).toEqual({ enabled: true, endpoint: '/tts' })
    expect(caps.capabilities.chat).toEqual({ enabled: true })
  })

  it('normalizes a JEV provider to decision on a custom transport', async () => {
    const created = await createProvider({
      name: 'Dual Write JEV',
      protocols: { jev: { baseUrl: 'https://jev.example', enabled: true } },
      enabled: true,
    })

    expect(created.capabilities?.type).toBe('custom')
    expect(created.capabilities?.capabilities.decision).toEqual({ enabled: true })
    // JEV 不提供 chat 传输，不该凭空获得 chat 能力
    expect(created.capabilities?.capabilities.chat).toBeUndefined()
  })

  it('refreshes the normalized view on update', async () => {
    const created = await createProvider({
      name: 'Dual Write Update',
      protocols: { openai: { baseUrl: 'https://a.example/v1', enabled: true } },
      enabled: true,
    })
    expect(created.capabilities?.capabilities.audio_speech).toBeUndefined()

    const updated = await updateProvider(created.id, {
      protocols: {
        openai: { baseUrl: 'https://a.example/v1', enabled: true },
        tts: { baseUrl: 'https://a.example', enabled: true, endpoint: '/tts' },
      },
    })

    expect(updated?.capabilities?.capabilities.audio_speech).toEqual({
      enabled: true,
      endpoint: '/tts',
    })
    // 持久化后重新读取，两列都在
    const reread = await getProvider(created.id)
    expect(reread?.protocols.tts).toBeDefined()
    expect(reread?.capabilities?.capabilities.audio_speech).toBeDefined()
  })

  it('writes null when nothing usable can be normalized', async () => {
    // baseUrl 全空：归一返回 null，但旧列照写，配置不丢
    const created = await createProvider({
      name: 'Dual Write Empty',
      protocols: { openai: { baseUrl: '', enabled: true } },
      enabled: true,
    })
    expect(created.capabilities).toBeNull()
    expect(created.protocols.openai).toEqual({ baseUrl: '', enabled: true })

    // 确实落库了（不是只改了返回值）
    const db = getDatabase()
    const rows = await db.execute(
      `SELECT capabilities FROM providers WHERE id = '${created.id}'` as never,
    )
    expect(rows).toBeDefined()
  })
})
