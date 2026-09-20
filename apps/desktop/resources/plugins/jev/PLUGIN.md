# Jev 判断（fatiao 插件）

用 [TypeSafe Jev](https://typesafe.ai)（System One 决策模型）做**快速结构化判断**：分类、路由、打分、是非闸门。它不生成文字，只回答带类型的题，返回**概率与置信度**，几百毫秒一次调用，可以一次并行多题。

## 工具

| 工具 | 参数（扁平） | 返回 |
|---|---|---|
| `plugin.jev.decide` | `state`（要判断的材料，文本或 JSON 字符串）、`questions`（JSON 字符串）、可选 `model` | `{model, answers, usage}` JSON |
| `plugin.jev.noul` | `state`、`question`（一句是非题）、可选 `model` | `{noul: 0-1, model, usage}` JSON |

三种题型（都在 `questions` 里）：

```json
{
  "route":   { "type": "choice", "instructions": "该由谁处理？",
               "criteria": { "billing": "付款与退款", "bug": "产品坏了" } },
  "urgency": { "type": "score",  "instructions": "有多紧急？",
               "criteria": ["常规", "今天处理", "客户已不满", "随时流失"] },
  "refund":  { "type": "noul",   "instructions": "客户是在要求退款吗？" }
}
```

- `choice` 返回选中的 key + 每个选项的 `probabilities` + `confidence`（`criteria` ≤ 255 项）。
- `score` 返回小数分 + 各档概率 + `confidence`（`criteria` 2–10 档，低到高，每档写具体情境）。
- `noul` 返回 0–1 的校准概率；可选 `criteria: {"true":"...","false":"..."}` 说明 yes/no 各指什么。

## 配置（插件面板 → Jev 判断 → 配置）

| 字段 | 说明 |
|---|---|
| `provider` | `typesafe`（官方 api.typesafe.ai，可能需排队）· `openrouter` · `vercel`（AI Gateway，上线期常免费）· `cloudflare`（Workers AI）· `custom`（任意兼容接口） |
| `api-key` | 对应平台的密钥：`TYPESAFE_API_KEY` / OpenRouter key / `AI_GATEWAY_API_KEY` / Cloudflare API token。**明文**存在 `dataRoot/agent/plugins/jev/config.json`，不进日志 |
| `model` | 留空用各接入方式默认：`jev-latest` / `jev-1.13` / `typesafe-ai/jev` / `typesafe/jev`；custom 留空则请求体不带 `model` |
| `custom-endpoint` | `provider=custom` 必填，完整请求地址（TypeSafe 请求/响应形状，POST JSON），例如 `https://jevtypesafeai.com/api/v1/decide` |
| `cloudflare-account-id` | `provider=cloudflare` 必填 |
| `timeout-ms` | 1000–300000，默认 60000 |

密钥获取：TypeSafe 官方 `console.typesafe.ai`（按量 $0.042/百万输入 token，输出免费）· OpenRouter 同一价格档 · Vercel AI Gateway · Cloudflare Workers AI。

逃生口：环境变量 `FATIAO_JEV_ENDPOINT` 会强制所有 provider 走指定地址（代理/自测用）。网关偶发的 502/503/504 会自动重试一次（600ms 后）。

## 注意

- **中文要自测。** TypeSafe 模型文档写明英文是主训练语言，中文可用但准确度不同；用于中文业务前请拿自己的真实样本验准确率。
- `confidence` 是概率分布的集中程度，**不是**「答对的概率」；官方明确 confidence=1 也不保证答案正确。低置信度应交给人工或更大的模型复核。
- 只吃文本：图片/音频/视频要先转成文字。`state + questions` 合计约 64k token 上限，state 尽量精简。
- 判断结果只是建议：错误代价高的动作（退款、删库、发外部消息）不要单靠它自动执行。

## 自检

```bash
node apps/desktop/resources/plugins/jev/jev.selfcheck.mjs
```

离线 mock 覆盖：provider 预设表、缺 key fail-closed（不发请求）、请求形状与 Bearer 头、Cloudflare 包装/解包、`success:false` 信封、401/400 错误映射、本地校验零请求、超时。
