import { Context, Service } from '@deepseek-ai/cordis'
import { createRequire } from 'node:module'
import { afterEach, expect, it, vi } from 'vitest'
import * as clientPlugin from '../src/client/index'
import { BUNDLE_NAME, ROW_CONFIG_KEY } from '../src/client/settings-scope'
import { hostLocaleRuntime } from './host-client-fixtures'

afterEach(() => vi.unstubAllGlobals())

/**
 * 客户端接线回归：只有在 `configForms` 服务到位时，才把设置卡片注册到
 * `plugins.row.config`，且 key 必须是宿主约定的 `<包名>#<patch 行 id>`。
 *
 * 这条缝隙最容易悄悄坏掉：服务名写错、key 写成包名、或忘了包 whileServed 式
 * 门控，都会让「插件页那一行没有配置按钮」，而单测全绿也发现不了。
 */

interface Registered {
  name: string
  key?: string
  priority?: number
  locale?: string
  inject?: () => object
  component: unknown
}

function harness(options: {
  namespaces?: readonly string[]
  withConfigForms?: boolean
  initialSnapshot?: { status: 'idle' | 'loading' | 'ready' | 'unavailable'; value?: Record<string, unknown>; writable?: boolean; revision?: number }
}) {
  const registered: Registered[] = []
  const ctx = new Context()
  const commandUi = {
    candidates: async () => [],
    dispatch: () => ({}),
    matchSpace: () => ({}),
    matchEnter: async () => ({}),
    execute: async () => ({}),
  }
  let implementation = clientPlugin
  const fallback = createRequire(import.meta.url)
  const safeRequire = ((id: string) => id === '@deepseek-ai/dsh-client-ui-primitives' ? { Modal: () => null, Button: () => null, Switch: () => null, Tooltip: ({ children }: { children: unknown }) => children } : fallback(id)) as typeof fallback
  vi.stubGlobal('window', {
    localStorage: { getItem: () => null, setItem: () => {} },
    __ModuleLoader__: { load: (entry: { factory: (require: typeof fallback) => typeof clientPlugin }) => { implementation = entry.factory(safeRequire) } },
  })
  vi.stubGlobal('document', {
    createElement: () => ({ dataset: {}, textContent: '', remove: () => {} }),
    head: { append: () => {} },
    documentElement: { append: () => {} },
  })
  class Remote extends Service {
    constructor(context: Context) { super(context, 'remote') }
    get commands() { return commandUi }
  }
  ctx.provide('sessions', { scope: () => ctx })
  ctx.provide('conversation', { input: { for: () => ({}) } })
  ctx.provide('slots', {
    inject: (_name: string, callback: () => () => void) => callback(),
    // 宿主 slots.register 的签名是 (options, component)：组件是第二个参数，
    // 不是 options 的字段。这里照抄真实形状，才能验证到「卡片被交给槽」。
    register: (options: Omit<Registered, 'component'>, component: unknown) => {
      registered.push({ ...options, component })
      return () => {}
    },
  })
  ctx.provide('commandUi', commandUi)
  const LocaleRuntime = hostLocaleRuntime()
  ctx.provide('locale', new LocaleRuntime(ctx))
  new Remote(ctx)
  let snapshot = options.initialSnapshot ?? { status: 'ready', value: {}, writable: true, revision: 1 }
  const formListeners = new Set<() => void>()
  if (options.withConfigForms !== false) {
    const namespaces = (options.namespaces ?? [ROW_CONFIG_KEY.split('#')[1]!]).map(ns => ({ ns }))
    ctx.provide('configForms', {
      describe: () => ({
        getSnapshot: () => ({ status: 'ready', view: { namespaces } }),
        subscribe: (listener: () => void) => { formListeners.add(listener); return () => formListeners.delete(listener) },
        load: () => Promise.resolve(),
      }),
      get: (entryId: string) => ({
        getSnapshot: () => snapshot,
        subscribe: (listener: () => void) => { formListeners.add(listener); return () => formListeners.delete(listener) },
        mutate: () => Promise.resolve(true),
        __entryId: entryId,
      }),
    })
  }
  const updateSnapshot = (next: typeof snapshot) => {
    snapshot = next
    for (const listener of formListeners) listener()
  }
  return { ctx, registered, implementation: () => implementation, updateSnapshot }
}

it('configForms 到位时把设置卡片同时注册到包级与行级两个配置槽', async () => {
  const { ctx, registered, implementation } = harness({})
  const plugin = ctx.plugin((scope: Context) => { (implementation() as typeof clientPlugin).apply(scope) })
  try {
    await plugin.await()
    await new Promise(resolve => setImmediate(resolve))

    // 包级槽：插件详情页里那块显眼的配置区，key 必须是包名（宿主用 `pkg.name` 查表）。
    const bundleCard = registered.find(entry => entry.name === 'plugins.bundle.config')
    expect(bundleCard).toBeDefined()
    expect(bundleCard?.key).toBe(BUNDLE_NAME)
    expect(bundleCard?.priority).toBe(30)
    expect(typeof bundleCard?.component).toBe('function')

    // 行级槽：`<包名>#<patch 行 id>`，宿主用 rowConfigKey 拼同一个字符串。
    const card = registered.find(entry => entry.name === 'plugins.row.config')
    expect(card).toBeDefined()
    expect(card?.key).toBe(ROW_CONFIG_KEY)
    expect(card?.key).toBe(`${BUNDLE_NAME}#michengai-btw`)
    // 参考插件用 priority 30；同一槽里多个卡片按它排序，保持一致才不会打乱插件页的既有顺序。
    expect(card?.priority).toBe(30)
    expect(typeof card?.component).toBe('function')

    // 两张卡片共用同一个转发 scope：否则同一个配置会被两条互不相干的镜像各读一遍，
    // 一处保存、另一处显示旧值。
    expect(bundleCard?.inject?.()).toBe(card?.inject?.())
  } finally {
    await plugin.dispose()
    await ctx.fiber.dispose()
  }
})

it('宿主没有 configForms 时整个客户端插件照常激活，只是不出设置卡片', async () => {
  const { ctx, registered, implementation } = harness({ withConfigForms: false })
  const plugin = ctx.plugin((scope: Context) => { (implementation() as typeof clientPlugin).apply(scope) })
  try {
    await plugin.await()
    await new Promise(resolve => setImmediate(resolve))
    expect(registered.some(entry => entry.name === 'plugins.row.config')).toBe(false)
    expect(registered.some(entry => entry.name === 'plugins.bundle.config')).toBe(false)
    // 其余槽照常注册：缺设置服务不能把旁问本身也拖垮。
    expect(registered.some(entry => entry.name === 'conversation.input.dock')).toBe(true)
    expect(registered.some(entry => entry.name === 'conversation.input.right')).toBe(true)
  } finally {
    await plugin.dispose()
    await ctx.fiber.dispose()
  }
})

it('conversation.input.right 注册在会话右侧控件槽且按宿主 SessionStandardProps 判定隐藏态', async () => {
  const { ctx, registered, implementation } = harness({})
  const plugin = ctx.plugin((scope: Context) => { (implementation() as typeof clientPlugin).apply(scope) })
  try {
    await plugin.await()
    await new Promise(resolve => setImmediate(resolve))
    const inputBtn = registered.find(entry => entry.name === 'conversation.input.right')
    expect(inputBtn).toBeDefined()
    expect(inputBtn?.key ?? (inputBtn as { id?: string })?.id).toBe('michengai-btw')
    expect(typeof inputBtn?.component).toBe('function')

    const render = inputBtn!.component as (props: unknown) => { props?: { sessionId?: string; hidden?: boolean; settings?: { getShowInputButton(): boolean } } } | null
    const t = (key: string) => key

    const main = render({ t, sessionId: 'main-1', useSession: (sel: (s: { sessionId: string; subagent: null }) => unknown) => sel({ sessionId: 'main-1', subagent: null }) })
    expect(main?.props?.sessionId).toBe('main-1')
    expect(main?.props?.hidden).toBe(false)
    expect(main?.props?.settings?.getShowInputButton()).toBe(false)

    const sub = render({ t, sessionId: 'sub-1', useSession: (sel: (s: { sessionId: string; subagent: object }) => unknown) => sel({ sessionId: 'sub-1', subagent: { mode: 'fork' } }) })
    expect(sub?.props?.sessionId).toBe('sub-1')
    expect(sub?.props?.hidden).toBe(true)

    const missing = render({ t, useSession: () => undefined })
    expect(missing).toBeNull()
  } finally {
    await plugin.dispose()
    await ctx.fiber.dispose()
  }
})

it('configForms 快照变动与插件卸载时同步更新 conversation.input.right 的 settingsHolder', async () => {
  const { ctx, registered, implementation, updateSnapshot } = harness({
    initialSnapshot: { status: 'ready', value: { showInputButton: true }, writable: true, revision: 1 },
  })
  const plugin = ctx.plugin((scope: Context) => { (implementation() as typeof clientPlugin).apply(scope) })
  await plugin.await()
  await new Promise(resolve => setImmediate(resolve))

  const inputBtn = registered.find(entry => entry.name === 'conversation.input.right')
  expect(inputBtn).toBeDefined()
  const render = inputBtn!.component as (props: unknown) => { props?: { settings?: { getShowInputButton(): boolean } } } | null
  const settings = render({
    t: (key: string) => key,
    sessionId: 'main-1',
    useSession: (sel: (s: { sessionId: string; subagent: null }) => unknown) => sel({ sessionId: 'main-1', subagent: null }),
  })?.props?.settings
  expect(settings?.getShowInputButton()).toBe(true)

  updateSnapshot({ status: 'ready', value: { showInputButton: false }, writable: true, revision: 2 })
  expect(settings?.getShowInputButton()).toBe(false)

  updateSnapshot({ status: 'ready', value: { showInputButton: true }, writable: true, revision: 3 })
  expect(settings?.getShowInputButton()).toBe(true)

  await plugin.dispose()
  expect(settings?.getShowInputButton()).toBe(false)
  await ctx.fiber.dispose()
})

// 这个 bug 在真机上是可见的：宿主对同一个槽先要 `view: 'summary'`（列表里的一行），
// 再要 `'page'`（表单）。注册处若不把 `props.view` 透传下去，卡片永远走表单分支，
// 「包含的组件」列表的每一行都会被两张 textarea 撑开。单测全绿也发现不了，
// 除非真的把 view 喂给注册的那个组件并检查它渲染出什么。
it('注册的组件把 props.view 原样透传给卡片：summary 出摘要，page 出表单', async () => {
  const { ctx, registered, implementation } = harness({})
  const plugin = ctx.plugin((scope: Context) => { (implementation() as typeof clientPlugin).apply(scope) })
  try {
    await plugin.await()
    await new Promise(resolve => setImmediate(resolve))
    const card = registered.find(entry => entry.name === 'plugins.row.config')!
    const render = card.component as (props: unknown) => unknown
    const face = card.inject?.() ?? {}
    const t = (key: string) => key

    const summary = render({ t, view: 'summary', ...face }) as { props?: Record<string, unknown> }
    expect(summary?.props?.view).toBe('summary')

    const page = render({ t, view: 'page', ...face }) as { props?: Record<string, unknown> }
    expect(page?.props?.view).toBe('page')
  } finally {
    await plugin.dispose()
    await ctx.fiber.dispose()
  }
})
