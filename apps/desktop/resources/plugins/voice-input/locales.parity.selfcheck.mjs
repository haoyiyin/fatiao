import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const dir = dirname(fileURLToPath(import.meta.url));
const locales = JSON.parse(readFileSync(join(dir, 'locales.json'), 'utf8'));
const SHIPPED = ['zh', 'en', 'ja', 'ko', 'ru', 'vi', 'ar', 'es', 'zh-hant'];
const OTHER = ['ja', 'ko', 'ru', 'vi', 'ar', 'es', 'zh-hant'];
const check = (name, fn) => {
  try {
    fn();
    console.log(`PASS ${name}`);
  } catch (error) {
    console.error(`FAIL ${name}: ${error.message}`);
    process.exitCode = 1;
  }
};

check('voice-input locales.json locale set', () => assert.deepEqual(Object.keys(locales).sort(), [...SHIPPED].sort()));
check('voice-input non-zh/en key set matches en', () => {
  const expected = Object.keys(locales.en).sort();
  for (const locale of OTHER) assert.deepEqual(Object.keys(locales[locale]).sort(), expected, locale);
});
check('voice-input ja idle is Japanese', () => assert.equal(locales.ja['button.tooltip.idle'], '音声入力'));
check('voice-input ar idle is Arabic', () => assert.equal(locales.ar['button.tooltip.idle'], 'إدخال صوتي'));
check('voice-input leftover English chrome is gone', () => {
  for (const locale of OTHER) {
    for (const key of ['button.tooltip.idle', 'button.tooltip.hotkey']) {
      assert.notEqual(locales[locale][key], locales.en[key], `${locale}.${key}`);
    }
  }
});
check('voice-input zh idle preserved', () => assert.equal(locales.zh['button.tooltip.idle'], '语音输入'));
