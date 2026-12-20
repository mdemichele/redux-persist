import type { WebStorage } from '../types.js'

export interface IndexedDBStorageOptions {
  /** The IndexedDB database to use. Defaults to `'redux-persist'`. */
  dbName?: string
  /** The object store in that database. Defaults to `'persist'`. */
  storeName?: string
}

// IndexedDB is asynchronous and isn't limited to the ~5 MB of localStorage.
// Each value is stored as is, under its key, so what's stored is the same
// string localStorage would hold.
//
// The database is opened on first use rather than when this module is
// imported, so importing it on the server has no side effects. Without
// IndexedDB (server rendering) nothing is stored, silently, as with
// localStorage. If the browser refuses to open it, a warning is logged in
// development and nothing is stored.
export function createIndexedDBStorage({
  dbName = 'redux-persist',
  storeName = 'persist',
}: IndexedDBStorageOptions = {}): WebStorage {
  let connection: Promise<IDBDatabase | null> | null = null

  const openDatabase = (factory: IDBFactory, version?: number): Promise<IDBDatabase> =>
    new Promise((resolve, reject) => {
      const request = factory.open(dbName, version)
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(storeName))
          request.result.createObjectStore(storeName)
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })

  const connect = async (): Promise<IDBDatabase | null> => {
    const factory = (globalThis as { indexedDB?: IDBFactory }).indexedDB
    if (!factory) return null
    try {
      let db = await openDatabase(factory)
      // the database exists (another storeName, or another library) but
      // without this store: add it in a version upgrade
      if (!db.objectStoreNames.contains(storeName)) {
        const version = db.version + 1
        db.close()
        db = await openDatabase(factory, version)
      }
      // let other tabs upgrade or delete the database; reopen on next use
      db.onversionchange = () => {
        db.close()
        connection = null
      }
      // closed by the browser, for example when site data is cleared
      db.onclose = () => {
        connection = null
      }
      return db
    } catch (error) {
      if (process.env.NODE_ENV !== 'production')
        console.warn(
          `redux-persist: IndexedDB database "${dbName}" could not be opened (it may be blocked by the browser's settings), so state won't be persisted.`,
          error
        )
      return null
    }
  }

  const run = async <T>(
    mode: IDBTransactionMode,
    operation: (store: IDBObjectStore) => IDBRequest<T>,
    retry = true
  ): Promise<T | undefined> => {
    const db = await (connection || (connection = connect()))
    if (!db) return undefined
    let transaction: IDBTransaction
    try {
      transaction = db.transaction(storeName, mode)
    } catch (error) {
      // the connection was closed since it was opened: open it again, once
      if (retry && (error as Error).name === 'InvalidStateError') {
        if (connection && (await connection) === db) connection = null
        return run(mode, operation, false)
      }
      throw error
    }
    return new Promise((resolve, reject) => {
      const request = operation(transaction.objectStore(storeName))
      transaction.oncomplete = () => resolve(request.result)
      // a failed write (such as a full quota) aborts the transaction
      transaction.onabort = () => reject(transaction.error || request.error)
    })
  }

  return {
    getItem: async (key: string): Promise<string | null> => {
      const value = await run('readonly', (store) => store.get(key))
      return value === undefined ? null : value
    },
    setItem: async (key: string, item: string): Promise<void> => {
      await run('readwrite', (store) => store.put(item, key))
    },
    removeItem: async (key: string): Promise<void> => {
      await run('readwrite', (store) => store.delete(key))
    },
  }
}

export default createIndexedDBStorage()
