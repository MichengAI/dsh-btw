// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Context, Service } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BtwInputButton, captureSelectionFromComposer } from '../src/client/InputButton'
import * as clientPlugin from '../src/client/index'
import { registerAskHandler } from '../src/client/NativeBtwAsk'
import { createSettingsHolder, createSettingsScope, type HostConfigForms, type SettingsFormSnapshot } from '../src/client/settings-scope'
import { translate } from '../src/locales'
import { hostLocaleRuntime } from './host-client-fixtures'

function fakeForms(initial: SettingsFormSnapshot, namespaces: readonly string[] = ['@michengai/dsh-btw']) {
  let snapshot = initial
  const listeners = new Set<() => void>()
  const forms: HostConfigForms = {
    describe: () => ({
      getSnapshot: () => ({ status: 'ready', view: { namespaces: namespaces.map(ns => ({ ns })) } }),
      subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener) },
      load: () => Promise.resolve(),
    }),
    get: () => ({
      getSnapshot: () => snapshot,
      subscribe: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener) },
      mutate: () => Promise.resolve(true),
    }),
  }
  return {
    forms,
    update(next: SettingsFormSnapshot) {
      snapshot = next
      for (const listener of listeners) listener()
    },
  }
}

describe('BtwInputButton 与选区捕获', () => {
  let container: HTMLDivElement
  let scrollScope: HTMLDivElement
  let sidebar: HTMLDivElement
  let root: Root

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    scrollScope = document.createElement('div')
    scrollScope.setAttribute('data-conversation-scroll', '')
    scrollScope.innerHTML = '<div data-chat-flow-kind="assistant-step"><p>合法正文选区</p></div><textarea>输入框文本</textarea>'
    container = document.createElement('div')
    scrollScope.append(container)
    sidebar = document.createElement('div')
    sidebar.innerHTML = '<p>侧栏文本</p>'
    document.body.append(scrollScope, sidebar)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    scrollScope.remove()
    sidebar.remove()
    window.getSelection()?.removeAllRanges()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('无 configForms、未就绪或默认关闭时不渲染按钮；开启后实时显隐', async () => {
    const holder = createSettingsHolder()
    await act(async () => root.render(React.createElement(BtwInputButton, {
      sessionId: 'sess-1',
      hidden: false,
      settings: holder,
      t: translate('zh'),
    })))
    expect(container.querySelector('button')).toBeNull()

    const { forms, update } = fakeForms({ status: 'ready', writable: true, revision: 1, value: {} })
    let detach!: () => void
    await act(async () => { detach = holder.attach(createSettingsScope(forms)) })
    try {
      expect(container.querySelector('button')).toBeNull()

      await act(async () => update({ status: 'ready', writable: true, revision: 2, value: { showInputButton: true } }))
      const btn = container.querySelector('button')
      expect(btn).not.toBeNull()
      expect(btn?.getAttribute('aria-label')).toBe('旁问')
      expect(btn?.getAttribute('data-tooltip-label')).toBe('旁问')
      expect(btn?.getAttribute('data-tooltip-portal')).toBe('true')
      expect(btn?.getAttribute('data-tooltip-side')).toBe('top')
      expect(btn?.className).toContain('dsh-button-ghost')
      expect(btn?.className).toContain('dsh-button-sm')

      await act(async () => update({ status: 'ready', writable: true, revision: 3, value: { showInputButton: false } }))
      expect(container.querySelector('button')).toBeNull()
    } finally {
      await act(async () => { detach() })
    }
  })

  it('子代理会话即使开启开关也始终隐藏按钮', async () => {
    const holder = createSettingsHolder()
    const { forms } = fakeForms({ status: 'ready', writable: true, revision: 1, value: { showInputButton: true } })
    let detach!: () => void
    await act(async () => { detach = holder.attach(createSettingsScope(forms)) })
    try {
      await act(async () => root.render(React.createElement(BtwInputButton, {
        sessionId: 'sub-1',
        hidden: true,
        settings: holder,
        t: translate('zh'),
      })))
      expect(container.querySelector('button')).toBeNull()
    } finally {
      await act(async () => { detach() })
    }
  })

  it('点击前 pointerdown 阻止默认并捕获合法正文选区，click 带引用打开弹窗', async () => {
    const holder = createSettingsHolder()
    const { forms } = fakeForms({ status: 'ready', writable: true, revision: 1, value: { showInputButton: true } })
    let detach!: () => void
    await act(async () => { detach = holder.attach(createSettingsScope(forms)) })
    const opened = vi.fn()
    const off = registerAskHandler('sess-2', opened)
    try {
      await act(async () => root.render(React.createElement(BtwInputButton, {
        sessionId: 'sess-2',
        hidden: false,
        settings: holder,
        t: translate('zh'),
      })))
      const p = scrollScope.querySelector('p')!
      const range = document.createRange()
      range.selectNodeContents(p)
      window.getSelection()!.removeAllRanges()
      window.getSelection()!.addRange(range)

      const btn = container.querySelector('button')!
      const md = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 })
      await act(async () => {
        btn.dispatchEvent(md)
        // 模拟选区塌陷后仍能消费 mousedown/pointerdown 捕获到的引用
        window.getSelection()!.removeAllRanges()
        btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
      })
      expect(md.defaultPrevented).toBe(true)
      expect(opened).toHaveBeenCalledWith('合法正文选区')
    } finally {
      off()
      await act(async () => { detach() })
    }
  })

  it('拖出按钮取消点击后不会把陈旧选区带入下一次无选区或键盘点击', async () => {
    const holder = createSettingsHolder()
    const { forms } = fakeForms({ status: 'ready', writable: true, revision: 1, value: { showInputButton: true } })
    let detach!: () => void
    await act(async () => { detach = holder.attach(createSettingsScope(forms)) })
    const opened = vi.fn()
    const off = registerAskHandler('sess-3', opened)
    try {
      await act(async () => root.render(React.createElement(BtwInputButton, {
        sessionId: 'sess-3',
        hidden: false,
        settings: holder,
        t: translate('zh'),
      })))
      const p = scrollScope.querySelector('p')!
      const range = document.createRange()
      range.selectNodeContents(p)
      window.getSelection()!.removeAllRanges()
      window.getSelection()!.addRange(range)

      const btn = container.querySelector('button')!
      await act(async () => {
        btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }))
        // 模拟拖出按钮松手取消 click
        window.getSelection()!.removeAllRanges()
        document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
      })
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 10))
      })

      await act(async () => {
        btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 0 }))
      })
      expect(opened).toHaveBeenCalledWith('')
    } finally {
      off()
      await act(async () => { detach() })
    }
  })

  it('pointerdown 后选区塌陷再触发 mousedown 不会覆盖已捕获引用', async () => {
    const holder = createSettingsHolder()
    const { forms } = fakeForms({ status: 'ready', writable: true, revision: 1, value: { showInputButton: true } })
    let detach!: () => void
    await act(async () => { detach = holder.attach(createSettingsScope(forms)) })
    const opened = vi.fn()
    const off = registerAskHandler('sess-pd', opened)
    try {
      await act(async () => root.render(React.createElement(BtwInputButton, {
        sessionId: 'sess-pd',
        hidden: false,
        settings: holder,
        t: translate('zh'),
      })))
      const p = scrollScope.querySelector('p')!
      const range = document.createRange()
      range.selectNodeContents(p)
      window.getSelection()!.removeAllRanges()
      window.getSelection()!.addRange(range)

      const btn = container.querySelector('button')!
      const pd = new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 })
      const md = new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 })
      await act(async () => {
        btn.dispatchEvent(pd)
        window.getSelection()!.removeAllRanges()
        btn.dispatchEvent(md)
        btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
      })
      expect(pd.defaultPrevented).toBe(true)
      expect(md.defaultPrevented).toBe(true)
      expect(opened).toHaveBeenCalledWith('合法正文选区')
    } finally {
      off()
      await act(async () => { detach() })
    }
  })

  it('event.detail === 0（键盘/程序化点击）忽略尚有效的陈旧 pending 缓存', async () => {
    const holder = createSettingsHolder()
    const { forms } = fakeForms({ status: 'ready', writable: true, revision: 1, value: { showInputButton: true } })
    let detach!: () => void
    await act(async () => { detach = holder.attach(createSettingsScope(forms)) })
    const opened = vi.fn()
    const off = registerAskHandler('sess-kbd', opened)
    try {
      await act(async () => root.render(React.createElement(BtwInputButton, {
        sessionId: 'sess-kbd',
        hidden: false,
        settings: holder,
        t: translate('zh'),
      })))
      const p = scrollScope.querySelector('p')!
      const range = document.createRange()
      range.selectNodeContents(p)
      window.getSelection()!.removeAllRanges()
      window.getSelection()!.addRange(range)

      const btn = container.querySelector('button')!
      await act(async () => {
        btn.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }))
        window.getSelection()!.removeAllRanges()
        // 未触发 pointerup/timer，pending 仍处于 active 状态
        btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 0 }))
      })
      expect(opened).toHaveBeenCalledWith('')
    } finally {
      off()
      await act(async () => { detach() })
    }
  })

  it('pointercancel 与 blur 会立即清理 pending，后续 click(detail=1) 不带陈旧引用', async () => {
    const holder = createSettingsHolder()
    const { forms } = fakeForms({ status: 'ready', writable: true, revision: 1, value: { showInputButton: true } })
    let detach!: () => void
    await act(async () => { detach = holder.attach(createSettingsScope(forms)) })
    const opened = vi.fn()
    const off = registerAskHandler('sess-cancel', opened)
    try {
      await act(async () => root.render(React.createElement(BtwInputButton, {
        sessionId: 'sess-cancel',
        hidden: false,
        settings: holder,
        t: translate('zh'),
      })))
      const p = scrollScope.querySelector('p')!
      const selectValid = () => {
        const range = document.createRange()
        range.selectNodeContents(p)
        window.getSelection()!.removeAllRanges()
        window.getSelection()!.addRange(range)
      }
      const btn = container.querySelector('button')!

      // 场景 1：按钮触发 pointercancel
      selectValid()
      await act(async () => {
        btn.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }))
        window.getSelection()!.removeAllRanges()
        btn.dispatchEvent(new Event('pointercancel', { bubbles: true }))
        btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
      })
      expect(opened).toHaveBeenLastCalledWith('')

      // 场景 2：document 触发 pointercancel
      selectValid()
      await act(async () => {
        btn.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }))
        window.getSelection()!.removeAllRanges()
        document.dispatchEvent(new Event('pointercancel', { bubbles: true }))
        btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
      })
      expect(opened).toHaveBeenLastCalledWith('')

      // 场景 3：blur 清理 pending（React onBlur 基于冒泡的 focusout 事件）
      // 先 focus 按钮再创建选区，避免 jsdom 中 focus() 预先清空选区导致 pointerdown 捕获为空
      await act(async () => {
        btn.focus()
        selectValid()
        expect(captureSelectionFromComposer(btn)).toBe('合法正文选区')
        btn.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }))
        window.getSelection()!.removeAllRanges()
        btn.blur()
        btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
      })
      expect(opened).toHaveBeenLastCalledWith('')
    } finally {
      off()
      await act(async () => { detach() })
    }
  })

  it('pointerup 后定时器到期前同步 click(detail=1) 仍消费 pointerdown 捕获的引用', async () => {
    vi.useFakeTimers()
    const holder = createSettingsHolder()
    const { forms } = fakeForms({ status: 'ready', writable: true, revision: 1, value: { showInputButton: true } })
    let detach!: () => void
    const opened = vi.fn()
    const off = registerAskHandler('sess-sync-click', opened)
    try {
      await act(async () => { detach = holder.attach(createSettingsScope(forms)) })
      await act(async () => root.render(React.createElement(BtwInputButton, {
        sessionId: 'sess-sync-click',
        hidden: false,
        settings: holder,
        t: translate('zh'),
      })))
      const p = scrollScope.querySelector('p')!
      const range = document.createRange()
      range.selectNodeContents(p)
      window.getSelection()!.removeAllRanges()
      window.getSelection()!.addRange(range)

      const btn = container.querySelector('button')!
      expect(captureSelectionFromComposer(btn)).toBe('合法正文选区')
      await act(async () => {
        btn.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }))
        window.getSelection()!.removeAllRanges()
        document.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }))
        // 0ms 定时器尚未触发，同步派发的 click(detail=1) 必须仍能消费已捕获的引用
        btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
      })
      expect(opened).toHaveBeenCalledWith('合法正文选区')
    } finally {
      off()
      await act(async () => { detach() })
      vi.useRealTimers()
    }
  })

  it('仅 mousedown 回退路径在 mouseup 与定时器到期后清理陈旧 pending', async () => {
    vi.useFakeTimers()
    const holder = createSettingsHolder()
    const { forms } = fakeForms({ status: 'ready', writable: true, revision: 1, value: { showInputButton: true } })
    let detach!: () => void
    const opened = vi.fn()
    const off = registerAskHandler('sess-mousedown-cleanup', opened)
    try {
      await act(async () => { detach = holder.attach(createSettingsScope(forms)) })
      await act(async () => root.render(React.createElement(BtwInputButton, {
        sessionId: 'sess-mousedown-cleanup',
        hidden: false,
        settings: holder,
        t: translate('zh'),
      })))
      const p = scrollScope.querySelector('p')!
      const selectValid = () => {
        const range = document.createRange()
        range.selectNodeContents(p)
        window.getSelection()!.removeAllRanges()
        window.getSelection()!.addRange(range)
      }
      const btn = container.querySelector('button')!

      // 对比组：仅 mousedown 且未触发 mouseup/定时器时，click(detail=1) 可消费捕获引用
      selectValid()
      expect(captureSelectionFromComposer(btn)).toBe('合法正文选区')
      await act(async () => {
        btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }))
        window.getSelection()!.removeAllRanges()
        btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
      })
      expect(opened).toHaveBeenLastCalledWith('合法正文选区')

      // 清理组：仅 mousedown 后触发 mouseup 并推进定时器，后续 click(detail=1) 不得带入陈旧引用
      selectValid()
      expect(captureSelectionFromComposer(btn)).toBe('合法正文选区')
      await act(async () => {
        btn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }))
        document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
        vi.advanceTimersByTime(0)
        window.getSelection()!.removeAllRanges()
        btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
      })
      expect(opened).toHaveBeenLastCalledWith('')
    } finally {
      off()
      await act(async () => { detach() })
      vi.useRealTimers()
    }
  })

  it('pointerup 后按定时器清理 pending（fake timers）', async () => {
    vi.useFakeTimers()
    const holder = createSettingsHolder()
    const { forms } = fakeForms({ status: 'ready', writable: true, revision: 1, value: { showInputButton: true } })
    let detach!: () => void
    const opened = vi.fn()
    const off = registerAskHandler('sess-timer', opened)
    try {
      await act(async () => { detach = holder.attach(createSettingsScope(forms)) })
      await act(async () => root.render(React.createElement(BtwInputButton, {
        sessionId: 'sess-timer',
        hidden: false,
        settings: holder,
        t: translate('zh'),
      })))
      const p = scrollScope.querySelector('p')!
      const range = document.createRange()
      range.selectNodeContents(p)
      window.getSelection()!.removeAllRanges()
      window.getSelection()!.addRange(range)

      const btn = container.querySelector('button')!
      await act(async () => {
        btn.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }))
        window.getSelection()!.removeAllRanges()
        document.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }))
        vi.advanceTimersByTime(0)
        btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
      })
      expect(opened).toHaveBeenCalledWith('')
    } finally {
      off()
      await act(async () => { detach() })
      vi.useRealTimers()
    }
  })

  it('多次 pointerdown+pointerup+click、重复 pointerdown 与卸载后均不残留 document 释放监听', async () => {
    const releaseEvents = new Set(['pointerup', 'mouseup', 'pointercancel'])
    const active = new Map<string, Set<EventListenerOrEventListenerObject>>()
    const origAdd = document.addEventListener.bind(document)
    const origRemove = document.removeEventListener.bind(document)
    vi.spyOn(document, 'addEventListener').mockImplementation((type, listener, options) => {
      if (releaseEvents.has(type) && listener) {
        let set = active.get(type)
        if (!set) { set = new Set(); active.set(type, set) }
        set.add(listener)
      }
      return origAdd(type, listener, options)
    })
    vi.spyOn(document, 'removeEventListener').mockImplementation((type, listener, options) => {
      if (releaseEvents.has(type) && listener) {
        active.get(type)?.delete(listener)
      }
      return origRemove(type, listener, options)
    })
    const activeCount = () => [...active.values()].reduce((sum, set) => sum + set.size, 0)

    const holder = createSettingsHolder()
    const { forms } = fakeForms({ status: 'ready', writable: true, revision: 1, value: { showInputButton: true } })
    let detach!: () => void
    const off = registerAskHandler('sess-leak', vi.fn())
    try {
      await act(async () => { detach = holder.attach(createSettingsScope(forms)) })
      await act(async () => root.render(React.createElement(BtwInputButton, {
        sessionId: 'sess-leak',
        hidden: false,
        settings: holder,
        t: translate('zh'),
      })))
      const btn = container.querySelector('button')!

      for (let i = 0; i < 3; i++) {
        await act(async () => {
          btn.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }))
          // 重复 pointerdown 不应重复注册监听
          btn.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }))
          expect(activeCount()).toBe(3)
          document.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }))
          expect(activeCount()).toBe(0)
          btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
          expect(activeCount()).toBe(0)
        })
      }

      // 按下后未释放即卸载，卸载 cleanup 仍须移除全部 3 个释放监听
      await act(async () => {
        btn.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }))
        expect(activeCount()).toBe(3)
      })
      await act(async () => { root.unmount() })
      expect(activeCount()).toBe(0)
      root = createRoot(container)
    } finally {
      off()
      await act(async () => { detach() })
    }
  })

  it('无 ask handler 时输出诊断 debug 日志', async () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {})
    const holder = createSettingsHolder()
    const { forms } = fakeForms({ status: 'ready', writable: true, revision: 1, value: { showInputButton: true } })
    let detach!: () => void
    try {
      await act(async () => { detach = holder.attach(createSettingsScope(forms)) })
      await act(async () => root.render(React.createElement(BtwInputButton, {
        sessionId: 'sess-missing-handler',
        hidden: false,
        settings: holder,
        t: translate('zh'),
      })))
      const btn = container.querySelector('button')!
      await act(async () => {
        btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
      })
      expect(debugSpy).toHaveBeenCalledWith(
        '[dsh-btw] input button ask handler unavailable for session:',
        'sess-missing-handler',
      )
    } finally {
      await act(async () => { detach() })
    }
  })

  it('插件注册的 InputButton 包裹组件真实渲染时按 useSession 与 isSubagent 兜底显隐', async () => {
    const ctx = new Context()
    const commandUi = {
      candidates: async () => [],
      dispatch: () => ({}),
      matchSpace: () => ({}),
      matchEnter: async () => ({}),
      execute: async () => ({}),
    }
    const addresses = new Set<string>(['addr-sub'])
    const byId: Record<string, { origin?: string }> = { 'list-sub': { origin: 'subagent' } }
    let InputButtonComponent: React.ComponentType<Record<string, unknown>> | undefined
    class Remote extends Service {
      constructor(context: Context) { super(context, 'remote') }
      get commands() { return commandUi }
    }
    ctx.provide('sessions', {
      scope: () => ctx,
      subagentAddress: (id: string) => addresses.has(id) ? { childSessionId: id } : undefined,
      list: { getSnapshot: () => ({ byId }) },
    })
    ctx.provide('conversation', { input: { for: () => ({}) } })
    ctx.provide('slots', {
      inject: (_name: string, callback: () => () => void) => callback(),
      register: (options: { name: string }, component: unknown) => {
        if (options.name === 'conversation.input.right') {
          InputButtonComponent = component as React.ComponentType<Record<string, unknown>>
        }
        return () => {}
      },
    })
    ctx.provide('commandUi', commandUi)
    const LocaleRuntime = hostLocaleRuntime()
    ctx.provide('locale', new LocaleRuntime(ctx))
    new Remote(ctx)
    const { forms } = fakeForms({ status: 'ready', writable: true, revision: 1, value: { showInputButton: true } }, ['michengai-btw'])
    ctx.provide('configForms', forms)

    const plugin = ctx.plugin((scope: Context) => { clientPlugin.apply(scope) })
    try {
      await plugin.await()
      await new Promise(resolve => setImmediate(resolve))
      expect(InputButtonComponent).toBeDefined()
      const Comp = InputButtonComponent!
      const t = translate('zh')

      // useSession 提供 sessionId（未显式传 props.sessionId）
      await act(async () => root.render(React.createElement(Comp, {
        t,
        useSession: (sel: (s: { sessionId?: string; id?: string; subagent?: unknown }) => unknown) => sel({ sessionId: 'hook-main', subagent: null }),
      })))
      expect(container.querySelector('button')).not.toBeNull()

      // useSession 回退读取 id 字段
      await act(async () => root.render(React.createElement(Comp, {
        t,
        useSession: (sel: (s: { sessionId?: string; id?: string; subagent?: unknown }) => unknown) => sel({ id: 'hook-id-main', subagent: null }),
      })))
      expect(container.querySelector('button')).not.toBeNull()

      // useSession 标记 subagent 时隐藏
      await act(async () => root.render(React.createElement(Comp, {
        t,
        useSession: (sel: (s: { sessionId?: string; id?: string; subagent?: unknown }) => unknown) => sel({ sessionId: 'hook-sub', subagent: { mode: 'fork' } }),
      })))
      expect(container.querySelector('button')).toBeNull()

      // isSubagent 通过 sessions.subagentAddress 兜底隐藏
      await act(async () => root.render(React.createElement(Comp, {
        t,
        useSession: (sel: (s: { sessionId?: string; id?: string; subagent?: unknown }) => unknown) => sel({ sessionId: 'addr-sub', subagent: null }),
      })))
      expect(container.querySelector('button')).toBeNull()

      // isSubagent 通过 sessions.list.byId[id].origin === 'subagent' 兜底隐藏
      await act(async () => root.render(React.createElement(Comp, {
        t,
        useSession: (sel: (s: { sessionId?: string; id?: string; subagent?: unknown }) => unknown) => sel({ sessionId: 'list-sub', subagent: null }),
      })))
      expect(container.querySelector('button')).toBeNull()
    } finally {
      await act(async () => {
        await plugin.dispose()
        await ctx.fiber.dispose()
      })
    }
  })

  it('captureSelectionFromComposer 只抓取所属正文容器内的合法消息选区，排除输入框与侧栏', () => {
    const btn = document.createElement('button')
    container.append(btn)

    const textarea = scrollScope.querySelector('textarea')!
    const textRange = document.createRange()
    textRange.selectNodeContents(textarea)
    window.getSelection()!.removeAllRanges()
    window.getSelection()!.addRange(textRange)
    expect(captureSelectionFromComposer(btn)).toBeUndefined()

    const sideP = sidebar.querySelector('p')!
    const sideRange = document.createRange()
    sideRange.selectNodeContents(sideP)
    window.getSelection()!.removeAllRanges()
    window.getSelection()!.addRange(sideRange)
    expect(captureSelectionFromComposer(btn)).toBeUndefined()

    const validP = scrollScope.querySelector('p')!
    const validRange = document.createRange()
    validRange.selectNodeContents(validP)
    window.getSelection()!.removeAllRanges()
    window.getSelection()!.addRange(validRange)
    expect(captureSelectionFromComposer(btn)).toBe('合法正文选区')
  })
})
