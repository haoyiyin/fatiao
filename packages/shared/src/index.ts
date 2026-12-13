export { RUNTIME_DIRS, VARIABLE_INI, DEFAULT_DATA_ROOT_SEGMENT } from './paths'
export { FatiaoErrorCode, FatiaoErrorMessageZh, fatiaoCodedError, fatiaoCodeOf } from './errors'
export type { FatiaoErrorCode as FatiaoErrorCodeType } from './errors'
export { computeSessionPrune } from './sessionPrune'
export type { SessionPruneResult } from './sessionPrune'
export { PermissionConfigSchema, DEFAULT_PERMISSION } from './permissionSchemas'
export type { PermissionConfig } from './permissionSchemas'
export { projectSessionView, isSilentReplyText, isTolerantSilentReplyText, heldReplyIsSilent, SILENT_REPLY_MARKER } from './sessionProjection'
export type { ProjectionMessage, ProjectionAttachment, ProjectionRole, UiEvent, UiEventKind, ProjectInput, ProjectResult, ProjectDiagnostics } from './sessionProjection'
export {
  normalizeMessageAnnotation,
  sanitizeAnnotationList,
  mergeMessageAnnotation,
  flattenAnnotationItems,
  pickAnnotationTarget,
  ANNOTATION_MAX_ITEMS,
  ANNOTATION_MAX_PER_MESSAGE,
  ANNOTATION_MAX_LABEL,
  ANNOTATION_MAX_PREFIX,
  ANNOTATION_MAX_ID,
  ANNOTATION_MAX_DATA_CHARS,
  ANNOTATION_MAX_DISPLAY_ITEMS,
} from './messageAnnotations'
export type {
  MessageAnnotation,
  MessageAnnotationItem,
  FlatAnnotationItem,
  AnnotationTargetMessage,
} from './messageAnnotations'
export {
  TAPBACK_EMOJIS,
  REACTION_MAX_EMOJI_LEN,
  REACTION_PREVIEW_MAX_CHARS,
  normalizeReactionEmoji,
  normalizeMessageReactions,
  applyReactionChange,
  mergeReactionPatch,
  buildReactionUiPatch,
  pickReactionTarget,
  formatUserReactionPrompt,
} from './messageReactions'
export type {
  ReactionActor,
  MessageReaction,
  MessageReactions,
  MessageReactionsPatch,
  ReactionTargetMessage,
} from './messageReactions'
export type { CellValue, SheetCell, SheetMerge, SheetTab, SheetModel, DocRun, DocBlock, DocTableCell, DocModel, DeckRun, DeckPara, DeckBlockKind, DeckTable, DeckBlock, DeckFill, DeckLine, DeckSlide, DeckModel } from './office/model'
export type { SheetFont, SheetFill, SheetBorderSide, SheetBorder, SheetAlignment, SheetXf, SheetCellStyle, SheetStyles } from './office/model'
export { CURRENT_PIPELINE_VERSION, normalizeDeck, deckBlockLines, pickFg } from './office/model'
export { renderDoc, renderDocBlock, CJK_FALLBACK } from './office/renderDoc'
export { formatCellForDisplay } from './office/displayFormat'
export { renderDeck, renderSlide, renderPara, renderRun, renderBlockInner, buildSlideHtml, clampPct, esc, normHex } from './office/renderDeck'
export type { RenderOpts } from './office/renderDeck'
export {
  FONT_FALLBACK,
  CJK_UI_FAMILIES,
  EMOJI_UI_FAMILIES,
  UI_CJK_STACK,
  DECK_SLIDE_STACK,
  WIN_LATIN_PREF,
  WIN_EA_SAFE,
  CJK_STACK_HINTS,
  isCjkStackFamily,
  categoryOf,
  resolveFamily,
  composeStack,
  fontStackOf,
  inventoryFromNames,
  missingFonts,
} from './office/fontFallback'
export type { FontCategory, FontEntry, FontAvailable, Availability, FontInventory } from './office/fontFallback'
