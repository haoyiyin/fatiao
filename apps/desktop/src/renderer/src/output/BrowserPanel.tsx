import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { App, Button, Space } from 'antd'
import {
  ArrowLeftOutlined,
  ArrowRightOutlined,
  ReloadOutlined,
  CloseOutlined,
  EnterOutlined,
} from '@ant-design/icons'
import { useSession } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'

const EMPTY_STATE: BrowserState = {
  tabId: '',
  attached: false,
  url: '',
  title: '',
  loading: false,
  canGoBack: false,
  canGoForward: false,
}

const rootStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  height: '100%',
  overflow: 'hidden',
}

const toolbarStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 4,
  padding: '4px 8px',
  flexShrink: 0,
}

const toolbarRowStyle: CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 4,
  minWidth: 0,
}

const addressInputStyle: CSSProperties = {
  flex: '1 1 auto',
  minWidth: 80,
  width: 0,
  height: 24,
  margin: 0,
  border: '1px solid var(--ft-border, #d9d9d9)',
  borderRadius: 4,
  padding: '0 8px',
  fontSize: 12,
  lineHeight: '22px',
  background: 'transparent',
  color: 'inherit',
  outline: 'none',
}

const containerStyle: CSSProperties = {
  flex: 1,
  position: 'relative',
  minWidth: 0,
  minHeight: 0,
  overflow: 'hidden',
  background: '#fff',
  // Native WebContentsView sits in this rect. If the HTML layer is on top,
  // clicks must fall through to the view (toolbar above stays clickable).
  pointerEvents: 'none',
}

export default function BrowserPanel({ tabId }: { tabId: string }): JSX.Element {
  const { store, dispatch } = useSession()
  const { settings } = useSettings()
  const { locale } = settings
  const { message: msg } = App.useApp()

  const [state, setState] = useState<BrowserState>(EMPTY_STATE)
  const [address, setAddress] = useState('')
  const editingRef = useRef(false)
  const urlRef = useRef('')
  const addressRef = useRef('')
  const containerRef = useRef<HTMLDivElement | null>(null)
  const sessionIdRef = useRef(store.activeSessionId)
  sessionIdRef.current = store.activeSessionId
  const lastTitleUrlRef = useRef({ title: '', url: '' })

  useEffect(() => {
    let active = true
    lastTitleUrlRef.current = { title: '', url: '' }
    const unsub = window.api.browser.onState((next) => {
      if (!active) return
      if (next.tabId !== tabId) return
      setState(next)
      urlRef.current = next.url
      if (next.title !== lastTitleUrlRef.current.title || next.url !== lastTitleUrlRef.current.url) {
        lastTitleUrlRef.current = { title: next.title, url: next.url }
        const sid = sessionIdRef.current
        if (sid) {
          dispatch({
            type: 'ui/updateBrowserTab',
            sessionId: sid,
            tabId,
            title: next.title,
            url: next.url,
          })
        }
      }
      if (!editingRef.current) {
        addressRef.current = next.url
        setAddress(next.url)
      }
    })
    void window.api.browser.attach({ tabId }).then((res) => {
      if (!active) return
      if (!res.ok) {
        msg.warning(res.message || t(locale, 'chat.unknownError'))
        return
      }
      if (res.value) {
        setState(res.value)
        urlRef.current = res.value.url
        if (!editingRef.current) {
          addressRef.current = res.value.url
          setAddress(res.value.url)
        }
      }
    })

    const el = containerRef.current
    const report = () => {
      if (!el) return
      const r = el.getBoundingClientRect()
      void window.api.browser.setBounds({
        tabId,
        x: Math.round(r.x),
        y: Math.round(r.y),
        width: Math.round(r.width),
        height: Math.round(r.height),
      })
    }
    const ro = new ResizeObserver(report)
    if (el) ro.observe(el)
    report()

    void window.api.browser.focus({ tabId })

    return () => {
      active = false
      unsub()
      ro.disconnect()
      void window.api.browser.setBounds({ tabId, x: 0, y: 0, width: 0, height: 0 })
    }
  }, [tabId])

  const doNavigate = async (url: string) => {
    const res = await window.api.browser.navigate({ tabId, url })
    if (!res.ok) msg.error(res.message || t(locale, 'chat.unknownError'))
  }

  const doBack = async () => {
    const res = await window.api.browser.back({ tabId })
    if (!res.ok) msg.warning(res.message || t(locale, 'chat.unknownError'))
  }

  const doForward = async () => {
    const res = await window.api.browser.forward({ tabId })
    if (!res.ok) msg.warning(res.message || t(locale, 'chat.unknownError'))
  }

  const doReload = async () => {
    const res = await window.api.browser.reload({ tabId })
    if (!res.ok) msg.warning(res.message || t(locale, 'chat.unknownError'))
  }

  const onAddressEnter = () => {
    const url = addressRef.current.trim()
    if (!url) return
    editingRef.current = false
    void doNavigate(url)
  }

  const close = () => {
    void window.api.browser.close({ tabId })
    if (store.activeSessionId) {
      dispatch({ type: 'ui/closeBrowserTab', sessionId: store.activeSessionId, tabId })
    }
  }

  return (
    <div style={rootStyle}>
      <div style={toolbarStyle}>
        <div style={toolbarRowStyle}>
          <Space size={2}>
            <Button
              size="small"
              type="text"
              icon={<ArrowLeftOutlined />}
              disabled={!state.canGoBack}
              onClick={() => void doBack()}
              title={t(locale, 'output.browserBack')}
              aria-label={t(locale, 'output.browserBack')}
            />
            <Button
              size="small"
              type="text"
              icon={<ArrowRightOutlined />}
              disabled={!state.canGoForward}
              onClick={() => void doForward()}
              title={t(locale, 'output.browserForward')}
              aria-label={t(locale, 'output.browserForward')}
            />
            <Button
              size="small"
              type="text"
              icon={<ReloadOutlined />}
              loading={state.loading}
              onClick={() => void doReload()}
              title={t(locale, 'output.browserReload')}
              aria-label={t(locale, 'output.browserReload')}
            />
          </Space>
          <span style={{ flex: 1 }} />
          <Button
            size="small"
            type="text"
            icon={<CloseOutlined />}
            onClick={close}
            title={t(locale, 'output.browserClose')}
            aria-label={t(locale, 'output.browserClose')}
          />
        </div>
        <div style={toolbarRowStyle}>
          <input
            style={addressInputStyle}
            value={address}
            onChange={(e) => {
              editingRef.current = true
              addressRef.current = e.target.value
              setAddress(e.target.value)
            }}
            onFocus={(e) => {
              editingRef.current = true
              e.currentTarget.select()
            }}
            onBlur={() => {
              editingRef.current = false
              addressRef.current = urlRef.current
              setAddress(urlRef.current)
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                onAddressEnter()
              }
            }}
            placeholder={t(locale, 'output.browserAddressPlaceholder')}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            aria-label={t(locale, 'output.browserAddressPlaceholder')}
          />
          <Button
            size="small"
            type="primary"
            icon={<EnterOutlined />}
            onMouseDown={(e) => e.preventDefault()}
            onClick={onAddressEnter}
            title={t(locale, 'output.browserAddressPlaceholder')}
            aria-label={t(locale, 'output.browserAddressPlaceholder')}
          />
        </div>
      </div>
      <div ref={containerRef} style={containerStyle} />
    </div>
  )
}
