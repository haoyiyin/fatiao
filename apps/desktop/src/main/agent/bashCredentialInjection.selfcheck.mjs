#!/usr/bin/env node
/**
 * bashCredentialInjection selfcheck — API key Channel B (#120).
 *
 * Why: bash.credentialIds may inject vault secrets into the child env ONLY,
 * never pollute process.env, and must scrub raw / URL-encoded / Base64 echoes
 * including a secret split across stdout chunks. Credentials not explicitly
 * allowed for bash, login credentials, and cross-bot ids must fail closed.
 * Approval gating must bypass routine allowlist / Layer-0 auto-allow / memory /
 * Guardian, force a one-shot human card displaying only label + $ENV_VAR, and
 * fail closed unattended. Diag entries must redact sensitive keys.
 *
 * Run (repo root):
 *   node --import tsx apps/desktop/src/main/agent/bashCredentialInjection.selfcheck.mjs
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { registerHooks } from 'node:module'

// Guard node_modules so pi's cross-spawn require('./lib/parse') is untouched.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@fatiao/shared') {
      return nextResolve(
        pathToFileURL(join(process.cwd(), 'packages/shared/src/index.ts')).href,
        context,
      )
    }
    if (
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !/\.(ts|mjs|cjs|js|json)$/.test(specifier) &&
      !context.parentURL?.includes('/node_modules/') &&
      (context.parentURL?.includes('/apps/desktop/') ||
        context.parentURL?.includes('/packages/shared/'))
    ) {
      return nextResolve(specifier + '.ts', context)
    }
    return nextResolve(specifier, context)
  },
})
globalThis.__filename = fileURLToPath(new URL('./bashGuard.ts', import.meta.url))
globalThis.__dirname = fileURLToPath(new URL('.', import.meta.url))

const root = mkdtempSync(join(tmpdir(), 'fatiao-bash-cred-'))
const ws = mkdtempSync(join(tmpdir(), 'fatiao-bash-cred-ws-'))
process.env.FATIAO_DATA_ROOT = root

const { setSecretBackendForTest } = await import('./credentials/secretBox.ts')
setSecretBackendForTest({
  available: () => true,
  encrypt: (plain) => Buffer.from(`XOR:${Buffer.from(plain, 'utf8').toString('base64')}`, 'utf8'),
  decrypt: (sealed) => {
    const text = sealed.toString('utf8')
    if (!text.startsWith('XOR:')) throw new Error('bad ciphertext')
    return Buffer.from(text.slice(4), 'base64').toString('utf8')
  },
})

const { createBotCredential, resolveBotBashCredentials } = await import('../bots/credentials/store.ts')
const { createBashWithHardTimeout, ensurePiBashTools } = await import('./bashGuard.ts')
const { appendDiag } = await import('./agentDiag.ts')
const { matchRoutineAllowlist, matchReadOnlyBash } = await import('./routineAllowlist.ts')
const toolApproval = await import('./toolApproval.ts')
const approvalUi = await import('./approvalUi.ts')
const approvalPolicy = await import('./approvalPolicy.ts')
const approvalMemory = await import('./approvalMemory.ts')

let total = 0
let failed = 0
function check(name, cond, detail) {
  total++
  if (cond) console.log(`PASS  ${name}`)
  else {
    failed++
    console.log(`FAIL  ${name}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}

const SECRET = 'S3cr3t/Value+ABC=123'

try {
  const myKey = createBotCredential(root, 'bot-a', {
    kind: 'api_key',
    label: 'My API',
    allowedDomains: [],
    authScheme: 'bearer',
    envVarName: 'MY_API_KEY',
    allowBashEnv: true,
    apiKey: SECRET,
  })
  const noBash = createBotCredential(root, 'bot-a', {
    kind: 'api_key',
    label: 'No Bash',
    allowedDomains: ['api.example.com'],
    authScheme: 'bearer',
    envVarName: 'NO_BASH_KEY',
    allowBashEnv: false,
    apiKey: 'no-bash-secret-456',
  })
  const login = createBotCredential(root, 'bot-a', {
    kind: 'login',
    label: 'Login',
    domains: ['login.example.com'],
    username: 'alice',
    password: 'login-secret-789',
  })
  const otherBot = createBotCredential(root, 'bot-b', {
    kind: 'api_key',
    label: 'Other Bot',
    allowedDomains: [],
    authScheme: 'bearer',
    envVarName: 'OTHER_BOT_KEY',
    allowBashEnv: true,
    apiKey: 'other-bot-secret-012',
  })

  const resolverFor = (botId) => async (credentialIds) => {
    const r = resolveBotBashCredentials(root, botId, credentialIds)
    return r.ok ? { ok: true, env: r.env, secrets: r.secrets } : { ok: false, error: r.error }
  }

  await ensurePiBashTools()
  const makeTool = (resolver) =>
    createBashWithHardTimeout(ws, undefined, undefined, undefined, resolver)

  const resultText = (result) => {
    if (!result || typeof result !== 'object') return String(result ?? '')
    const content = result.content
    if (!Array.isArray(content)) return JSON.stringify(result)
    return content
      .filter((part) => part && part.type === 'text')
      .map((part) => part.text)
      .join('')
  }

  // ── 1. single-child env injection + no parent pollution ───────────────────
  {
    delete process.env.MY_API_KEY
    const tool = makeTool(resolverFor('bot-a'))
    const res = await tool.execute(
      'call-env',
      {
        command: `node -p "process.env.MY_API_KEY === '${SECRET}' ? 'OK' : 'BAD'"`,
        credentialIds: [myKey.id],
      },
      undefined,
      undefined,
      undefined,
    )
    const text = resultText(res)
    check('1.1 child process sees injected env secret (command prints OK)',
      text.includes('OK') && !text.includes('BAD'), text)
    check('1.2 parent process.env is NOT polluted', process.env.MY_API_KEY === undefined)
  }

  // ── 2. stdout / stderr / encoded / chunk-boundary redaction ───────────────
  {
    const tool = makeTool(resolverFor('bot-a'))
    const run = (command) =>
      tool.execute('call-scrub', { command, credentialIds: [myKey.id] }, undefined, undefined, undefined)

    const rawText = resultText(await run('node -p "process.env.MY_API_KEY"'))
    check('2.1 raw stdout secret scrubbed to [REDACTED]',
      rawText.includes('[REDACTED]') && !rawText.includes(SECRET), rawText)

    const enc = encodeURIComponent(SECRET)
    const encText = resultText(await run('node -p "encodeURIComponent(process.env.MY_API_KEY)"'))
    check('2.2 URL-encoded stdout secret scrubbed',
      encText.includes('[REDACTED]') && !encText.includes(SECRET) && !encText.includes(enc), encText)

    const b64 = Buffer.from(SECRET, 'utf8').toString('base64')
    const b64Text = resultText(await run('node -p "Buffer.from(process.env.MY_API_KEY).toString(\'base64\')"'))
    check('2.3 Base64 stdout secret scrubbed',
      b64Text.includes('[REDACTED]') && !b64Text.includes(SECRET) && !b64Text.includes(b64), b64Text)

    const splitText = resultText(
      await run(
        'node -e "const s=process.env.MY_API_KEY; process.stdout.write(s.slice(0,5)); setTimeout(()=>process.stdout.write(s.slice(5)),80)"',
      ),
    )
    check('2.4 secret split across stdout chunks still scrubbed',
      splitText.includes('[REDACTED]') && !splitText.includes(SECRET) && !splitText.includes('S3cr3'), splitText)

    let stderrMessage = ''
    try {
      await run('node -e "console.error(process.env.MY_API_KEY); process.exit(1)"')
    } catch (err) {
      stderrMessage = err instanceof Error ? err.message : String(err)
    }
    check('2.5 stderr secret in thrown error scrubbed',
      stderrMessage.includes('[REDACTED]') && !stderrMessage.includes(SECRET), stderrMessage)
  }

  // ── 3. refusal: missing resolver / allowBashEnv / login / cross-bot ───────
  {
    const marker = join(ws, 'should-not-exist.txt')
    const command = `node -e "require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')"`
    const refused = async (tool, credentialIds) => {
      let msg = ''
      try {
        await tool.execute('call-refuse', { command, credentialIds }, undefined, undefined, undefined)
      } catch (err) {
        msg = err instanceof Error ? err.message : String(err)
      }
      return msg
    }

    const noResolverMsg = await refused(makeTool(undefined), [myKey.id])
    check('3.1 missing resolver refuses before running shell',
      /resolver is unavailable/i.test(noResolverMsg) && !existsSync(marker), noResolverMsg)

    const resolverA = resolverFor('bot-a')
    const noBashMsg = await refused(makeTool(resolverA), [noBash.id])
    check('3.2 allowBashEnv !== true refused',
      /not allowed for bash env/i.test(noBashMsg) && !existsSync(marker), noBashMsg)

    const loginMsg = await refused(makeTool(resolverA), [login.id])
    check('3.3 login credential refused',
      /not an api_key/i.test(loginMsg) && !existsSync(marker), loginMsg)

    const crossMsg = await refused(makeTool(resolverA), [otherBot.id])
    check('3.4 cross-bot credential refused',
      /not found/i.test(crossMsg) && !existsSync(marker), crossMsg)
  }

  // ── 4. approval gating: routine/Layer0 bypass + one-shot human card ───────
  {
    approvalUi.__resetApprovalUiForTest()
    toolApproval.__resetApprovalState()
    approvalMemory.__resetApprovalMemoryForTest()
    approvalPolicy.setApprovalPolicyForTest({ allowPatterns: ['*'] })

    const reqArgs = { command: 'ls -la', credentialIds: [myKey.id] }
    check('4.1 bash credential call never matches routine allowlist',
      matchRoutineAllowlist({ toolName: 'bash', args: reqArgs }, { cwd: ws }) === null)
    check('4.2 matchReadOnlyBash rejects credentialIds',
      matchReadOnlyBash({ toolName: 'bash', args: reqArgs }, ws) === null)

    const seen = []
    let promptCalls = 0
    approvalUi.setApprovalPromptHandlerForTest((input) => {
      promptCalls++
      seen.push(input)
      return { approved: true, outcome: 'approved_once', requestId: 'cred', choice: 'once' }
    })

    const sessionId = 'main_bot-a'
    const runId = 'r-bash-cred'
    toolApproval.rememberRunContext(sessionId, runId, {
      cwd: ws,
      approvals: 'auto',
      attended: true,
    })
    const d1 = await toolApproval.decideToolCall({
      sessionId,
      runId,
      toolName: 'bash',
      args: reqArgs,
    })
    check('4.3 attended credential bash call requires one-shot human approval',
      d1.allow === true && d1.source === 'user-allow' && promptCalls === 1, JSON.stringify(d1))
    const card = seen[0]
    check('4.4 card is one-shot with explicit credential reason',
      card?.allowSession === false && card?.allowPermanent === false &&
      card?.ruleId === 'bash-credentials' &&
      /vault credentials/i.test(String(card?.oneShotReason)), JSON.stringify(card))
    const cardJson = JSON.stringify(card ?? {})
    check('4.5 card shows ONLY label + $ENV_VAR and zero secret bytes',
      cardJson.includes('My API') && cardJson.includes('$MY_API_KEY') && !cardJson.includes(SECRET),
      cardJson)

    // permanent allowlist + approval memory must NOT bypass the card
    approvalMemory.rememberApproval(
      {
        toolName: 'bash',
        args: reqArgs,
        recoverability: 'recoverable',
        inWorkspace: true,
        sessionId,
        projectPath: ws,
      },
      'session',
    )
    const d2 = await toolApproval.decideToolCall({
      sessionId,
      runId,
      toolName: 'bash',
      args: reqArgs,
    })
    check('4.6 allowlist/memory do not bypass mandatory credential approval',
      d2.allow === true && d2.source === 'user-allow' && promptCalls === 2, JSON.stringify(d2))

    // unattended fails closed, no prompt
    approvalUi.__resetApprovalUiForTest()
    toolApproval.__resetApprovalState()
    approvalMemory.__resetApprovalMemoryForTest()
    let unattendedPrompts = 0
    approvalUi.setApprovalPromptHandlerForTest(() => {
      unattendedPrompts++
      return { approved: true, outcome: 'approved_once', requestId: 'x', choice: 'once' }
    })
    toolApproval.rememberRunContext('main_bot-a', 'r-bash-unattended', {
      cwd: ws,
      approvals: 'auto',
      attended: false,
    })
    const un = await toolApproval.decideToolCall({
      sessionId: 'main_bot-a',
      runId: 'r-bash-unattended',
      toolName: 'bash',
      args: reqArgs,
    })
    check('4.7 unattended credential bash call fails closed (no prompt)',
      un.allow === false && un.source === 'unattended' && unattendedPrompts === 0,
      JSON.stringify(un))

    approvalUi.__resetApprovalUiForTest()
    toolApproval.__resetApprovalState()
    approvalMemory.__resetApprovalMemoryForTest()
    approvalPolicy.setApprovalPolicyForTest({})
  }

  // ── 5. agentDiag recursive sensitive-key redaction ────────────────────────
  {
    appendDiag(root, {
      phase: 'diag.redaction.test',
      apiKey: 'TOPSECRET-APIKEY',
      password: 'TOPSECRET-PASSWORD',
      sealedSecret: 'TOPSECRET-SEALED',
      env: { MY_API_KEY: 'TOPSECRET-ENV' },
      secrets: ['TOPSECRET-ARRAY'],
      token: 'TOPSECRET-TOKEN',
      auth: 'TOPSECRET-AUTH',
      nested: { labeledSecret: 'ok', sealedSecret: 'TOPSECRET-NESTED', keep: 'visible' },
      providerAuthConfigured: true,
    })
    const lines = readFileSync(join(root, 'logs', 'agent-diag.jsonl'), 'utf8')
      .trim()
      .split('\n')
    const row = JSON.parse(lines[lines.length - 1])
    check('5.1 top-level sensitive keys redacted',
      row.apiKey === '<redacted>' && row.password === '<redacted>' &&
      row.sealedSecret === '<redacted>' && row.env === '<redacted>' &&
      row.secrets === '<redacted>' && row.token === '<redacted>' && row.auth === '<redacted>',
      JSON.stringify(row))
    check('5.2 nested sensitive keys recursively redacted',
      row.nested?.sealedSecret === '<redacted>' && row.nested?.keep === 'visible',
      JSON.stringify(row.nested))
    check('5.3 providerAuthConfigured boolean preserved', row.providerAuthConfigured === true)
    const line = lines[lines.length - 1]
    check('5.4 no secret values survived in diag line',
      !line.includes('TOPSECRET-'), line)
  }
} finally {
  approvalUi.__resetApprovalUiForTest()
  approvalPolicy.setApprovalPolicyForTest({})
  approvalMemory.__resetApprovalMemoryForTest()
  toolApproval.__resetApprovalState()
  setSecretBackendForTest(null)
  try {
    rmSync(root, { recursive: true, force: true })
    rmSync(ws, { recursive: true, force: true })
  } catch {
    /* disposable temp fixtures */
  }
}

console.log(`\nbashCredentialInjection.selfcheck: ${total - failed} passed, ${failed} failed (${total} total)`)
process.exit(failed === 0 ? 0 : 1)
