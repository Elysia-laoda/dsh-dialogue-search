/** DSH ModuleLoader 入口：记忆插件同款左侧功能目录 + 原生主面板。 */

import { createElement } from 'react'
import type { DialogueClient } from './api.js'
import { createDialogueClient } from './api.js'
import { DialoguePanel, DialogueSearchIcon } from './Panel.js'
import { jumpSessionsOf } from './jump.js'
import type { JumpSessionsLike, WorkspaceLike } from './jump.js'
import styles from './styles.css'

export const CHANNEL = '/dsh-dialogue-search'
const PANEL_ID = 'dialogue-search'

interface LocaleLike {
  subscribe?: (listener: () => void) => () => void
  getSnapshot?: () => { active?: string }
}
interface SlotsLike {
  inject: (slot: string, setup: () => unknown) => unknown
  register: (descriptor: Record<string, unknown>, component: unknown) => unknown
}
interface ClientCtxLike {
  slots?: SlotsLike
  connection?: unknown
  sessions?: JumpSessionsLike
  uiWorkspace?: WorkspaceLike
  locale?: LocaleLike
  get?: (name: string) => unknown
  effect?: (setup: () => unknown, label: string) => void
}
interface NativePanelProps {
  client: DialogueClient
  sessions?: JumpSessionsLike
  locale?: LocaleLike
}

function isZh(locale?: LocaleLike): boolean {
  const active = locale?.getSnapshot?.()?.active ?? (typeof navigator !== 'undefined' ? navigator.language : 'zh-CN')
  return active.toLowerCase().startsWith('zh')
}
function label(locale?: LocaleLike): string { return isZh(locale) ? '对话净搜' : 'Dialogue Search' }

function SidebarIcon({ size = 18 }: { size?: number }) {
  return createElement('span', {
    className: 'dgs-sidebar-icon', 'data-dsh-plugin': 'dsh-dialogue-search', 'data-dsh-part': 'sidebar-icon',
  }, createElement(DialogueSearchIcon, { size }))
}

function NativePanel(props: NativePanelProps) {
  return createElement(DialoguePanel, {
    client: props.client, sessions: props.sessions, locale: props.locale, visible: true,
  })
}

function dispose(value: unknown): void {
  if (typeof value === 'function') (value as () => void)()
  else if (value && typeof value === 'object' && 'remove' in value && typeof value.remove === 'function') value.remove()
}

export function factory(_require: (spec: string) => unknown) {
  const bundleModule = { exports: {} as Record<string, unknown> }
  Object.defineProperty(bundleModule.exports, Symbol.toStringTag, { value: 'Module' })

  function apply(ctx: ClientCtxLike) {
    if (typeof document === 'undefined') return
    const client = createDialogueClient(ctx.connection, CHANNEL)
    const locale = (ctx.locale ?? ctx.get?.('locale')) as LocaleLike | undefined
    const slots = (ctx.slots ?? ctx.get?.('slots')) as SlotsLike | undefined
    // uiWorkspace 取不到时退回旧的 sessions.open（旧版 DSH）；点击时再取，避免启动顺序问题
    const jumpSessions = jumpSessionsOf(
      () => (ctx.sessions ?? ctx.get?.('sessions')) as JumpSessionsLike | undefined,
      () => (ctx.uiWorkspace ?? ctx.get?.('uiWorkspace')) as WorkspaceLike | undefined,
    )

    const tagId = 'dsh-dialogue-search/styles.css'
    let tag = document.querySelector<HTMLStyleElement>(`style[data-plugin-css="${tagId}"]`)
    if (!tag) {
      tag = document.createElement('style')
      tag.dataset.pluginCss = tagId
      tag.textContent = styles
      document.head.appendChild(tag)
    }

    ctx.effect?.(() => {
      let stopNative: unknown
      if (slots) {
        stopNative = slots.inject('main', () => slots.inject('sidebar.panellist', () => {
          const stopMain = slots.register({
            name: 'main', key: PANEL_ID,
            inject: () => ({ client, sessions: jumpSessions, locale }),
          }, NativePanel)
          let stopIcon: unknown
          try {
            stopIcon = slots.register({
              name: 'sidebar.panellist', id: PANEL_ID, order: 26,
              label: () => label(locale), locale: 'dialogueSearch',
            }, SidebarIcon)
          } catch (error) {
            dispose(stopMain)
            throw error
          }
          return () => { dispose(stopIcon); dispose(stopMain) }
        }))
      }

      const stopLocale = locale?.subscribe?.(() => { /* descriptors evaluate labels lazily */ })
      return () => {
        stopLocale?.()
        dispose(stopNative)
        tag?.remove()
      }
    }, 'dsh-dialogue-search: left panel')
  }

  bundleModule.exports.apply = apply
  bundleModule.exports.inject = ['slots', 'sessions', 'uiWorkspace', 'connection', 'locale']
  return bundleModule.exports
}
