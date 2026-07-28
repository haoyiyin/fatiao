# Windows Desktop Smoke Checklist

> **Do NOT claim smoke passed until every box is checked.**  
> P5 C# delete is **BLOCKED** until this checklist is all PASS (or risk-accept + tag `pre-csharp-delete`).

---

## ⚠️ RISK-ACCEPT

| Field | Value |
|-------|-------|
| **Date** | 2026-07-28 |
| **Operator** | waived P1.3 package + P3 smoke on Windows |
| **Gate** | Proceed to P5 C# delete with mandatory git tag `pre-csharp-delete` |
| **Residual risk** | koffi asar, no packaged installer verified on this host |

---

**Prerequisites:**

```powershell
pnpm package:desktop
# or
pnpm package:dir
```

AppData root (after first launch): `%AppData%\Fatiao`

---

## 1. Launch & Window

- [ ] **1.1** Double-click the packaged `.exe` → app launches, window title shows **发条**
- [ ] **1.2** While app is running, double-click `.exe` again → second instance is suppressed, existing window is **focused** (single-instance)

## 2. Tools Registration

- [ ] **2.1** `toolsList` includes `mouse.moveTo`
- [ ] **2.2** `toolsList` includes `vision.getColor`
- [ ] **2.3** `toolsList` includes `window.*` tools (e.g. `window.getActive`, `window.getList`, `window.focus`)

## 3. Tool Invocation

- [ ] **3.1** `toolsInvoke mouse.moveTo` with valid `x, y` → cursor moves to that position
- [ ] **3.2** `toolsInvoke vision.getColor` with valid `x, y` → returns `ok` + color value

## 4. Data Directory

- [ ] **4.1** `%AppData%\Fatiao` exists after first run
- [ ] **4.2** Contains `Generate/`, `Command/`, `素材库/` directories (created on first run if not pre-existing)

## 5. Process & Packaging

- [ ] **5.1** Process is **not** running elevated (Task Manager → Details → Elevated column = No)
- [ ] **5.2** No `fatiao-sidecar.exe` process visible (confirmed C# sidecar absent)
- [ ] **5.3** Package identity in `electron-builder` config: `productName` = **发条**
- [ ] **5.4** Package identity: `appId` = **com.fatiao.desktop**
- [ ] **5.5** Installer/launcher runs as **asInvoker** (no admin prompt on launch)

## 6. Mock Agent Smoke (Optional)

- [ ] **6.1** Connect a mock agent → agent can invoke tools and receive responses

---

## Sign-Off

| Check | Result (PASS / FAIL) | Operator | Date |
|-------|----------------------|----------|------|
| 1.1 Launch & title | | | |
| 1.2 Single-instance focus | | | |
| 2.1 toolsList mouse.moveTo | | | |
| 2.2 toolsList vision.getColor | | | |
| 2.3 toolsList window.* | | | |
| 3.1 mouse.moveTo invocation | | | |
| 3.2 vision.getColor invocation | | | |
| 4.1 AppData dir exists | | | |
| 4.2 Generate/Command/素材库 | | | |
| 5.1 Not elevated | | | |
| 5.2 No fatiao-sidecar.exe | | | |
| 5.3 productName 发条 | | | |
| 5.4 appId com.fatiao.desktop | | | |
| 5.5 asInvoker | | | |
| 6.1 Mock agent smoke (no API key / FATIAO_AGENT_MODE=mock) | | | |
| 6.2 agentRun requires sessionId (Zod fail without) | | | |
| 6.3 Multi-session: cancel session A does not kill B | | | |
| 6.4 Switch sidebar mid-run: run continues; running flag | | | |
| 6.5 agentSubscribe reattach after reload (optional) | | | |
| 6.6 pi NL path with API key (optional): tool_start mid-run | | | |
| 6.7 Concurrent cap message when >3 runs (optional) | | | |

**LLM config (main only):** env `FATIAO_LLM_API_KEY` / `FATIAO_LLM_PROVIDER` / `FATIAO_LLM_MODEL` or `%AppData%\Fatiao\llm.json`.

**Overall:** **WAIVED (risk-accept)** — see RISK-ACCEPT banner above

---

## Notes

- All checks must be performed on a **Windows** machine using the packaged output.
- If any check FAILS, document the failure in the notes below before proceeding to P4/P5.
- Once all checks PASS (or risk-accepted with `pre-csharp-delete` tag), C# delete (P5) is unblocked.

**Failure notes / risk-accept:**
