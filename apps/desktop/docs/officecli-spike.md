# OfficeCLI spike — win-x64 v1.0.144

实测环境: Windows, worktree `fatiao-officecli`, binary `apps/desktop/resources/officecli/officecli.exe`
tag `v1.0.144`, asset `officecli-win-x64.exe`, sha256 `e780cc6a…387e`, size 33,382,312 B (~31.8 MiB).
`--version` → `1.0.144`。无需 Office/LibreOffice，首条命令自动起 resident。

## 关键命令面结论

### a/b. `view <file> html` — stdout 输出，无需 `-o`
HTML 打到 stdout（stderr 干净）。`-o` 可选写文件。样例文件体量:
- docx(2 段落,含中文) → 51,097 B
- xlsx(4 单元格) → 8,888 B
- pptx(1 页 1 shape) → 21,774 B

```
$ officecli view sample.docx html | head
<!DOCTYPE html>
<html lang="en-US">
<head><meta charset="UTF-8">...
```

### c. `view screenshot -o x.png` — 可用退路
输出 PNG 绝对路径到 stdout，默认 1600x1200 RGB 8-bit。无 Office 也工作。
```
C:\Users\example\AppData\Local\Temp\officecli-spike\docx.png
PNG image data, 1600 x 1200, 8-bit/color RGB
```

### d. `get <docx> /body --depth 2 --json` — 段落 JSON
envelope: `{success, data:{matches, results[]}}`。段落 path 形如 `/body/p[@paraId=00100000]`，
`format.paraId` 同值。节点带 `text`/`preview`/`children`，run 子节点 `/r[N]`。
```json
{"path": "/body/p[@paraId=00100002]", "type": "paragraph",
 "text": "你好世界 Hello fatiao 测试段落。", "style": "Normal",
 "format": {"effective.size": "11pt", "effective.font.ascii": "Times New Roman", ...},
 "children": [{"path": "/body/p[@paraId=00100002]/r[1]", "type": "run", "text": "你好世界 ..."}]}
```

### e. `get <xlsx> /Sheet1 --json` — 单元格树
workbook(`/`) → sheet(`/Sheet1`) → row(`/Sheet1/row[2]`) → cell(`/Sheet1/A2`)。
cell 带 `text`(读回值)、`preview`(A1 引用)、`format.type`(`String`/`Number`)。
sheet 名先 `get / --depth 2` 看 `/Sheet1`。
```json
{"path": "/Sheet1/B2", "type": "cell", "text": "42", "preview": "B2",
 "format": {"type": "Number"}}
```

### f. `set` / `batch` 返回信封
`set` 单条: `{success, data, message}`，无 `matched` 字段。
```json
{"success": true, "data": "Updated /Sheet1/A2: value=发条",
 "message": "Updated /Sheet1/A2: value=发条"}
```
`batch --commands ... --json`: `{success, data:{results[], summary{total,executed,succeeded,failed,skipped,atomicRolledBack}}}`。
每条 `results[i] = {index, success, output}`；失败项带 `{error, code, item}`。
**中途失败会整体回滚**：`summary.atomicRolledBack:true`，实测前序/后续成功项均不落盘。
```json
"summary": {"total": 3, "executed": 3, "succeeded": 2, "failed": 1,
            "skipped": 0, "atomicRolledBack": true}
```

### g. resident / close / OFFICECLI_NO_AUTO_RESIDENT=1
- 每文件首条命令自动起 resident（独立进程 `officecli.exe __resident-serve__ <file>`），多文件=多进程。
- `close <file>` 显式释放对应进程；已 flush 的返回 `already saved to disk; nothing to close`。
- **`create` 也会自动起 resident**（无 env 时）。
- `OFFICECLI_NO_AUTO_RESIDENT=1` 阻断自动 resident：实测 env 下 `create`+`get` 后进程数 0；去掉 env 的 `get` 后进程数 1。

### h. 中文读写
正常。docx/xlsx/pptx 三格式中文 `text`/`value` 写读往返无乱码（上例 `发条标题`/`名称`/`发条`/`发条演示 PPT 标题`）。

## 备注
- 60s idle 超时未实测（需等 60s）；文档与 env 名 `OFFICECLI_RESIDENT_FLUSH` 控制 flush 节奏。
- 二进制不进 git：根 `.gitignore` 已加 `apps/desktop/resources/officecli/`。
- 拉取脚本 `scripts/fetch-officecli.mjs` tag+sha256 双 pin，可重复跑（hash 命中即跳过）。
