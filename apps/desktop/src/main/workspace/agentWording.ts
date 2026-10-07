/**
 * workspace/agentWording.ts — rename the third-party "agent" role to the app
 * brand inside ONE piece of editor chrome: the inspector **Source** section
 * status chip (`inspector.agentWatching` / `inspector.agentNotWatching`) and its
 * hover tooltip. The user asked for this on a real machine (macOS): the chip
 * reads `Agent 正在关注` / “Agent is watching”, and its tooltip says the selection
 * is “synced to your agent”. The slides editor is the app's own editor; the
 * `agent` role name must not surface.
 *
 * WHY A DEDICATED MODULE (not a `locale.ts` list): this is a *text rewrite*, not
 * a hide. `locale.ts` hides the top-toolbar `Agent connected` badge outright; the
 * inspector chip stays visible and must keep working. Text rewriting needs a
 * mapping table + a strict element-identity gate, both of which a plain-node
 * selfcheck can verify verbatim — same discipline as `workspaceTitle.ts` /
 * `onboardingUpgrade.ts`.
 *
 * SCOPE — deliberately narrow (the "don't over-replace" rule):
 *   - ONLY the inspector watching/not-watching chip + its tooltip. Exact text
 *     match against the pinned @open-slide/core@2.0.1 locale pack (all four
 *     editor locales), never a substring/global replace.
 *   - the chip is identified by STRUCTURE (a `button[type="button"]` carrying an
 *     `aria-hidden` status dot) AND by exact text; the tooltip by the pinned
 *     Radix slot (`[data-slot="tooltip-content"]`) AND by exact text;
 *   - content is excluded at every level (`pre`/`code` snippets, the slide canvas,
 *     `[contenteditable]`), so `pi-coding-agent`, `AGENTS.md`, a slide that
 *     literally shows this text, or any user content is NEVER touched.
 *
 * The app only ever seeds `zh-CN` or `en` into the editor (`workspaceLocaleFor`
 * folds every `zh*` tag to `zh-CN`) — `zh-TW` / `ja` never occur in practice, but
 * the table still covers them, verbatim from the editor pack, so the rewrite can
 * never depend on which locale the editor was left in.
 *
 * Value provenance (pinned): @open-slide/core@2.0.1 `src/locale/{en,ja,zh-cn,zh-tw}.ts`
 * under `inspector.agentWatching{,Tooltip}` / `inspector.agentNotWatching{,Tooltip}`.
 * Re-read those four files when bumping the editor; a missing entry here is a
 * silent no-op (the chip leaks the role name), never a crash.
 */

export type AgentWordingLocale = 'en' | 'zh-CN' | 'zh-TW' | 'ja'

export interface AgentWordingPair {
  /** Exact source string the editor renders. */
  old: string
  /** Branded replacement. */
  next: string
}

/**
 * The mapping table. Keys are unique across the four editor locales, so one flat
 * list is enough (the rewrite is text-driven, not locale-driven). Brand per
 * locale: en → `Fatiao`, zh (both forms) → `发条` (per product wording spec),
 * ja → `Fatiao` (Latin; the app never seeds ja, and inventing a kana form would
 * be worse).
 *
 * NOTE: `Agent connected` / `Agent disconnected` (top toolbar) are NOT here —
 * `locale.ts` hides that badge. This module only renames the visible chip.
 */
export const AGENT_WORDING_TABLE: readonly AgentWordingPair[] = [
  // en
  { old: 'Agent is watching', next: 'Fatiao is watching' },
  {
    old: 'The selected element is synced to your agent in real time.',
    next: 'The selected element is synced to Fatiao in real time.',
  },
  { old: 'Agent not watching', next: 'Fatiao not watching' },
  {
    old: 'Lost connection to the dev server, so your agent can no longer see the selected element. Restart the dev server to restore the connection.',
    next: 'Lost connection to the dev server, so Fatiao can no longer see the selected element. Restart the dev server to restore the connection.',
  },
  // zh-CN
  { old: 'Agent 正在关注', next: '发条正在关注' },
  { old: '选取的元素会即时同步给 agent。', next: '选取的元素会即时同步给发条。' },
  { old: 'Agent 没在关注', next: '发条没在关注' },
  {
    old: '已和 dev server 断开连接，agent 看不到你选的元素了。请重新启动 dev server 来恢复连接。',
    next: '已和 dev server 断开连接，发条看不到你选的元素了。请重新启动 dev server 来恢复连接。',
  },
  // zh-TW
  { old: 'Agent 正在關注', next: '发条正在關注' },
  { old: '選取的元素會即時同步給 agent。', next: '選取的元素會即時同步給发条。' },
  { old: 'Agent 沒在關注', next: '发条沒在關注' },
  {
    old: '已和 dev server 斷線，agent 看不到你選的元素了。請重新啟動 dev server 來恢復連線。',
    next: '已和 dev server 斷線，发条看不到你選的元素了。請重新啟動 dev server 來恢復連線。',
  },
  // ja
  { old: 'エージェント監視中', next: 'Fatiao 監視中' },
  {
    old: '選択中の要素はエージェントにリアルタイムで同期されています。',
    next: '選択中の要素は Fatiao にリアルタイムで同期されています。',
  },
  { old: 'エージェント未接続', next: 'Fatiao 未接続' },
  {
    old: 'dev server との接続が切れたため、選択中の要素がエージェントに見えなくなっています。dev server を再起動して接続を復旧してください。',
    next: 'dev server との接続が切れたため、選択中の要素が Fatiao に見えなくなっています。dev server を再起動して接続を復旧してください。',
  },
  // inspector.commentPlaceholder (textarea; 2.0.1 locale pack, all 4)
  { old: 'Describe a change for the agent…', next: 'Describe a change for Fatiao…' },
  { old: '描述你希望代理执行的更改…', next: '描述你希望发条执行的更改…' },
  { old: '描述你希望代理進行的修改…', next: '描述你希望发条進行的修改…' },
  { old: 'エージェントに依頼する変更を記述…', next: 'Fatiao に依頼する変更を記述…' },
]

/** The chip is a real `<button type="button">` (pinned editor markup). */
export const AGENT_BADGE_BUTTON_SELECTOR = 'button[type="button"]'

/**
 * `HINT_WORDING_TABLE` — the second family: empty-state / comment hints that tell
 * the user to run a SLASH COMMAND "in your agent". The user asked for these on a
 * real machine: element comments show 「在你的代理中运行 `/apply-comments` 以应用这些更改。」
 * and the user wants plain language instead —
 * 「在当前会话中发送“应用这些评论”让这些更改生效。」 — because Fatiao is a chat app,
 * there is no such command, and the phrase is what they actually type.
 *
 * RENDER SHAPE (pinned @open-slide/core@2.0.1): `<prefix><code>/{cmd}</code><suffix>`
 * inside one small container. So a row is a (prefix, suffix) PAIR — the command
 * token in the middle is matched loosely (a short `<code>`/`<kbd>` child) so a
 * vendored rename of the command cannot silently break the rewrite.
 *
 * Values verbatim from the pinned pack: `commentsApplyHintPrefix/Suffix` and
 * `createSlideHintPrefix/Suffix` in `src/locale/{en,ja,zh-cn,zh-tw}.ts`. Note the
 * zh-CN/zh-TW empty-state hint hardcodes the role name (`在 agent 中执行 …`) — the
 * same misfit, so it is handled here too.
 */
export interface HintWordingPair {
  /** Text rendered before the command chip (exact). */
  prefix: string
  /** Text rendered after the command chip (exact). */
  suffix: string
  /** Natural-language replacement for the WHOLE line (command chip included). */
  next: string
}

/** Longest middle token we accept between prefix and suffix (a slash command). */
export const HINT_MIDDLE_MAX_CHARS = 40

export const HINT_WORDING_TABLE: readonly HintWordingPair[] = [
  // commentsApplyHint
  {
    prefix: 'Run ',
    suffix: ' in your agent to apply these.',
    next: 'Send “应用这些评论” in the current session to apply these changes.',
  },
  {
    prefix: '在你的代理中运行 ',
    suffix: ' 以应用这些更改。',
    next: '在当前会话中发送“应用这些评论”让这些更改生效。',
  },
  {
    prefix: '在你的代理中執行 ',
    suffix: ' 以套用這些變更。',
    next: '在当前会话中发送“应用这些评论”让这些更改生效。',
  },
  {
    prefix: 'エージェントで ',
    suffix: ' を実行して適用してください。',
    next: 'Send “应用这些评论” in the current session to apply these changes.',
  },
  // createSlideHint (same family: names the role AND a slash command)
  {
    prefix: 'Run ',
    suffix: ' in your agent to scaffold one.',
    next: 'Send “新建幻灯片” in the current session to create one.',
  },
  {
    prefix: '在 agent 中执行 ',
    suffix: ' 开始创建。',
    next: '在当前会话中发送“新建幻灯片”开始创建。',
  },
  {
    prefix: '在 agent 中執行 ',
    suffix: ' 開始建立。',
    next: '在当前会话中发送“新建幻灯片”開始建立。',
  },
  {
    prefix: 'エージェントで ',
    suffix: ' を実行してスライドを作成しましょう。',
    next: 'Send “新建幻灯片” in the current session to create one.',
  },
  // themes.noThemesHint (slash-command empty state; en has no "agent" word)
  {
    prefix: 'Run ',
    suffix: ' to author one — a markdown file under themes/ plus a sibling demo slide.',
    next: 'Ask Fatiao in the current session to create a theme.',
  },
  {
    prefix: '运行 ',
    suffix: ' 来创建一个 — 一个位于 themes/ 的 markdown 文件，加上同名的 demo slide。',
    next: '在当前会话里说“新建主题”来创建一个。',
  },
  {
    prefix: '執行 ',
    suffix: ' 來建立一個 — 一個位於 themes/ 的 markdown 檔案，加上同名的 demo slide。',
    next: '在当前会话里说“新建主题”来创建一个。',
  },
  {
    // ja prefix is empty in @open-slide/core 2.0.1; the command chip is the whole lead.
    prefix: '',
    suffix: ' を実行して作成 — themes/ に markdown ファイルと同名の demo スライドを置きます。',
    next: 'Ask Fatiao in the current session to create a theme.',
  },
  // themes.noDemoHint
  {
    prefix: 'Re-run ',
    suffix: ' for this theme to generate a preview slide.',
    next: 'Ask Fatiao in the current session to generate a preview slide for this theme.',
  },
  {
    prefix: '对此主题重新运行 ',
    suffix: ' 即可生成预览用的 slide。',
    next: '在当前会话里说“生成预览”来给这个主题做一张预览幻灯片。',
  },
  {
    prefix: '對此主題重新執行 ',
    suffix: ' 即可產生預覽用的 slide。',
    next: '在当前会话里说“生成预览”来给这个主题做一张预览幻灯片。',
  },
  {
    prefix: 'このテーマで ',
    suffix: ' を再実行するとプレビュー用スライドが生成されます。',
    next: 'Ask Fatiao in the current session to generate a preview slide for this theme.',
  },
]

/** Hint containers are plain blocks; the command chip inside is `code`/`kbd`. */
export const HINT_COMMAND_CHILD_SELECTOR = 'code,kbd'
export const HINT_CONTAINER_SELECTOR = 'p,div,span,li,section,footer,aside,header,h1,h2,h3,h4'
/** Interactive chrome is never a hint container (buttons/links/inputs stay intact). */
export const HINT_INTERACTIVE_CHILD_SELECTOR = 'button,a,input,textarea,select,[role="button"]'

/** The tooltip lives in the pinned Radix tooltip slot (a body portal). */
export const AGENT_TOOLTIP_SELECTOR = '[data-slot="tooltip-content"]'

/**
 * Content that is never chrome, at every nesting level. Same families `locale.ts`
 * excludes for the brand rewrite (canvas / slide-loc / os-page / os-stage / code
 * samples / iframes) plus `[contenteditable]` (the inline text editor).
 */
export const AGENT_WORDING_CONTENT_EXCLUDE_SELECTOR =
  '[data-osd-canvas],[data-slide-loc],.os-page,.os-stage,pre,code,iframe,[contenteditable=""],[contenteditable="true"]'

/** Collapse whitespace + trim, so a newline-wrapped render still matches. */
export function normalizeAgentWordingText(raw: unknown): string {
  return String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Pure lookup: the branded replacement for an EXACT editor string, else `null`.
 * `null` is the contract that protects everything else — a code snippet, a slide
 * body, `pi-coding-agent`, `AGENTS.md` all fall through unchanged.
 */
export function agentWordingReplacementFor(raw: unknown): string | null {
  const key = normalizeAgentWordingText(raw)
  if (!key) return null
  for (const pair of AGENT_WORDING_TABLE) {
    if (normalizeAgentWordingText(pair.old) === key) return pair.next
  }
  return hintWordingReplacementFor(key)
}

/**
 * Pure lookup for the hint family: a WHOLE rendered line (prefix + `/cmd` +
 * suffix) → the natural-language replacement. `null` for everything else, so a
 * doc paragraph that merely quotes `/apply-comments` is never touched.
 */
export function hintWordingReplacementFor(raw: unknown): string | null {
  const key = normalizeAgentWordingText(raw)
  if (!key) return null
  for (const row of HINT_WORDING_TABLE) {
    const prefix = normalizeAgentWordingText(row.prefix)
    const suffix = normalizeAgentWordingText(row.suffix)
    if (!key.startsWith(prefix) || !key.endsWith(suffix)) continue
    const middle = key.slice(prefix.length, key.length - suffix.length).trim()
    if (!middle || middle.length > HINT_MIDDLE_MAX_CHARS) continue
    return row.next
  }
  return null
}

/**
 * The page-side rewriter, emitted as JS source so the injected script and its
 * selfcheck share ONE definition. See the file header for the scope rules. The
 * text node is updated IN PLACE (the status dot `<span>` and the tooltip element
 * are preserved), so a second run finds no match and is a no-op — idempotent by
 * construction.
 */
export function buildAgentWordingRewriterSource(): string {
  return `function rewriteFatiaoAgentWording(root, table, hints){
  if (!root || !root.querySelectorAll) return 0;
  var CONTENT = ${JSON.stringify(AGENT_WORDING_CONTENT_EXCLUDE_SELECTOR)};
  var BUTTON = ${JSON.stringify(AGENT_BADGE_BUTTON_SELECTOR)};
  var TOOLTIP = ${JSON.stringify(AGENT_TOOLTIP_SELECTOR)};
  var HINT_CONT = ${JSON.stringify(HINT_CONTAINER_SELECTOR)};
  var HINT_CMD = ${JSON.stringify(HINT_COMMAND_CHILD_SELECTOR)};
  var HINT_INT = ${JSON.stringify(HINT_INTERACTIVE_CHILD_SELECTOR)};
  var MID_MAX = ${JSON.stringify(HINT_MIDDLE_MAX_CHARS)};
  hints = hints || [];
  table = table || [];
  var norm = function (raw) {
    return String(raw == null ? '' : raw).replace(/\\s+/g, ' ').trim();
  };
  var find = function (raw) {
    var key = norm(raw);
    if (!key) return null;
    for (var i = 0; i < table.length; i++) {
      if (norm(table[i].old) === key) return table[i];
    }
    return null;
  };
  var hasStatusDot = function (btn) {
    var kids = btn.children;
    if (!kids) return false;
    for (var i = 0; i < kids.length; i++) {
      var k = kids[i];
      if (k.getAttribute && k.getAttribute('aria-hidden') !== null) return true;
    }
    return false;
  };
  var setMatchingText = function (el, key, next) {
    var changed = false;
    var visit = function (node) {
      if (changed || !node || !node.childNodes) return;
      var kids = node.childNodes;
      for (var i = 0; i < kids.length; i++) {
        var c = kids[i];
        if (c.nodeType === 3) {
          if (norm(c.nodeValue) === key) { c.nodeValue = next; changed = true; return; }
        } else if (c.nodeType === 1) {
          visit(c);
          if (changed) return;
        }
      }
    };
    visit(el);
    return changed;
  };
  var n = 0;
  var buttons = root.querySelectorAll(BUTTON);
  for (var b = 0; b < buttons.length; b++) {
    var btn = buttons[b];
    if (!btn || !btn.getAttribute) continue;
    if (btn.closest && btn.closest(CONTENT)) continue;
    if (!hasStatusDot(btn)) continue;
    var label = find(btn.textContent);
    if (!label) continue;
    if (setMatchingText(btn, norm(label.old), label.next)) n++;
  }
  var tips = root.querySelectorAll(TOOLTIP);
  for (var p = 0; p < tips.length; p++) {
    var tip = tips[p];
    if (!tip) continue;
    if (tip.closest && tip.closest(CONTENT)) continue;
    var note = find(tip.textContent);
    if (!note) continue;
    if (setMatchingText(tip, norm(note.old), note.next)) n++;
  }
  // Third pass: the hint family (empty-state / comments) — replace the WHOLE
  // line, so the slash-command chip disappears with it.
  if (hints.length) {
    var alreadyDone = function (el) {
      var up = el;
      while (up) {
        if (up.__fatiaoHintDone) return true;
        up = up.parentNode;
      }
      return false;
    };
    var nodes = root.querySelectorAll(HINT_CONT);
    for (var q = 0; q < nodes.length; q++) {
      var el2 = nodes[q];
      if (!el2 || !el2.querySelectorAll) continue;
      if (el2.closest && el2.closest(CONTENT)) continue;
      // querySelectorAll (not querySelector): works in the real DOM and in the
      // fixture DOM the selfcheck runs against.
      if (!el2.querySelectorAll(HINT_CMD).length) continue;
      if (el2.querySelectorAll(HINT_INT).length) continue;
      if (alreadyDone(el2)) continue;
      var line = norm(el2.textContent);
      if (!line) continue;
      var row = null;
      for (var h = 0; h < hints.length; h++) {
        var pre = norm(hints[h].prefix);
        var suf = norm(hints[h].suffix);
        if (line.slice(0, pre.length) !== pre) continue;
        if (line.slice(line.length - suf.length) !== suf) continue;
        var mid = line.slice(pre.length, line.length - suf.length).trim();
        if (!mid || mid.length > MID_MAX) continue;
        row = hints[h];
        break;
      }
      if (!row) continue;
      el2.textContent = row.next;
      el2.__fatiaoHintDone = true;
      n++;
    }
  }
  // Fourth pass: comment textarea placeholder (not a chip, not a hint line).
  var fields = root.querySelectorAll('textarea,input');
  for (var f = 0; f < fields.length; f++) {
    var field = fields[f];
    if (!field || !field.getAttribute) continue;
    if (field.closest && field.closest(CONTENT)) continue;
    var ph = field.getAttribute('placeholder');
    var pair = find(ph);
    if (!pair) continue;
    field.setAttribute('placeholder', pair.next);
    n++;
  }
  return n;
}`
}
