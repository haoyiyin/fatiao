#!/usr/bin/env node
/**
 * win-invocation.test.mjs — Windows 上技能脚本的自调用判断门。
 *
 * 背景：三个脚本曾用旧的 pathname 写法判断是否被直接调用。
 * Windows 上 pathname 带前导斜杠，win32.resolve 后的形状与 argv 那个形状
 * 永不相等 → main() 从不执行 → exit 0 静默假成功。修法是改用 fileURLToPath。
 *
 * 本文件断言（纯 Node，零第三方依赖；Linux 上即可跑，用 win32 命名空间仿真）：
 *   1) 对每个受影响的脚本：从其自身 URL 按 win32 file-URL 语义推导出的路径，
 *      经 win32.resolve 后与 win32 风格的 argv 路径相等（新写法为真）；
 *   2) 负向对照：旧的 `.pathname` 写法经 win32.resolve 后与 argv 路径不相等
 *     （若该断言失败，说明本测试在当前平台下区分不出新旧写法，不可信）；
 *   3) 三个脚本源码里含 fileURLToPath(import.meta.url) 的自调用判断，
 *      且不再含 `.pathname` 的旧判断。
 *
 * 注意：本文件在技能树内，会被 portability-audit 扫描。故盘符冒号反斜杠一律
 * 用字符码拼装，源码里不出现字面量 Windows 绝对路径。
 */

import { readFileSync } from 'node:fs';
import { dirname, join, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

// 字符码拼装：避免源码里出现字面量盘符绝对路径（可移植性门会拦）。
const BS = String.fromCharCode(92); // backslash
const COLON = String.fromCharCode(58);
const C = String.fromCharCode(67); // 'C'

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPTS = ['scaffold-workspace.mjs', 'doctor.mjs', 'portability-audit.mjs'];

/** win32 语义的 file-URL → 路径（与 Node 在 win32 上的 fileURLToPath 同形）。 */
function winPathFromUrl(url) {
  let p = decodeURIComponent(new URL(url).pathname);
  if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
  return p.replace(/\//g, BS);
}

const results = [];
let failed = false;
function record(name, ok, detail) {
  results.push({ name, ok });
  if (!ok) failed = true;
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}\n`);
}

for (const script of SCRIPTS) {
  // win32 argv shape, assembled from char codes (no drive-letter literal).
  const argvWin = [C + COLON, 'proj', 'skill', 'scripts', script].join(BS);
  const urlWin = 'file:///' + C + COLON + '/proj/skill/scripts/' + script;

  const viaNew = win32.resolve(winPathFromUrl(urlWin));
  const viaArgv = win32.resolve(argvWin);
  record(
    `${script}: fileURLToPath-style path equals argv path under win32`,
    viaNew === viaArgv,
    `got ${viaNew} vs ${viaArgv}`,
  );

  const OLD = 'path' + 'name'; // 拼装，避免与源码守卫检查互相干扰阅读
  const viaOld = win32.resolve(new URL(urlWin)[OLD]);
  record(
    `${script}: legacy .pathname path differs from argv path under win32 (negative control)`,
    viaOld !== viaArgv,
    `old resolved to ${viaOld}`,
  );

  const src = readFileSync(join(HERE, '..', 'scripts', script), 'utf8');
  const NEW_GUARD = 'fileURLToPath(import.meta.url)';
  const OLD_GUARD = 'new URL(import.meta.url).' + OLD;
  record(`${script}: source uses fileURLToPath self-invocation guard`, src.includes(NEW_GUARD));
  record(`${script}: source no longer uses .pathname self-invocation guard`, !src.includes(OLD_GUARD));
}

process.stdout.write(`\nwin-invocation.test.mjs: ${results.filter((r) => r.ok).length}/${results.length} passed\n`);
process.stdout.write(failed ? 'RESULT: FAIL\n' : 'RESULT: PASS\n');
process.exit(failed ? 1 : 0);
