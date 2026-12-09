import { createChannelHttp } from '../shared/http.js'

export const { setTransportForTest, postJson, getJson, postBytes, getBytes, putBytes } = createChannelHttp()
