// LeavePulse SDK — ETag cache store (RFC 7232 conditional requests).
//
// `transport.conditional()` is the raw mechanism: it sends `If-None-Match` and
// reports modified / not_modified / not_found, but doesn't remember anything.
// This module adds the *policy*: an `EtagStore` keeps `{etag, body}` per key,
// and `fetchCached` ties it to the transport — serve the cached body on `304`,
// store the new body on `200`. Two stores ship (in-memory, localStorage);
// implement `EtagStore` for anything else (SQLite, IndexedDB, …).

import { NotFound, StaleValidator } from "./errors";
import type {
	ConditionalResult,
	Transport,
	TransportRequest,
} from "./transport";

/** A cached conditional response: the validator and the body it belongs to. */
export interface EtagEntry<T = unknown> {
	etag: string;
	body: T;
}

/**
 * Pluggable storage for ETag cache entries. Sync or async — `fetchCached`
 * awaits every call, so a synchronous store (Map) and an async one (IndexedDB,
 * SQLite) satisfy the same interface.
 */
export interface EtagStore {
	get<T>(
		key: string,
	): EtagEntry<T> | undefined | Promise<EtagEntry<T> | undefined>;
	set<T>(key: string, entry: EtagEntry<T>): void | Promise<void>;
	delete(key: string): void | Promise<void>;
}

/** The default cache key for a request: method + path (+ query). */
export function defaultCacheKey(req: TransportRequest): string {
	const channel = req.channel ?? "platform";
	return `${channel} ${req.method} ${req.path}`;
}

function detached<T>(value: T): T {
	return typeof structuredClone === "function"
		? structuredClone(value)
		: (JSON.parse(JSON.stringify(value)) as T);
}

/**
 * In-process cache. Lives for the process; ideal for SSR, tests and browser
 * tabs. Every read and write copies the body, so a caller that edits the
 * object it got back (a form bound to the response, a sort in place) never
 * changes what the next `304` hands out. The least recently used entries are
 * dropped past `limit`, so a long session with many distinct URLs stays
 * bounded.
 */
export class MemoryEtagStore implements EtagStore {
	private readonly map = new Map<string, EtagEntry>();

	/** @param limit how many responses to keep before evicting the oldest. */
	constructor(private readonly limit = 500) {}

	get<T>(key: string): EtagEntry<T> | undefined {
		const entry = this.map.get(key);
		if (entry === undefined) return undefined;
		this.map.delete(key);
		this.map.set(key, entry);
		return { etag: entry.etag, body: detached(entry.body) as T };
	}

	set<T>(key: string, entry: EtagEntry<T>): void {
		this.map.delete(key);
		this.map.set(key, { etag: entry.etag, body: detached(entry.body) });
		while (this.map.size > this.limit) {
			const oldest = this.map.keys().next();
			if (oldest.done) break;
			this.map.delete(oldest.value);
		}
	}

	delete(key: string): void {
		this.map.delete(key);
	}
}

/**
 * Browser-persistent cache backed by `localStorage`. Entries survive reloads;
 * a parse/quota failure degrades to a cache miss rather than throwing, so a
 * full or corrupt store never breaks a request.
 */
export class LocalStorageEtagStore implements EtagStore {
	/** @param prefix namespaces keys to avoid clashing with other data. */
	constructor(
		private readonly storage: Storage,
		private readonly prefix = "lp.etag:",
	) {}

	get<T>(key: string): EtagEntry<T> | undefined {
		const raw = this.storage.getItem(this.prefix + key);
		if (raw === null) return undefined;
		try {
			return JSON.parse(raw) as EtagEntry<T>;
		} catch {
			return undefined;
		}
	}

	set<T>(key: string, entry: EtagEntry<T>): void {
		try {
			this.storage.setItem(this.prefix + key, JSON.stringify(entry));
		} catch {
			// Quota exceeded / unavailable — skip caching, the request still works.
		}
	}

	delete(key: string): void {
		try {
			this.storage.removeItem(this.prefix + key);
		} catch {
			// ignore
		}
	}
}

/**
 * Browser-persistent cache backed by IndexedDB. Unlike `localStorage` it is
 * asynchronous and not bound by the ~5 MB string quota, so it suits caching
 * larger response bodies across sessions. Every operation degrades to a
 * cache miss / no-op on failure (private mode, blocked storage, version
 * conflicts), so a broken store never breaks a request.
 */
export class IndexedDbEtagStore implements EtagStore {
	private dbPromise: Promise<IDBDatabase | null> | undefined;

	/**
	 * @param dbName   database name (one per app is plenty).
	 * @param storeName object store holding the etag entries.
	 */
	constructor(
		private readonly dbName = "lp-etag-cache",
		private readonly storeName = "entries",
	) {}

	private openDb(): Promise<IDBDatabase | null> {
		if (this.dbPromise) return this.dbPromise;
		this.dbPromise = new Promise<IDBDatabase | null>((resolve) => {
			const idb = typeof indexedDB !== "undefined" ? indexedDB : undefined;
			if (!idb) {
				resolve(null);
				return;
			}
			let request: IDBOpenDBRequest;
			try {
				request = idb.open(this.dbName, 1);
			} catch {
				resolve(null);
				return;
			}
			request.onupgradeneeded = () => {
				const db = request.result;
				if (!db.objectStoreNames.contains(this.storeName)) {
					db.createObjectStore(this.storeName);
				}
			};
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => resolve(null);
			request.onblocked = () => resolve(null);
		});
		return this.dbPromise;
	}

	private async withStore<R>(
		mode: IDBTransactionMode,
		run: (store: IDBObjectStore) => IDBRequest,
	): Promise<R | undefined> {
		const db = await this.openDb();
		if (!db) return undefined;
		return new Promise<R | undefined>((resolve) => {
			let req: IDBRequest;
			try {
				req = run(
					db.transaction(this.storeName, mode).objectStore(this.storeName),
				);
			} catch {
				resolve(undefined);
				return;
			}
			req.onsuccess = () => resolve(req.result as R | undefined);
			req.onerror = () => resolve(undefined);
		});
	}

	async get<T>(key: string): Promise<EtagEntry<T> | undefined> {
		return this.withStore<EtagEntry<T>>("readonly", (store) => store.get(key));
	}

	async set<T>(key: string, entry: EtagEntry<T>): Promise<void> {
		await this.withStore("readwrite", (store) => store.put(entry, key));
	}

	async delete(key: string): Promise<void> {
		await this.withStore("readwrite", (store) => store.delete(key));
	}
}

export interface FetchCachedOptions {
	/** Override the cache key (default: channel + method + path). */
	key?: string;
}

/**
 * Fetch a resource through the ETag cache: send the stored validator, return
 * the cached body unchanged on `304`, store and return the fresh body on `200`,
 * and return `null` on `404` (evicting any stale entry).
 */
export async function fetchCached<T>(
	transport: Transport,
	store: EtagStore,
	req: TransportRequest,
	options: FetchCachedOptions = {},
): Promise<T | null> {
	const key = options.key ?? defaultCacheKey(req);
	const cached = await store.get<T>(key);
	const result: ConditionalResult<T> = await transport.conditional<T>({
		...req,
		ifNoneMatch: cached?.etag,
	});

	switch (result.status) {
		case "not_modified": {
			// Server confirmed the cached copy is current — return it.
			if (cached) return cached.body;
			// We held a validator but no body (e.g. the store instance differs
			// between SSR and client hydration, the entry was evicted, or the
			// `304` came from a cache we do not own). The `304` carries no body,
			// so re-fetch to recover the full payload instead of reporting a
			// phantom miss (which would surface as a bogus 404 in
			// fetchCachedOrThrow).
			//
			// `bypassCache` is what makes that re-fetch actually unconditional.
			// Repeating the request as-is is not enough: the browser keeps its
			// own validator for the same URL and answers `304` again, so the
			// recovery path returned `null` and a present resource was reported
			// as absent. Dropping `ifNoneMatch` only stops US from asking.
			const fresh = await transport.conditional<T>({
				...req,
				ifNoneMatch: undefined,
				bypassCache: true,
			});
			if (fresh.status === "modified") {
				if (fresh.etag) {
					await store.set<T>(key, { etag: fresh.etag, body: fresh.data });
				}
				return fresh.data;
			}
			if (fresh.status === "not_found") {
				await store.delete(key);
				return null;
			}
			// A `304` to a request that carried no validator and asked every
			// cache to stand aside. Nothing can produce the body from here, and
			// the cached entry is the thing that lied — drop it so the next call
			// starts from a clean miss rather than repeating this forever.
			await store.delete(key);
			throw new StaleValidator(req);
		}
		case "modified":
			if (result.etag) {
				await store.set<T>(key, { etag: result.etag, body: result.data });
			}
			return result.data;
		case "not_found":
			await store.delete(key);
			return null;
	}
}

/**
 * Like {@link fetchCached} but for endpoints that always yield a value: a `404`
 * (null) is surfaced as a {@link NotFound} error, matching what a plain
 * `transport.request` would throw. Generated GET methods route through this so
 * their return type stays non-nullable.
 */
export async function fetchCachedOrThrow<T>(
	transport: Transport,
	store: EtagStore,
	req: TransportRequest,
	options: FetchCachedOptions = {},
): Promise<T> {
	const body = await fetchCached<T>(transport, store, req, options);
	if (body === null) {
		throw new NotFound(404, req, null, "");
	}
	return body;
}
