// The app's one Review store, on the shared WebSocket and the scm store's scopes.

import { wsStore } from '../../ws/index.js'
import { scm } from '../scm/index.js'
import { reviewApi } from './api.js'
import { createReviewStore, type ReviewSocket } from './store.js'

export const review = createReviewStore({
  api: reviewApi,
  ws: wsStore as unknown as ReviewSocket,
  watchScope: (scope) => scm.watch(scope)
})
