import { Typography, Tag } from 'antd'
import { useSettings } from '../state/SettingsContext'
import { t } from '../i18n/i18n'
import {
  APP_VERSION,
  APP_COPYRIGHT_YEAR,
  APP_PRODUCT_NAME,
  APP_PRODUCT_ID,
  OPEN_SOURCE_NOTICES
} from './openSourceNotices'

const { Title, Paragraph, Text } = Typography

export default function AboutSection(): JSX.Element {
  const { settings } = useSettings()
  const { locale } = settings

  return (
    <div>
      <Title level={4} style={{ marginTop: 0 }}>
        {t(locale, 'settings.about.title')}
      </Title>
      <Paragraph style={{ marginBottom: 4 }}>
        <Text strong>
          {APP_PRODUCT_NAME} / {APP_PRODUCT_ID}
        </Text>
      </Paragraph>
      <Paragraph type="secondary" style={{ marginBottom: 4 }}>
        {t(locale, 'settings.about.version', { version: APP_VERSION })}
      </Paragraph>
      <Paragraph type="secondary" style={{ marginBottom: 24 }}>
        {t(locale, 'settings.about.copyright', { year: String(APP_COPYRIGHT_YEAR) })}
      </Paragraph>

      <Title level={5}>{t(locale, 'settings.about.ossTitle')}</Title>
      <Paragraph type="secondary" style={{ marginBottom: 12 }}>
        {t(locale, 'settings.about.ossIntro')}
      </Paragraph>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {OPEN_SOURCE_NOTICES.map((item) => (
          <div
            key={item.name}
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'baseline',
              gap: 8,
              rowGap: 4
            }}
          >
            <Text style={{ minWidth: 0 }}>{item.name}</Text>
            <Tag style={{ marginInlineEnd: 0 }}>{item.license}</Tag>
            {item.note ? (
              <Text type="secondary" style={{ fontSize: 12 }}>
                {item.note}
              </Text>
            ) : null}
          </div>
        ))}
      </div>
      <Paragraph type="secondary" style={{ marginTop: 16, marginBottom: 8, fontSize: 12 }}>
        {t(locale, 'settings.about.apacheNote')}
      </Paragraph>
      <Paragraph type="secondary" style={{ fontSize: 12 }}>
        {t(locale, 'settings.about.ossMore')}
      </Paragraph>
    </div>
  )
}
