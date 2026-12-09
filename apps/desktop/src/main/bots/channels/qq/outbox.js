import { createChannelOutbox } from '../shared/outbox.js'

export const { readOutbox, writeOutbox, enqueueOutbox, OUTBOX_LIMITS } = createChannelOutbox('qq', (e) => Boolean(e.peer))
