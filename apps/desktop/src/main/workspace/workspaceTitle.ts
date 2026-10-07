/**
 * workspace/workspaceTitle.ts — the in-document title of the workspace page.
 *
 * The dev server is the third-party slides CLI: it serves its own
 * `<title>open-slide</title>`, which we must not edit (node_modules is off
 * limits). The tab is a plain `WebContentsView` we own, so the host rewrites
 * `document.title` inside the page after every load / SPA route change.
 *
 * The project/deck name is not known from the title layer, so the stable
 * product name is used. Pure (no electron/fs): the injection script is a
 * proven, escapable string so a plain-node selfcheck can verify it.
 */
export const WORKSPACE_DOCUMENT_TITLE = '发条幻灯片'

/** JS evaluated inside the workspace page to pin the tab's document title. */
export function buildWorkspaceTitleScript(title: string = WORKSPACE_DOCUMENT_TITLE): string {
  return `document.title = ${JSON.stringify(title)};`
}
