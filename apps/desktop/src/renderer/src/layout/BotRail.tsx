/**
 * #252 — Column 1: the 52px bot rail.
 *
 * Three vertically separated segments, and the separation is the whole point:
 *
 *   1. BOTS      — `default` (Fatiao) pinned first, then custom bots, then `+`.
 *                  Clicking one switches `activeBotId` and lands on THAT bot's
 *                  main chat (`mainChatId(botId)`).
 *   2. GROUPS    — ONE hub icon for all groups (unread aggregated). Individual
 *                  groups are not flattened into the rail: they are a list, and
 *                  the list lives in Column 2 (`LeftSidebar` groups mode).
 *   3. WORKBENCH — app-global surfaces, shared by every bot: Activity, Library,
 *                  Plugins, Settings. The plugin nav items (`shell.nav.item`) sit
 *                  between Plugins and Settings, behind a hairline: a pack page is
 *                  a different kind of destination from a host one (#263).
 *                  Nothing here is bot-scoped, and a bot is never INSIDE the
 *                  plugin manager.
 *
 * There is deliberately NO skills entry: skills belong to a bot (Bot Config ▸
 * Skills), so a global skills page does not exist.
 *
 * The rail also owns the ONE collapse toggle for Column 2 — it is the only
 * control that must survive when Column 2 is hidden.
 */
import { useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { Button, Tooltip } from 'antd'
import {
  ApiOutlined,
  AppstoreOutlined,
  FolderOpenOutlined,
  LineChartOutlined,
  MenuFoldOutlined,
  MenuUnfoldOutlined,
  PlusOutlined,
  SettingOutlined,
} from '@ant-design/icons'
import { t } from '../i18n/i18n'
import { HostSlotOutlet } from '../slots/SlotHost'
import { BotAvatar } from '../bots/BotAvatar'
import { preventSidebarFocus, sidebarAriaCurrent, sidebarRowKeyDown, upgradeSidebarPackNavRow } from './LeftSidebar'
import type { MainView } from './mainView'

/**
 * Arrow/Home/End step inside one rail segment. `-1` = not a navigation key.
 * Pure so the keyboard rule is asserted without a DOM (selfcheck).
 */
export function railArrowTarget(key: string, index: number, length: number): number {
  if (length <= 0) return -1
  if (key === 'ArrowDown' || key === 'ArrowRight') return (index + 1) % length
  if (key === 'ArrowUp' || key === 'ArrowLeft') return (index - 1 + length) % length
  if (key === 'Home') return 0
  if (key === 'End') return length - 1
  return -1
}

export interface BotRailProps {
  locale: string
  bots: readonly BotRecord[]
  activeBotId: string
  mainView: MainView
  pluginPageId?: string
  /** Column 2 is hidden ⇒ the toggle shows "expand". */
  collapsed: boolean
  /** Bots with a live run (rail shows a running bar). */
  runningBotIds?: readonly string[]
  /** Bots with an unread dot. */
  unreadBotIds?: readonly string[]
  /** Any group with unread activity ⇒ the hub dot. */
  groupsUnread?: boolean
  /** #256 — some group is waiting on the human (@-mention) ⇒ the hub badge. */
  groupsMentioned?: boolean
  onCreateBot: () => void
  onSelectBot: (botId: string) => void
  onOpenGroups: () => void
  onMainViewChange: (view: MainView) => void
  onToggleCollapse: () => void
}

export default function BotRail({
  locale,
  bots,
  activeBotId,
  mainView,
  pluginPageId,
  collapsed,
  runningBotIds = [],
  unreadBotIds = [],
  groupsUnread = false,
  groupsMentioned = false,
  onCreateBot,
  onSelectBot,
  onOpenGroups,
  onMainViewChange,
  onToggleCollapse,
}: BotRailProps): JSX.Element {
  const rootRef = useRef<HTMLDivElement | null>(null)
  /**
   * Packs draw plain `<div class="ft-nav-item">` rows (their own JSX, not ours).
   * The sidebar used to upgrade them in place; the rail does the same AND copies
   * the row's text into `title`/`aria-label`, because 52px of width hides the
   * label that was the accessible name.
   */
  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const upgradeRows = (): void => {
      root.querySelectorAll<HTMLElement>('.ft-nav-item').forEach((el) => {
        const label = (el.textContent ?? '').trim()
        if (label && !el.getAttribute('aria-label')) el.setAttribute('aria-label', label)
        if (label && !el.getAttribute('title')) el.setAttribute('title', label)
        if (!upgradeSidebarPackNavRow(el)) return
        el.addEventListener('keydown', (e) => {
          sidebarRowKeyDown({
            key: e.key,
            target: e.target,
            currentTarget: el,
            preventDefault: () => e.preventDefault(),
          })
        })
      })
    }
    upgradeRows()
    const observer = new MutationObserver(upgradeRows)
    observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] })
    return () => observer.disconnect()
  }, [])

  /** Arrow keys move focus inside the segment the row belongs to (wrap-around). */
  const onRowKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (e.target !== e.currentTarget) return
    const segment = e.currentTarget.parentElement
    const rows = Array.from(segment?.querySelectorAll<HTMLElement>('[role="button"]') ?? [])
    const next = railArrowTarget(e.key, rows.indexOf(e.currentTarget), rows.length)
    if (next < 0) return
    e.preventDefault()
    rows[next]?.focus()
  }

  const groupsActive = mainView === 'groups' || mainView === 'group'

  /**
   * #263 — EVERY rail control answers hover the same way: an antd `Tooltip` to the
   * right, on the first frame of the hover (`mouseEnterDelay={0}`). The native
   * `title` attribute is dropped where a tooltip wraps the control: it would paint
   * a second, slower tooltip on top of this one. `aria-label` keeps the accessible
   * name either way, and antd adds `aria-describedby` for the tooltip itself.
   */
  const railTip = (label: string, node: JSX.Element, key?: string): JSX.Element => (
    <Tooltip key={key} title={label} placement="right" mouseEnterDelay={0}>
      {node}
    </Tooltip>
  )

  const globalRow = (
    view: MainView,
    labelKey: string,
    icon: JSX.Element,
    className = 'ft-rail-btn',
  ): JSX.Element =>
    railTip(
      t(locale, labelKey),
      <div
        className={`${className}${mainView === view ? ' active' : ''}`}
        role="button"
        tabIndex={0}
        aria-label={t(locale, labelKey)}
        aria-current={sidebarAriaCurrent(mainView === view)}
        data-main-view={view}
        onMouseDown={preventSidebarFocus}
        onClick={() => onMainViewChange(view)}
        onKeyDown={(e) => {
          onRowKeyDown(e)
          sidebarRowKeyDown(e)
        }}
      >
        {icon}
      </div>,
    )

  return (
    <div className="ft-bot-rail" ref={rootRef} role="navigation" aria-label={t(locale, 'rail.bots')}>
      <div className="ft-rail-seg ft-rail-seg--bots" role="group" aria-label={t(locale, 'rail.bots')}>
        <div className="ft-rail-scroll">
          {bots.map((bot) => {
            const active = bot.id === activeBotId && !groupsActive
            const running = runningBotIds.includes(bot.id)
            const unread = unreadBotIds.includes(bot.id)
            return railTip(
              bot.name,
              <div
                className={`ft-rail-bot${active ? ' active' : ''}${running ? ' running' : ''}`}
                role="button"
                tabIndex={0}
                aria-label={bot.name}
                aria-current={sidebarAriaCurrent(active)}
                data-bot-id={bot.id}
                onMouseDown={preventSidebarFocus}
                onClick={() => onSelectBot(bot.id)}
                onKeyDown={(e) => {
                  onRowKeyDown(e)
                  sidebarRowKeyDown(e)
                }}
              >
                <BotAvatar bot={bot} size={28} />
                {unread ? <span className="ft-rail-dot" aria-hidden="true" /> : null}
              </div>,
              bot.id,
            )
          })}
        </div>
        {railTip(
          t(locale, 'rail.newBot'),
          <Button
            type="text"
            className="ft-rail-add"
            icon={<PlusOutlined />}
            onMouseDown={preventSidebarFocus}
            onClick={onCreateBot}
            aria-label={t(locale, 'rail.newBot')}
          />,
        )}
      </div>

      <div className="ft-rail-seg ft-rail-seg--groups" role="group" aria-label={t(locale, 'rail.groups')}>
        {railTip(
          t(locale, 'rail.groups'),
          <div
            className={`ft-rail-hub${groupsActive ? ' active' : ''}`}
            role="button"
            tabIndex={0}
            aria-label={t(locale, 'rail.groups')}
            aria-current={sidebarAriaCurrent(groupsActive)}
            onMouseDown={preventSidebarFocus}
            onClick={onOpenGroups}
            onKeyDown={(e) => {
              onRowKeyDown(e)
              sidebarRowKeyDown(e)
            }}
          >
            <AppstoreOutlined />
            {groupsMentioned ? (
              <span className="ft-rail-mention-badge" aria-label={t(locale, 'groups.mentionBadge')}>
                @
              </span>
            ) : groupsUnread ? (
              <span className="ft-rail-dot" aria-hidden="true" />
            ) : null}
          </div>,
        )}
      </div>

      <div className="ft-rail-seg ft-rail-seg--global" role="group" aria-label={t(locale, 'rail.workbench')}>
        {globalRow('activity', 'nav.activity', <LineChartOutlined />)}
        {globalRow('library', 'nav.library', <FolderOpenOutlined />)}
        {globalRow('marketplace', 'nav.marketplace', <ApiOutlined />)}
        {/* #263 — a pack row is a different KIND of destination (its own page, its own
            owner), so the host's three end here. The hairline paints only when a pack
            actually mounted a row: CSS `:has`, not a JS count nobody would keep in sync. */}
        <div className="ft-rail-divider" aria-hidden="true" />
        {/* Plugin surfaces. Scrollable so a pack-heavy install loses nothing. */}
        <div className="ft-rail-scroll ft-rail-scroll--plugins">
          <HostSlotOutlet
            name="shell.nav.item"
            owner={{ onMainViewChange, mainView, collapsed: true, preventSidebarFocus, pluginPageId }}
          />
        </div>
        {globalRow('settings', 'nav.settings', <SettingOutlined />)}
      </div>

      <div className="ft-rail-footer">
        {railTip(
          t(locale, collapsed ? 'nav.sider.expand' : 'nav.sider.collapse'),
          <Button
            type="text"
            size="small"
            className="ft-sider-collapse-btn ft-rail-toggle"
            icon={collapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
            onMouseDown={preventSidebarFocus}
            onClick={onToggleCollapse}
            aria-label={t(locale, collapsed ? 'nav.sider.expand' : 'nav.sider.collapse')}
            aria-expanded={!collapsed}
          />,
        )}
      </div>
    </div>
  )
}
