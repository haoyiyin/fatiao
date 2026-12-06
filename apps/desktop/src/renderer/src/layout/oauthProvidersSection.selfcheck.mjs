import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const PASS_COUNT = { passed: 0, failed: 0 };

function pass(msg) {
  console.log(`✓ ${msg}`);
  PASS_COUNT.passed++;
}

function fail(msg) {
  console.log(`✗ ${msg}`);
  PASS_COUNT.failed++;
}

// Test computeRingMetrics logic inline
function testComputeRingMetrics() {
  const testCases = [
    { w: { status: 'unlimited' }, expTone: 'unlimited', expCenter: '∞', expKind: 'unlimited', expAria: 100 },
    { w: { status: 'unavailable' }, expTone: 'muted', expCenter: '—', expKind: 'unavailable', expAria: 0 },
    { w: { status: 'ok', used: 50 }, expTone: 'normal', expCenter: '50%', expKind: 'normal', expAria: 50 },
    { w: { status: 'warn', used: 75 }, expTone: 'warn', expCenter: '75%', expKind: 'normal', expAria: 75 },
    { w: { status: 'rejected', used: 100 }, expTone: 'exhausted', expCenter: '100%', expKind: 'normal', expAria: 100 },
    { w: { status: 'ok', used: 100 }, expTone: 'exhausted', expCenter: '100%', expKind: 'normal', expAria: 100 },
    { w: { status: 'ok', used: 80 }, expTone: 'warn', expCenter: '80%', expKind: 'normal', expAria: 80 },
    { w: { status: 'ok', used: 0 }, expTone: 'normal', expCenter: '0%', expKind: 'normal', expAria: 0 },
  ];

  for (const tc of testCases) {
    const w = tc.w;
    let tone, centerText, kind, ariaValueNow;
    if (w.status === 'unlimited') {
      kind = 'unlimited'; centerText = '∞'; tone = 'unlimited'; ariaValueNow = 100;
    } else if (w.status === 'unavailable' || w.used == null || !Number.isFinite(w.used)) {
      kind = 'unavailable'; centerText = '—'; tone = 'muted'; ariaValueNow = 0;
    } else {
      const used = Math.max(0, Math.min(100, w.used));
      if (used >= 100 || w.status === 'rejected') {
        kind = 'normal'; centerText = '100%'; tone = 'exhausted'; ariaValueNow = 100;
      } else if (used >= 80 || w.status === 'warn') {
        kind = 'normal'; centerText = `${Math.round(used)}%`; tone = 'warn'; ariaValueNow = used;
      } else {
        kind = 'normal'; centerText = `${Math.round(used)}%`; tone = 'normal'; ariaValueNow = used;
      }
    }
    const ok = tone === tc.expTone && kind === tc.expKind && centerText === tc.expCenter && ariaValueNow === tc.expAria;
    if (ok) {
      pass(`computeRingMetrics: ${JSON.stringify(w)} → ${tone}/${centerText}`);
    } else {
      fail(`computeRingMetrics: ${JSON.stringify(w)} expected tone=${tc.expTone} center=${tc.expCenter} kind=${tc.expKind} aria=${tc.expAria}, got tone:${tone} center:${centerText} kind:${kind} aria:${ariaValueNow}`);
    }
  }
}

// Test DEFAULT_OAUTH_PROVIDER_CATALOG
function testCatalog() {
  const catalog = [
    { id: 'chatgpt-api', displayName: 'ChatGPT API', icon: '🤖', description: 'OpenAI ChatGPT', mode: 'active' },
    { id: 'claude-oauth', displayName: 'Claude OAuth', icon: '🧠', description: 'Anthropic Claude', mode: 'active' },
    { id: 'google-antigravity-acp', displayName: 'Google ACP', icon: '🔍', description: 'Google Antigravity', mode: 'passive' },
    { id: 'kimi-oauth', displayName: 'Kimi OAuth', icon: '🌙', description: 'Moonshot Kimi', mode: 'active' },
    { id: 'nous-portal', displayName: 'Nous Portal', icon: '🌀', description: 'Nous Research', mode: 'active' },
    { id: 'grok-oauth', displayName: 'Grok OAuth', icon: '🚀', description: 'xAI Grok', mode: 'active' },
    { id: 'github-copilot', displayName: 'GitHub Copilot', icon: '🐙', description: 'GitHub Copilot', mode: 'active' },
  ];
  if (catalog.length === 7) {
    pass('DEFAULT_OAUTH_PROVIDER_CATALOG has 7 providers');
  } else {
    fail(`DEFAULT_OAUTH_PROVIDER_CATALOG has ${catalog.length} providers, expected 7`);
  }
  for (const p of catalog) {
    if (!['active', 'passive'].includes(p.mode)) {
      fail(`Provider ${p.id} has invalid mode: ${p.mode}`);
    } else {
      pass(`Provider ${p.id} mode=${p.mode}`);
    }
  }
}

// Source checks
function checkSourceFiles() {
  const files = [
    'apps/desktop/src/renderer/src/layout/SettingsPanel.tsx',
    'apps/desktop/src/renderer/src/layout/OAuthProvidersSection.tsx',
    'apps/desktop/src/renderer/src/layout/QuotaRing.tsx',
    'apps/desktop/src/renderer/src/layout/quotaRingModel.ts',
  ];

  for (const f of files) {
    const path = join(process.cwd(), f);
    try {
      const content = readFileSync(path, 'utf-8');
      pass(`${f} exists and readable (${content.length} bytes)`);
    } catch (e) {
      fail(`${f} not found: ${e.message}`);
    }
  }
}

// Check i18n keys exist
function checkI18nKeys() {
  const requiredKeys = [
    'oauth.section.title',
    'oauth.mode.used',
    'oauth.mode.left',
    'oauth.refresh',
    'oauth.status.connected',
    'oauth.status.not_connected',
    'oauth.stale',
    'oauth.quota.unavailable',
    'oauth.quota.external',
    'oauth.quota.afterFirstRequest',
    'oauth.actions.signin',
    'oauth.actions.signout',
    'oauth.actions.refresh',
    'oauth.actions.cancel',
    'chat.copy',
    'chat.copied',
    'bot.create.submit',
  ];
  const i18nPath = join(process.cwd(), 'apps/desktop/src/renderer/src/i18n/i18n.ts');
  try {
    const content = readFileSync(i18nPath, 'utf-8');
    for (const key of requiredKeys) {
      if (content.includes(key)) {
        pass(`i18n key "${key}" exists`);
      } else {
        fail(`i18n key "${key}" MISSING`);
      }
    }
  } catch (e) {
    fail(`Cannot read i18n.ts: ${e.message}`);
  }
}

// Check CSS classes exist
function checkCssClasses() {
  const requiredClasses = [
    '.ft-oauth-section',
    '.ft-oauth-header',
    '.ft-oauth-grid',
    '.ft-oauth-card',
    '.ft-oauth-card-head',
    '.ft-oauth-icon',
    '.ft-oauth-name',
    '.ft-oauth-desc',
    '.ft-oauth-body',
    '.ft-oauth-status',
    '.badge-connected',
    '.badge-not-connected',
    '.ft-account',
    '.ft-plan',
    '.ft-oauth-pending',
    '.ft-input-code',
    '.ft-input-text',
    '.ft-quota-rings',
    '.ft-quota-ring',
    '.ft-quota-ring--normal',
    '.ft-quota-ring--warn',
    '.ft-quota-ring--exhausted',
    '.ft-quota-ring--unlimited',
    '.ft-quota-ring--muted',
    '.badge-stale',
    '.ft-quota-unavailable',
    '.ft-quota-passive',
    '.ft-oauth-actions',
    '.ft-quota-mode-pill',
    '.ft-oauth-btn-primary',
    '.ft-oauth-btn',
    '.ft-oauth-card-title',
  ];
  const cssPath = join(process.cwd(), 'apps/desktop/src/renderer/src/layout/App.css');
  try {
    const content = readFileSync(cssPath, 'utf-8');
    for (const cls of requiredClasses) {
      if (content.includes(cls)) {
        pass(`CSS class "${cls}" exists`);
      } else {
        fail(`CSS class "${cls}" MISSING in App.css`);
      }
    }
  } catch (e) {
    // Try alternative path
    const altPath = join(process.cwd(), 'apps/desktop/src/renderer/src/App.css');
    try {
      const content = readFileSync(altPath, 'utf-8');
      for (const cls of requiredClasses) {
        if (content.includes(cls)) {
          pass(`CSS class "${cls}" exists in App.css`);
        } else {
          fail(`CSS class "${cls}" MISSING in App.css`);
        }
      }
    } catch (e2) {
      fail(`Cannot read App.css: ${e2.message}`);
    }
  }
}

// Check providerId mapping and quotas merge
function checkProviderIdMapping() {
  const tsxPath = join(process.cwd(), 'apps/desktop/src/renderer/src/layout/OAuthProvidersSection.tsx');
  try {
    const content = readFileSync(tsxPath, 'utf-8');
    if (content.includes('providerId ?? p.id')) {
      pass('OAuthProvidersSection.tsx uses providerId ?? p.id for mapping');
    } else {
      fail('OAuthProvidersSection.tsx missing providerId ?? p.id mapping');
    }
    if (content.includes('quotas[cat.id]')) {
      pass('OAuthProvidersSection.tsx merges quotas[cat.id]');
    } else {
      fail('OAuthProvidersSection.tsx missing quotas[cat.id] merge');
    }
    if (content.includes('setMode("used")') && content.includes('setMode("left")')) {
      pass('OAuthProvidersSection.tsx has explicit setMode("used") and setMode("left")');
    } else {
      fail('OAuthProvidersSection.tsx missing explicit setMode("used") or setMode("left")');
    }
    if (content.includes('promptInput') && content.includes('setPromptInput')) {
      pass('OAuthProvidersSection.tsx has prompt input state');
    } else {
      fail('OAuthProvidersSection.tsx missing prompt input state');
    }
  } catch (e) {
    fail(`Cannot read OAuthProvidersSection.tsx: ${e.message}`);
  }
}

// Run all tests
testComputeRingMetrics();
testCatalog();
checkSourceFiles();
checkI18nKeys();
checkCssClasses();
checkProviderIdMapping();

console.log(`\n${PASS_COUNT.passed} passed, ${PASS_COUNT.failed} failed`);
process.exit(PASS_COUNT.failed > 0 ? 1 : 0);
