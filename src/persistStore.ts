/* eslint-disable @typescript-eslint/no-explicit-any */
import type {
  Persistor,
  PersistorOptions,
  PersistorState,
  PersistorWriteError,
} from './types.js'

import { AnyAction, createStore, Store } from 'redux'
import { FLUSH, PAUSE, PERSIST, PURGE, REGISTER, REHYDRATE } from './constants.js'
import { attachHandle } from './persistorHandle.js'
import isQuotaExceededError from './isQuotaExceededError.js'
import type { PersistorHandle } from './persistorHandle.js'

type BoostrappedCb = () => any;

const initialState: PersistorState = {
  registry: [],
  bootstrapped: false,
  writeErrors: {},
}

// internal: records a failed write for a key, or clears it (err: null)
const WRITE_RESULT = 'persist/WRITE_RESULT'

const persistorReducer = (state = initialState, action: AnyAction) => {
  const firstIndex = state.registry.indexOf(action.key)
  const registry = [...state.registry]
  switch (action.type) {
    case REGISTER:
      return { ...state, registry: [...state.registry, action.key] }
    case REHYDRATE:
      // a key can rehydrate again after a timeout; it's no longer registered then
      if (firstIndex !== -1) registry.splice(firstIndex, 1)
      return { ...state, registry, bootstrapped: registry.length === 0 }
    case WRITE_RESULT: {
      const writeErrors = { ...state.writeErrors }
      if (action.err) writeErrors[action.key] = action.err
      else delete writeErrors[action.key]
      return { ...state, writeErrors }
    }
    default:
      return state
  }
}

// Error instances aren't serializable, so REHYDRATE carries a plain copy
const serializeError = (err: any) =>
  err instanceof Error ? { name: err.name, message: err.message } : err

const toWriteError = (err: any): PersistorWriteError => ({
  name: (err && typeof err.name === 'string' && err.name) || 'Error',
  message: String(err && err.message !== undefined ? err.message : err),
  quotaExceeded: isQuotaExceededError(err),
})

interface OptionToTestObject {
  [key: string]: any;
}

export default function persistStore(
  store: Store,
  options?: PersistorOptions | null,
  cb?: BoostrappedCb
): Persistor {
  // help catch incorrect usage of passing PersistConfig in as PersistorOptions
  if (process.env.NODE_ENV !== 'production') {
    const optionsToTest: OptionToTestObject = options || {}
    const bannedKeys = [
      'allowlist',
      'denylist',
      'blacklist',
      'whitelist',
      'transforms',
      'storage',
      'keyPrefix',
      'migrate',
    ]
    bannedKeys.forEach(k => {
      if (optionsToTest[k])
        console.error(
          `redux-persist: invalid option passed to persistStore: "${k}". You may be incorrectly passing persistConfig into persistStore, whereas it should be passed into persistReducer.`
        )
    })
  }
  let boostrappedCb = cb || false

  const _pStore = createStore(
    persistorReducer,
    initialState,
    options && options.enhancer ? options.enhancer : undefined
  )
  const register = (key: string) => {
    _pStore.dispatch({
      type: REGISTER,
      key,
    })
  }

  const rehydrate = (key: string, payload: Record<string, unknown>, err: any) => {
    const rehydrateAction = {
      type: REHYDRATE,
      payload,
      err: serializeError(err),
      key,
    }
    // dispatch to `store` to rehydrate and `persistor` to track result; track
    // it even if a reducer throws, so the app still bootstraps (#719)
    try {
      store.dispatch(rehydrateAction)
    } finally {
      _pStore.dispatch(rehydrateAction)
      if (typeof boostrappedCb === "function" && persistor.getState().bootstrapped) {
        boostrappedCb()
        boostrappedCb = false
      }
    }
  }

  // Only a change is dispatched, so subscribers aren't called on every write.
  // A write can finish inside a reducer (FLUSH), where subscribers couldn't
  // read the store, so the result is recorded after that dispatch returns.
  const writeResult = (key: string, err: any) => {
    const writeError = err ? toWriteError(err) : null
    Promise.resolve().then(() => {
      const current = _pStore.getState().writeErrors[key]
      if (!writeError ? !current : current && current.name === writeError.name && current.message === writeError.message)
        return
      _pStore.dispatch({ type: WRITE_RESULT, key, err: writeError })
    })
  }

  // Once the dispatch returns, the handle is marked: persistReducer treats a
  // later sighting as a devtools replay (#1387)
  const dispatchWithHandle = (action: { type: string }, handle: PersistorHandle) => {
    try {
      store.dispatch(attachHandle(action, handle))
    } finally {
      handle.dispatched = true
    }
  }

  const persistor: Persistor = {
    ..._pStore,
    purge: () => {
      const results: Array<any> = []
      dispatchWithHandle({ type: PURGE }, { result: purgeResult => results.push(purgeResult) })
      return Promise.all(results)
    },
    flush: () => {
      const results: Array<any> = []
      dispatchWithHandle({ type: FLUSH }, { result: flushResult => results.push(flushResult) })
      return Promise.all(results)
    },
    pause: () => {
      dispatchWithHandle({ type: PAUSE }, {})
    },
    persist: () => {
      dispatchWithHandle({ type: PERSIST }, { register, rehydrate, writeResult })
    },
  }

  if (!(options && options.manualPersist)){
    persistor.persist()
  }

  return persistor
}
