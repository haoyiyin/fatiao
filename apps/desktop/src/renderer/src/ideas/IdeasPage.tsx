/**
 * 灵感页（Ideas）。
 *
 * 本轮只占位：导航项 + 空态。内容是后续批次的事（从活动/历史里派生建议、
 * 或用户自己收藏的提示词），这里刻意不 invent 数据。
 *
 * 结构语言与活动页一致（`ft-auto-panel` / `ft-auto-body` + 行内 style），
 * 不新建 css 文件。标题用 `Title level={4}`，与设置页同级，不跟正文同字号。
 */
import { Empty, Typography } from 'antd'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'

const { Title } = Typography

export default function IdeasPage(): JSX.Element {
  const { settings } = useSettings()
  const { locale } = settings
  return (
    <div className="ft-auto-panel">
      <div className="ft-auto-body">
        <div style={{ width: '100%', maxWidth: 980, margin: '0 auto' }}>
          <Title level={4} style={{ marginTop: 0 }}>
            {t(locale, 'nav.ideas')}
          </Title>
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={t(locale, 'ideas.empty')}
            style={{ margin: '48px 0' }}
          />
        </div>
      </div>
    </div>
  )
}
