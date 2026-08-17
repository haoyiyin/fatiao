import type { SlotCore } from '../vendor/index.ts'

/** v1: no always-on factory chrome. Plugin UI comes from enabled ui/client.js only. */
export const FACTORY_UI: { id: string; apply: (ctx: { slots: SlotCore }) => () => void }[] = []
