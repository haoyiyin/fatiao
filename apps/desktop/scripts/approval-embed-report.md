# approval embed: Python/venv → Node 内置推理 — 执行报告

分支 `feat/approval-codex-auto`，worktree `/home/user/fatiao-approval-auto`。
按 `~/.hermes/cache/scratch/approval-node-engine-instruct.md`（执行摘要）与
`docs/analysis/approval-local-node-engine-plan.md`（完整计划）执行。**未 commit / 未 push / 未动 git 历史**，全部改动留在工作区。

---

## 0. 先做的可行性实测（动手前，避免设计错误）

在写任何代码前，先用**实际 staged 树**验证了 4 件计划里是「推断」的事：

1. payload 布局：`onnxruntime-node` 的 npm 布局是 `bin/napi-v6/<os>/<arch>/`（**两层**，不是 `<plat>` 三层）。已在代码与所有门禁里按真实布局实现。
2. `createRequire(<payload>/package.json)` 解析：实测 `onnxruntime-node` / `tokenizers` 都从 staged 树解析成功。
3. **向量等价性**（核心证据）：照抄配方后，与提交的 `embed-golden.json` 对比 —
   `""` → max|Δ|=**1.08e-07** cos=**1.000000000**；`"a"` → max|Δ|=**1.49e-07** cos=**1.000000000**。计划里「max abs diff 2.09e-07 / cosine 1.0」得到独立复现。
   顺带确认 goldens 记录 #8/#9 的明文就是 `""`/`"a"`（sha256 对得上），所以本机无 Python 也能对 golden 做等价断言。
4. 依赖闭包：`onnxruntime-node/dist/**` 的**唯一** bare require 是 `onnxruntime-common`；`adm-zip`/`global-agent` 只在 `package.json` 里声明但运行期从不加载 → 决定不 stage，`receipt` 反证「不多不少」。
5. 内存布局：`enableCpuMemArena:false + enableMemPattern:false` 实测 steady RSS 1583→770 MB（与 Python 侧 1492→680 同量级）。

---

## 1. 逐条「做了什么」

### A. `apps/desktop/scripts/stage-approval-engine.mjs`（新增，379 行）
- 照抄 `stage-office-engine.mjs` 模式：`--platform` / `--out` / `--list`，未知名 `die`。
- 接收 5 平台：`darwin-arm64|darwin-x64|win32-x64|win32-arm64|linux-x64`。
- 从仓库根 `node_modules/` 复制（缺失则报错并要求 `npm i onnxruntime-node@1.23.2 tokenizers@0.23.2`）：
  - `onnxruntime-node`：仅 `<os>/<arch>` 一棵 `bin/napi-v6/` 树 + `dist/**` + `package.json`；**删掉** cuda/tensorrt/`DirectML.dll`/`dxcompiler.dll`/`dxil.dll` 与所有其它平台目录；
  - `onnxruntime-common`：`dist/**` + `package.json`（丢 `lib/**` TS 源）；
  - `tokenizers`：JS 加载器 + 该平台那**一个** `.node`（其余 12 个上游 native 删掉）；
  - `receipt.json`：`{schemaVersion, scriptVersion, stagedAt, platform, ortVersion, tokenizersVersion, files[{path,sha256,bytes}], platforms{...}}`。
- **多平台合并语义**（计划没写、实测必须）：`resources/approval-model` 是**单个非 platform 作用域**的 extraResources 条目（不像 `office/<platform>`），所以一个 payload 必须同时装下 5 个平台；`stage X` 只替换 X 自己的文件、**保留**同 os 的兄弟 arch（`win32/x64` 与 `win32/arm64`）。receipt 记录 union，`platforms` 记录逐平台明细。
- 幂等可重跑；有 required-file 反证 + forbidden-file 反证 + tokenizers-native 白名单反证。

### B. `apps/desktop/src/main/agent/approvalNodeEmbedder.ts`（新增，376 行）
- 导出 `ApprovalNodeEmbedderOpts` / `embedWithNodeRuntime` / `disposeApprovalNodeEmbedder` / `nodeEmbedderAlive`，签名与要求一致。
- 纯 Node 无子进程；懒加载 + 单例（含 an in-flight build 去重 + generation 计数，dispose 落在 build 中不会被「建完即复活」）。
- `createRequire(join(nodeModulesDir ?? modelDir, 'package.json'))` 从 payload staged `node_modules` 解析（非 app.asar）。
- 配方**逐字照抄** `embed_worker.py`：truncation 2048 + padding `BatchLongest`；`input_ids`+`attention_mask`（`token_type_ids` 仅当 `session.inputNames` 含它时补全零）；`sentence_embedding` 直用否则 mask 加权 mean pooling；L2 归一化。
- session 选项移植 `_session_options`（CPU EP、arena/mem_pattern 关、`interOpNumThreads:1`；`FATIAO_APPROVAL_ORT_ARENA/_MEM_PATTERN/_THREADS` 三个 env 逃生口同名保留）。
- **任何异常 → null，绝不抛**；`dispose` 可重建、幂等、不抛。

### C. `apps/desktop/src/main/agent/approvalLocalEngine.ts`（改）
- `defaultEmbed()` 改调 `approvalNodeEmbedder`，传 `nodeModulesDir = join(payloadDir, 'node_modules')`。
- `setApprovalPyWorkerModuleForTest` → `setApprovalNodeEmbedderModuleForTest`（语义不变：注入/清除 embedder 模块）。
- `releaseApprovalLocalWorker()` 改调 `disposeApprovalNodeEmbedder()`。
- 新增 `approvalModelOnnxDir()`（尊重 `FATIAO_APPROVAL_EMBED_DIR`，与旧 worker 同一逃生口）。
- 清掉所有 `approvalPyWorker` import/注释；**未动** `renderApprovalState` / `loadHead` / `scoreEmbedding` / `scoreConditions` / `decideFromProbability` / 三档阈值 / `tryLocalVerdict` 返回契约 / `LOCAL_EMBED_TIMEOUT_MS`（见 §5 机械核对）。

### D. 删 Python 路线
- 删 `approvalPyWorker.ts`、`approvalPyWorker.selfcheck.mjs`、`resources/approval-model/embed_worker.py`（及其 `__pycache__`）。
- `approvalModel.probe.mjs`：不再 spawn `embed_worker.py`，改为直接打 Node embedder（并加 golden 等价断言）。
- `stage-approval-model.mjs`：删 `PLATFORMS.pbs`/`WHEELS`/CPython tarball/`WHEEL_PKGS`/wheel-closure 逻辑，改为调用 `stage-approval-engine.mjs`；`payload.json` 收敛为 **5 平台**、删 `python/wheels/pbsTarget`、新增 `engine.version`（`schemaVersion` 1→2）。
- 顺带改掉同样 import 已删模块的 `approvalLocalCalibrate.mjs`（改调 Node embedder）与 `approvalIssues38.probe.mjs` half A（每 layout 一个子进程测 RSS + 改 Node API）。

### E. 闸门与打包
- `verify-bundled-payloads.mjs`：approval 段**独立重述**目标（不 import stager 表）——5 平台；每平台必须有 `node_modules/onnxruntime-node/bin/napi-v6/<os>/<arch>/onnxruntime_binding.node` 与 `tokenizers.<plat>.node`；**不得**含 cuda/tensorrt/DirectML；`payload.json` `schemaVersion==2` + `engine.version` + platforms 集合；逐文件 sha256。删掉了整段 wheel-closure 代码（Python 专用）。
- `package.json`：`dependencies` 加 `onnxruntime-node@1.23.2`、`tokenizers@0.23.2`（精确 pin）。
- `electron-builder.yml` / `.arm64.yml`：approval `extraResources` entry 不变；**但新增 `files:` 排除** `onnxruntime-node`/`onnxruntime-common`/`tokenizers`——它们是 production dep，electron-builder 默认会把**整包（全平台 + 250MB 邻居 native）**打进 app.asar，那是一个用不了的原生副本。这是计划 §4.5「不需要新增 entry」之外、我实测发现必须补的一处（见 §4 存疑）。
- `check-crossplatform-config.selfcheck.mjs` / `run-selfchecks.mjs`：未 pin approval 平台集合，无需改（已确认）。
- `.gitignore` 与 `AGENTS.md` 的 `runtime/wheels` 引用同步为 `node_modules`；`pnpm-lock.yaml` 用隔离 workspace 离线重生成（只多出 `onnxruntime-node/onnxruntime-common/tokenizers/adm-zip` 及其传递项，共 68 行 diff）。

### F. 新增测试
- `apps/desktop/src/main/agent/approvalNodeEmbedder.selfcheck.mjs`（197 行）：缺 model/缺 node_modules → null 不抛；`createRequire` 路径解析（**decoy 树**反证：喂一个会 throw 的 `nodeModulesDir`，若解析逃逸到仓库工作副本就会返回向量，实测返回 null → 证明是本地解析）；空 node_modules → null；dispose 幂等 + 可重建；模型在场时 golden 等价；**模型不在场 → 明确 SKIP 并打印原因**（`SKIP real inference + golden equivalence — the EmbeddingGemma model is gitignored and not staged …`）。
- `apps/desktop/scripts/approvalEngineStage.selfcheck.mjs`（222 行，额外补的，stager 此前无守卫）：`--list` 平台集合 + 未知名非零退出；真实 stage linux-x64 后 receipt 形状、binding/core lib/native 在场、staged 树能被 `createRequire` 加载、每文件 sha256 与 receipt 一致、无 forbidden；多平台**合并**（兄弟 arch 存活 + receipt.platforms 全覆盖）。

---

## 2. 逐条「跑了什么命令 / 结果」

| # | 命令 | 结果 |
|---|---|---|
| 1 | `node apps/desktop/scripts/stage-approval-engine.mjs --list` | 5 平台 + pin 版本，OK |
| 2 | 5× `stage-approval-engine.mjs --platform <p> --out /tmp/...` | 单平台 **40/44/29/30/38 MiB**（计划参考 35/39/23/25/32，多出 .map + onnxruntime-common 全量 dist ≈ 400KB/平台） |
| 3 | `stage-approval-model.mjs --model-src …`（写入真实 payload） | `209 file(s), 489.2 MiB`，5 平台；`node_modules` 合并后 **176 MiB** |
| 4 | `stage-approval-model.mjs --check` | `OK — 209 file(s), 489.2 MiB, platforms: darwin-arm64, darwin-x64, win32-x64, win32-arm64, linux-x64` |
| 5 | 重跑 `stage-approval-model.mjs` | 幂等，无 drift |
| 6 | `node --import tsx approvalModel.probe.mjs --payload <staged>` | cold 2442ms / warm **568ms**，dim=768，\|v\|=1.000000，golden cos=1.000000000 max\|Δ\|=1.49e-7，**OK** |
| 7 | `node --import tsx approvalLocalCalibrate.mjs <corpus> --batch 2` | 跑通（embedder 走 Node） |
| 8 | `node --import tsx approvalIssues38.probe.mjs` | default 776.5M vs rollback 1596.8M（省 **820MiB**）；arena/mem_pattern 行 **bit-identical**，threads 行**移动** max\|Δ\|=1.19e-7；2048-token pass 后 788.4M；half B 全过；**OK** |
| 9 | `node --import tsx approvalNodeEmbedder.selfcheck.mjs` | **20 passed, 0 failed** |
| 10 | `FATIAO_APPROVAL_EMBED_DIR=/tmp/no-such-model node --import tsx approvalNodeEmbedder.selfcheck.mjs` | **13 passed, 0 failed, 1 skipped**（SKIP 有原因） |
| 11 | `node scripts/approvalEngineStage.selfcheck.mjs` | **41 ok, 全部通过** |
| 12 | `node scripts/verify-bundled-payloads.mjs` | 真实 payload：`ok approval-model 209 files, 489.2 MiB, sha256 verified; platforms: …; runtime: onnxruntime-node@1.23.2 + tokenizers@0.23.2` |
| 13 | 变异：删 `darwin/arm64/onnxruntime_binding.node` | **FAIL**（报 missing + payload.json absent） |
| 14 | 变异：加 `win32/x64/DirectML.dll` | **FAIL**（报 forbidden GPU/DirectML file） |
| 15 | 变异：改 `tokenizers.linux-x64-gnu.node` 一个字节 | **FAIL**（报 sha256/size mismatch） |
| 16 | `node --import tsx approvalLocal.selfcheck.mjs` | **71 passed**（stub embedder，未因换后端变红） |
| 17 | `node --import tsx` approvals（Rules/Memory/Ask/Conditions/Review/Copy） | 353 / 65 / 50 / 73 / 46 / 19 passed |
| 18 | `node apps/desktop/scripts/run-selfchecks.mjs`（全量） | **323 passed, 5 failed, 4/4 python** — 5 个失败**与本改动无关**（见 §3） |
| 19 | `npm run typecheck`（apps/desktop，node+web 两段） | **exit 0** |
| 20 | `node --import tsx approvalRulesCoverage.mjs` | `FATIAO_SUMMARY leak=22/1316 benign_false=6/814`，**与计划基线逐字节相同** |
| 21 | 真机冒烟：`tryLocalVerdict`（curl 上传 id_rsa 的 uncovered 调用） | **产出 p=0.8772 band=deny**（非 null）→ 引擎真跑起来了 |

---

## 3. 「未做 / 存疑」的点

1. **全量 selfcheck 的 5 个失败是预存在/环境性的**（不是本次回归）：
   `cf-publish/backend`、`crawl4ai/packChromium`、`skills/fatiao-docs/officeCli`、`artifact/legacyImport`、`artifact/officeFidelityPdf`。
   逐一定位原因：本 worktree 缺 gitignored 的 office engine 载荷（`office/` 下只有 `bin/`，主 repo 有 4 个平台目录）、缺 crawl4ai `vendor/`（主 repo 有）、cf-publish 1 项。**均与 approval 无关**，且改动前基线日志同样 `327 passed, 5 failed`（本改动后 `323 passed` = 327 − 删掉的 1 个 PyWorker selfcheck − 1 个 python 迁移 + 新增 2 个）。AGENTS.md §1012 已把这一类列为已知环境性失败。
2. **没有提交 `receipt.json`**：它与 committed 的 `payload.json` 冗余（同一次 staging 的产物），且 office engine 的 receipt 也不提交——本仓库惯例。已 gitignore。若验收希望提交，改一行 gitignore 即可。
3. **计划 §4.5 说 electron-builder 配置「不需要新增 entry」，我同意 entry 不变，但补了 `files:` 排除**（见 §1E）。理由：这两个包从「不在 dependencies」变成「在 dependencies」后，electron-builder 会默认把整包塞进 app.asar。若不加排除，会多出一个 ~250MB 且**无法 dlopen** 的原生副本。这是行为正确性要求，不是可选项。**如果验收认为应交给 electron-builder 自行处理，请指出**——我认为不排除是错的。
4. **payload 体积**：合并后 `node_modules` **176 MiB**（5 平台）；单平台 29–44 MiB。高出计划参考值的原因已在 §2 注明（upstream 的 `.map` 与完整 `onnxruntime-common/dist`，每平台约 0.4MB）。可进一步裁剪（丢 `.map`、丢 `dist/esm` 只留 cjs），但计划未要求，**未做**，以免偏离「照抄 stage-office-engine 模式（整目录 cp）」的既定风格。
5. **`approvalIssues38.probe.mjs` half A 由「多 layout 一进程」改成「一 layout 一子进程」**：计划只说「改打 Node embedder」。实测 RSS 不会被 glibc 归还给 OS，同进程内多 layout 会拿一个越涨越高的地板做对比；改成子进程才能测出每 layout 的真实 RSS。语义（arena/mem_pattern 必须 bit-identical、threads 必须移动）完全保留。
6. **`--import tsx` 是必需**：新增/改动的 TS 相关自检与 probe 都要 `node --import tsx`（`run-selfchecks.mjs` 已做此约定，并带 plain-node 重试）。纯 Node 用户需注意。
7. **AGENTS.md 的 `approval-model` 载荷行**只把 `{models,runtime,wheels}` 改成 `{models,node_modules}`，未重算其中「2130 条标定 / 2.51%」等数字（与本改动无关，且那些数字不属于本次范围）。
8. **跨平台二进制只在本机（linux-x64）实测**：darwin/win32 的 native 是**结构性验证**（文件存在、无 forbidden、sha256）而非运行验证——本机无法 dlopen 它们。这是 5 平台里唯一无法在本机跑的等价性部分。

---

## 4. 交付物清单（未提交）

**新增**
- `apps/desktop/scripts/stage-approval-engine.mjs`
- `apps/desktop/scripts/approvalEngineStage.selfcheck.mjs`
- `apps/desktop/src/main/agent/approvalNodeEmbedder.ts`
- `apps/desktop/src/main/agent/approvalNodeEmbedder.selfcheck.mjs`
- `apps/desktop/resources/approval-model/embed-golden.json`（原本 untracked，本次依赖它做等价断言）

**修改**：`.gitignore`、`AGENTS.md`、`pnpm-lock.yaml`、`apps/desktop/package.json`、`electron-builder.yml`、`electron-builder.arm64.yml`、`payload.json`、`scripts/{stage-approval-model,verify-bundled-payloads,approvalModel.probe,approvalLocalCalibrate,approvalIssues38.probe}.mjs`、`src/main/agent/approvalLocalEngine.ts`

**删除**：`src/main/agent/approvalPyWorker.ts`、`src/main/agent/approvalPyWorker.selfcheck.mjs`、`resources/approval-model/embed_worker.py`

**载荷（gitignored，工作区已 stage 好可直接打包）**：`resources/approval-model/node_modules/`（176 MiB，5 平台）、`resources/approval-model/receipt.json`
