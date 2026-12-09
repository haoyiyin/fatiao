import { createChannelOutbox } from '../shared/outbox.js'

export const { readOutbox, writeOutbox, enqueueOutbox, OUTBOX_LIMITS } = createChannelOutbox('wechat', (e) => Boolean(e.peer && e.botId))
