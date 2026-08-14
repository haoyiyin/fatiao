import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { App, Button, Input, Space } from 'antd'
import {
  ArrowLeftOutlined,
  ArrowRightOutlined,
  ReloadOutlined,
  FolderOpenOutlined,
  CloseOutlined,
} from '@ant-design/icons'
import { useSession } from '../state/SessionContext'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'

const EMPTY_STATE: BrowserState = {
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
  alignItems: 'center',
  gap: 8,
  padding: '4px 8px',
  flexShrink: 0,
}

const inputStyle: CSSProperties = { flex: 1 }

const containerStyle: CSSProperties = {
  flex: 1,
  position: 'relative',
  minWidth: 0,
  minHeight: 0,
  overflow: 'hidden',
  background: '#fff',
}

export default function BrowserPanel(): JSX.Element {
  const { store, dispatch } = useSession()
  const { settings } = useSettings()
  const { locale } = settings
  const { message: msg } = App.useApp()

  const [state, setState] = useState<BrowserState>(EMPTY_STATE)
  const [address, setAddress] = useState('')
  const editingRef = useRef(false)
  const urlRef = useRef('')
  const containerRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    let active = true
    const unsub = window.api.browser.onState((next) => {
      if (!active) return
      setState(next)
      urlRef.current = next.url
      if (!editingRef.current) setAddress(next.url)
    })
    void window.api.browser.attach().then((res) => {
      if (!active) return
      if (!res.ok) {
        msg.warning(res.message || t(locale, 'chat.unknownError'))
        return
      }
      if (res.value) {
        setState(res.value)
        urlRef.current = res.value.url
        if (!editingRef.current) setAddress(res.value.url)
      }
    })

    const el = containerRef.current
    const report = () => {
      if (!el) return
      const r = el.getBoundingClientRect()
      void window.api.browser.setBounds({
        x: Math.round(r.x),
        y: Math.round(r.y),
        width: Math.round(r.width),
        height: Math.round(r.height),
      })
    }
    const ro = new ResizeObserver(report)
    if (el) ro.observe(el)
    report()

    return () => {
      active = false
      unsub()
      ro.disconnect()
      void window.api.browser.setBounds({ x: 0, y: 0, width: 0, height: 0 })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const doNavigate = async (url: string) => {
    const res = await window.api.browser.navigate(url)
    if (!res.ok) msg.error(res.message || t(locale, 'chat.unknownError'))
  }

  const doBack = async () => {
    const res = await window.api.browser.back()
    if (!res.ok) msg.warning(res.message || t(locale, 'chat.unknownError'))
  }

  const doForward = async () => {
    const res = await window.api.browser.forward()
    if (!res.ok) msg.warning(res.message || t(locale, 'chat.unknownError'))
  }

  const doReload = async () => {
    const res = await window.api.browser.reload()
    if (!res.ok) msg.warning(res.message || t(locale, 'chat.unknownError'))
  }

  const doOpenLocal = async () => {
    const res = await window.api.browser.openLocalFile()
    if (!res.ok) {
      msg.warning(res.message || t(locale, 'chat.unknownError'))
      return
    }
    if ('canceled' in res.value) return
    urlRef.current = res.value.url
    setAddress(res.value.url)
    editingRef.current = false
    await doNavigate(res.value.url)
  }

  const onAddressEnter = () => {
    editingRef.current = false
    const url = address.trim()
    if (url) void doNavigate(url)
  }

  const close = () => {
    if (store.activeSessionId) {
      dispatch({ type: 'ui/closeBrowserTab', sessionId: store.activeSessionId })
    }
  }

  return (
    <div style={rootStyle}>
      <div style={toolbarStyle}>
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
        <Input
          style={inputStyle}
          size="small"
          value={address}
          onChange={(e) => {
            editingRef.current = true
            setAddress(e.target.value)
          }}
          onFocus={() => {
            editingRef.current = true
          }}
          onBlur={() => {
            editingRef.current = false
            setAddress(urlRef.current)
          }}
          onPressEnter={onAddressEnter}
          placeholder={t(locale, 'output.browserAddressPlaceholder')}
          allowClear
        />
        <Button
          size="small"
          type="text"
          icon={<FolderOpenOutlined />}
          onClick={() => void doOpenLocal()}
          title={t(locale, 'output.browserOpenLocal')}
          aria-label={t(locale, 'output.browserOpenLocal')}
        />
        <Button
          size="small"
          type="text"
          icon={<CloseOutlined />}
          onClick={close}
          title={t(locale, 'output.browserClose')}
          aria-label={t(locale, 'output.browserClose')}
        />
      </div>
      <div ref={containerRef} style={containerStyle} />
    </div>
  )
}
