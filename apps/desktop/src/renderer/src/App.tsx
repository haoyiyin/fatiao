import {
  Button,
  Layout,
  List,
  Space,
  Tag,
  Typography,
  Tooltip
} from 'antd'
import { App as AntdApp } from 'antd'
import {
  PlayCircleOutlined,
  PauseCircleOutlined,
  StopOutlined,
  BugOutlined,
  SettingOutlined,
  ThunderboltOutlined,
  AimOutlined
} from '@ant-design/icons'
import { RUNTIME_DIRS, FatiaoErrorMessageZh } from '@fatiao/shared'
import type { FatiaoErrorCodeType } from '@fatiao/shared'
import './App.css'

const { Header, Footer, Sider, Content } = Layout
const { Text, Title } = Typography

const FLOW_ITEMS = [
  '启动应用 → 监控窗口',
  '读取变量表 → 生成参数',
  '截图识别 → 区域定位',
  '循环执行 → 条件分支',
  '结果写入 → 变量回写',
]
const QUICK_COMMANDS = [
  'switch window "记事本"',
  'click 100, 200',
  'send "Hello World"',
  'wait 500ms',
  'screenshot region',
]

function App(): JSX.Element {
  const { message: messageApi } = AntdApp.useApp()

  const placeholderClick = (label: string): void => {
    messageApi.info(`「${label}」— 尚未连接自动化后端`)
  }

  // Resolve error message from structured Result shape
  const resolveError = (result: { ok?: boolean; message?: string; fatiaoCode?: unknown }): string => {
    if (result.fatiaoCode && typeof result.fatiaoCode === 'string' && result.fatiaoCode in FatiaoErrorMessageZh) {
      return FatiaoErrorMessageZh[result.fatiaoCode as FatiaoErrorCodeType]
    }
    return result.message ?? String(result)
  }

  const testAutomation = async (): Promise<void> => {
    const key = 'automation-test'
    messageApi.loading({ content: '自动化测试中…', key })
    const r1 = await window.api.automationMoveTo(100, 100) as { ok: boolean; value?: unknown; message?: string; fatiaoCode?: string; zod?: boolean }
    if (!r1.ok) {
      messageApi.error({ content: resolveError(r1), key, duration: 5 })
      return
    }
    const r2 = await window.api.automationLeftClick() as { ok: boolean; value?: unknown; message?: string; fatiaoCode?: string; zod?: boolean }
    if (!r2.ok) {
      messageApi.error({ content: resolveError(r2), key, duration: 5 })
      return
    }
    messageApi.success({ content: '✓ MoveTo(100,100) + LeftClick 成功', key, duration: 3 })
  }

  return (
      <Layout className="app-layout">
        {/* ── Top toolbar ── */}
        <Header className="toolbar">
          <Space size="small">
            <Tooltip title="运行 (F5)">
              <Button
                type="primary"
                icon={<PlayCircleOutlined />}
                onClick={() => placeholderClick('运行')}
              >
                运行
              </Button>
            </Tooltip>
            <Tooltip title="停止">
              <Button
                danger
                icon={<StopOutlined />}
                onClick={() => placeholderClick('停止')}
              >
                停止
              </Button>
            </Tooltip>
            <Tooltip title="暂停">
              <Button
                icon={<PauseCircleOutlined />}
                onClick={() => placeholderClick('暂停')}
              >
                暂停
              </Button>
            </Tooltip>
            <Tooltip title="调试">
              <Button
                icon={<BugOutlined />}
                onClick={() => placeholderClick('调试')}
              >
                调试
              </Button>
            </Tooltip>
            <Tooltip title="设置">
              <Button
                icon={<SettingOutlined />}
                onClick={() => placeholderClick('设置')}
              >
                设置
              </Button>
            </Tooltip>
            <Tooltip title="自动化测试 MoveTo(100,100)+Click">
              <Button
                icon={<AimOutlined />}
                onClick={testAutomation}
              >
                测试
              </Button>
            </Tooltip>
          </Space>
          <Space>
            <Tag color="blue">数据根: %AppData%\Fatiao</Tag>
            <Tag color="green">素材: {RUNTIME_DIRS.assets}</Tag>
          </Space>
        </Header>

        <Layout className="main-area">
          {/* ── Left: 流程 ── */}
          <Sider width="50%" className="panel panel-flow">
            <div className="panel-header">
              <Title level={5} className="panel-title">流程</Title>
            </div>
            <List
              size="small"
              dataSource={FLOW_ITEMS}
              renderItem={(item) => (
                <List.Item className="flow-item">{item}</List.Item>
              )}
            />
          </Sider>

          {/* ── Right: 快捷命令 ── */}
          <Content className="panel panel-command">
            <div className="panel-header">
              <Title level={5} className="panel-title">
                <ThunderboltOutlined /> 快捷命令
              </Title>
            </div>
            <List
              size="small"
              dataSource={QUICK_COMMANDS}
              renderItem={(item) => (
                <List.Item className="command-item">
                  <code>{item}</code>
                </List.Item>
              )}
            />
          </Content>
        </Layout>

        {/* ── Bottom: 日志 + 状态栏 ── */}
        <Layout className="bottom-area">
          <div className="panel panel-log">
            <div className="panel-header">
              <Title level={5} className="panel-title">运行日志</Title>
            </div>
            <div className="log-placeholder">
              <Text type="secondary">等待后台连接…</Text>
            </div>
          </div>
          <Footer className="status-bar">
            <Text type="secondary" className="status-text">
              模式: asInvoker | 发条 v1.0
            </Text>
          </Footer>
        </Layout>
      </Layout>
  )
}

export default App
