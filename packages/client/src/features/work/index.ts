// The app's one Work store, on the shared WebSocket and the scm store's scopes.

import { wsStore } from '../../ws/index.js'
import { scm } from '../scm/index.js'
import { workApi } from './api.js'
import { createWorkStore, type WorkSocket } from './store.js'

export const work = createWorkStore({
  api: workApi,
  ws: wsStore as unknown as WorkSocket,
  watchScope: (scope) => scm.watch(scope)
})
