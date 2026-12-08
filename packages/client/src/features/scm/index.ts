// The app's one `scm` store, on the shared WebSocket.

import { wsStore } from '../../ws/index.js'
import { createScmApi } from './api.js'
import { createScmStore, type ScmSocket, type ScmStore } from './store.js'

export const scm: ScmStore = createScmStore({ api: createScmApi(), ws: wsStore as unknown as ScmSocket })

export type { ScmResource, ScmStore, ScmError } from './store.js'
export type * from './types.js'
