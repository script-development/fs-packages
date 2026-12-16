import type {Adapted, AdapterStoreConfig, Item, NewAdapted} from '@script-development/fs-adapter-store';
import type {HttpService, ResponseMiddlewareFunc} from '@script-development/fs-http';
import type {Ref} from 'vue';

import {createAdapterStoreModule} from '@script-development/fs-adapter-store';
import {ref} from 'vue';

import type {CachedAdapterStoreOptions, CachedStoreModuleForAdapter} from './types';

/**
 * The response a response middleware receives, taken from fs-http rather than
 * imported from `axios`: axios's CJS d.ts nests its types in a namespace
 * (`axios.AxiosResponse`), and a direct named import fails rolldown's d.cts
 * emission.
 */
type Response = Parameters<ResponseMiddlewareFunc>[0];

/**
 * Wire-protocol response header. The backend stamps this on any response that
 * carries a freshness signal. Value shape: `v1.${urlencoded JSON}` where the
 * JSON is a flat `{cacheKey: hashString}` map. Anything not starting with
 * `v1.` is treated as no-signal (strict version-prefix policy).
 */
const HEADER_NAME = 'x-fs-cache-hashes';
const VERSION_PREFIX = 'v1.';

/**
 * Wire-protocol *request* header (frontend → backend, ADR-0032 Option A). The
 * wrapper stamps this on every outbound request to declare which cache keys
 * this SPA holds locally, so the backend can authorize + stamp only the
 * entitled subset on the response. Value shape: `v1.${urlencoded JSON}` where
 * the JSON is a flat **array** of cacheKey strings (e.g. `["lanes","labels"]`),
 * not the response's `{cacheKey: hash}` map.
 *
 * A backend that does not speak Option A ignores the unknown header. No
 * opt-out flag (ADR-0032 §"Fallback semantics" — absent header is the
 * documented degenerate case).
 */
const SUBSCRIBE_HEADER_NAME = 'x-fs-cache-hashes-subscribe';

/**
 * Module-local debug log prefix. Consumer territories can grep for this in
 * their browser console to observe wrapper-side decisions (no-signal
 * fallthroughs, malformed-header parses, etc.). We deliberately do not call
 * `console.error` — middleware-body errors are *swallowed* on purpose, and an
 * `error`-level log would imply the request failed when it did not.
 */
const LOG_PREFIX = '[fs-cached-adapter-store]';

/**
 * `HttpService` -> `cacheKey` -> that store's handler, shared across all
 * wrapper instances, so one response middleware per `HttpService` fans out to
 * every cached store on it. Without it, two stores sharing one `httpService`
 * would parse each response twice.
 */
type CacheKeyHandler = (hash: string) => void;
const httpServiceRegistry = new WeakMap<HttpService, Map<string, CacheKeyHandler>>();

/**
 * The cacheKeys registered against an `HttpService`, in insertion order: the
 * subscription set the request middleware emits. It reuses the response
 * registry's keys rather than a parallel `Set<string>` (ADR-0032 D1): those
 * keys already *are* "the cache keys this service caches". Read live at
 * request time, so a store constructed later on the same service is included.
 * Never mutates the registry.
 *
 * Returns `[]` for an unregistered service. The factory never reaches that
 * branch (the request middleware is installed only once a key exists), so it
 * is exported to test the guard directly under the mutation gate.
 */
export const subscriptionKeysFor = (httpService: HttpService): string[] => {
    const handlers = httpServiceRegistry.get(httpService);
    if (handlers === undefined) return [];
    return Array.from(handlers.keys());
};

/**
 * Encode the subscription set as `v1.${rawurlencoded JSON array}`, the
 * response header's prefix and encoding, so the backend uses one decode path
 * for both directions. Exported for the mutation gate: the exact string is the
 * contract, which a "header exists" assertion cannot pin.
 */
export const encodeSubscribeHeader = (keys: string[]): string =>
    `${VERSION_PREFIX}${encodeURIComponent(JSON.stringify(keys))}`;

/**
 * Synchronous, exception-safe parse of the `x-fs-cache-hashes` header.
 * Returns the flat `{cacheKey: hash}` map on success, or `null` on any
 * failure mode (missing header, missing prefix, decode error, JSON parse
 * error, structurally wrong shape). The function never throws: fs-http before
 * 0.6.0, which the peer range still admits, does not isolate middleware
 * throws, so a throw here would abort the caller's request.
 *
 * Exported for mutation tests, since the middleware's try/catch hides the
 * parser's branches from outside. Not public: `index.ts` does not export it.
 */
export const parseCacheHashHeader = (response: Response): Record<string, string> | null => {
    const headers = response.headers as Record<string, unknown> | undefined;
    const raw = headers?.[HEADER_NAME];
    if (typeof raw !== 'string') return null;
    if (!raw.startsWith(VERSION_PREFIX)) return null;
    const payload = raw.slice(VERSION_PREFIX.length);
    let decoded: string;
    try {
        decoded = decodeURIComponent(payload);
    } catch {
        return null;
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(decoded);
    } catch {
        return null;
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const map: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof value !== 'string') return null;
        map[key] = value;
    }
    return map;
};

/**
 * Wraps {@link createAdapterStoreModule} with a hash-bumping cache-check that
 * suppresses redundant `retrieveAll` GETs at the source.
 *
 * **Public surface is intentionally narrower than `StoreModuleForAdapter`.**
 * Consumers see `getAll`, `getById`, `getOrFailById`, `generateNew`, and
 * `prime()`; retrieval is owned by the wrapper:
 *
 * - **Middleware-driven invalidation (steady state).** On every response
 *   carrying `x-fs-cache-hashes`, the wrapper updates its in-memory
 *   `currentServerHash` for each registered cacheKey AND, if
 *   `localHash !== currentServerHash`, triggers an internal
 *   `inner.retrieveAll()` (fire-and-forget; in-flight-deduped; skip-if-equal).
 * - **`prime()` (cold-start).** A single idempotent entry point for the
 *   case where no response has yet stamped a hash on this tab. Two rapid
 *   `prime()` calls dedupe to one inner fetch via the shared in-flight ref;
 *   once a successful inner retrieve has completed and `localHash !== null`,
 *   subsequent `prime()` calls return immediately without invoking inner.
 *
 * After every successful inner `retrieveAll()`, the current server hash is
 * snapshotted into both the in-memory `localHash` and `storageService` — never
 * before, so a failed round-trip cannot leave a persisted hash that doesn't
 * match `state`.
 */
export const createCachedAdapterStoreModule = <
    T extends Item,
    E extends Adapted<T, object> = Adapted<T>,
    N extends NewAdapted<T, object> = NewAdapted<T>,
>(
    config: AdapterStoreConfig<T, E, N>,
    options: CachedAdapterStoreOptions,
): CachedStoreModuleForAdapter<T, E, N> => {
    const {cacheKey} = options;
    const {httpService, storageService} = config;
    const hashStorageKey = `${cacheKey}.cache-hash`;

    const inner = createAdapterStoreModule<T, E, N>(config);

    // Read the persisted hash with a STRING default so fs-storage returns the
    // raw stored value verbatim. fs-storage's `get` only returns the raw string
    // for a *string* default; any non-string default (e.g. `null`) sends it
    // down the `JSON.parse` branch, which coerces an all-numeric, no-leading-
    // zero hash — exactly the `crc32b(uuid())` shape kendo's backend emits,
    // e.g. `'55776784'` — into a Number. A numeric `localHash` then never
    // strict-equals the string server hash, defeating skip-when-equal and
    // forcing a spurious cold-load `retrieveAll()`. We cannot use `''` itself
    // as the persisted sentinel ('' would masquerade as "I have a hash" and
    // defeat the `localHash !== null` cold-start guard below), so we read as a
    // string and normalize empty→null.
    const rawPersistedHash = storageService.get<string>(hashStorageKey, '');
    const initialPersistedHash: string | null = rawPersistedHash === '' ? null : rawPersistedHash;
    const localHash: Ref<string | null> = ref(initialPersistedHash);
    const currentServerHash: Ref<string | null> = ref(null);

    let inflight: Promise<void> | null = null;
    let hasCompletedAtLeastOnce = false;

    /**
     * The retrieve both `prime()` and the response middleware call:
     * in-flight dedup (a second caller awaits the same promise), skip-if-equal,
     * and persist-after-success. Errors reach `prime()`'s caller; the
     * middleware does not await it.
     */
    const triggerInnerRetrieveAll = async (): Promise<void> => {
        if (inflight) return inflight;
        // Skip only when both are populated and equal. The `localHash !== null`
        // clause is load-bearing: without it, a fresh wrapper with no
        // persisted hash AND no server signal would have
        // `localHash === currentServerHash === null` → skip → empty state
        // forever. The `=== currentServerHash.value` comparison then handles
        // the populated-equality case AND implicitly rejects
        // `currentServerHash === null` (since localHash is non-null).
        if (localHash.value !== null && localHash.value === currentServerHash.value) {
            return;
        }
        inflight = (async () => {
            try {
                await inner.retrieveAll();
                // Persist after success only. The local hash must always
                // match the data currently in state — persisting on response
                // middleware receipt would race a cold-start re-mount that
                // skipped the fetch and rendered empty state.
                const serverHashSnapshot = currentServerHash.value;
                if (serverHashSnapshot !== null) {
                    localHash.value = serverHashSnapshot;
                    storageService.put(hashStorageKey, serverHashSnapshot);
                }
                hasCompletedAtLeastOnce = true;
            } finally {
                inflight = null;
            }
        })();
        return inflight;
    };

    const handleObservedHash: CacheKeyHandler = (hash: string) => {
        currentServerHash.value = hash;
        // Fire-and-forget, so the middleware body stays synchronous. The
        // trigger runs after the line above bumps currentServerHash, and owns
        // dedup and skip-if-equal: a header arriving mid-retrieve doesn't
        // double-fire, and one matching localHash doesn't fire at all, so there
        // is no pre-check here. Once per burst: a hash that keeps changing
        // after this fires is picked up on the next response that still
        // mismatches.
        void triggerInnerRetrieveAll().catch(() => {
            // Swallowed by design (DECISIONS.md, D1). The trigger has already
            // cleared the in-flight ref and persisted nothing; this keeps
            // unhandled-rejection logs off. The failed GET is seen by the
            // service's response-error middleware.
        });
    };

    // httpService is Pick<...>-typed in config, but the registry needs a
    // stable WeakMap key. The cast is safe: the shape Pick captures is a
    // subset of the live object.
    const httpServiceAsRegistryKey = httpService as HttpService;
    const existingHandlers = httpServiceRegistry.get(httpServiceAsRegistryKey);
    if (existingHandlers) {
        existingHandlers.set(cacheKey, handleObservedHash);
    } else {
        const handlers = new Map<string, CacheKeyHandler>();
        handlers.set(cacheKey, handleObservedHash);
        httpServiceRegistry.set(httpServiceAsRegistryKey, handlers);
        httpServiceAsRegistryKey.registerResponseMiddleware((response: Response) => {
            try {
                const map = parseCacheHashHeader(response);
                if (map === null) return;
                for (const [key, hash] of Object.entries(map)) {
                    const handler = handlers.get(key);
                    if (handler) handler(hash);
                }
            } catch (error) {
                // Defense-in-depth. parseCacheHashHeader is exception-safe by
                // construction, but a future change to the parser or a
                // pathological Response shape (e.g., a getter that throws on
                // `response.headers`) must NOT abort the caller's request on
                // an fs-http before 0.6.0, which does not isolate middleware
                // throws.
                // eslint-disable-next-line no-console
                console.debug(`${LOG_PREFIX} response middleware caught error`, error);
            }
        });

        // Registered once per HttpService, beside the response middleware, so
        // one request middleware stamps every store's key. Mutating
        // `request.headers` is fs-http's RequestMiddlewareFunc contract. The
        // try/catch is the response middleware's, for the same reason.
        httpServiceAsRegistryKey.registerRequestMiddleware((request) => {
            try {
                // The handler-map always carries ≥1 key by the time this fires
                // (the request middleware is installed on the same branch that
                // just registered the first cacheKey), so we stamp
                // unconditionally — no empty-set guard, which would be a dead
                // branch the mutation gate cannot discriminate. The
                // empty-registry case lives in `subscriptionKeysFor` and is
                // covered against the accessor directly.
                request.headers[SUBSCRIBE_HEADER_NAME] = encodeSubscribeHeader(
                    subscriptionKeysFor(httpServiceAsRegistryKey),
                );
            } catch (error) {
                // eslint-disable-next-line no-console
                console.debug(`${LOG_PREFIX} request middleware caught error`, error);
            }
        });
    }

    const prime = async (): Promise<void> => {
        if (hasCompletedAtLeastOnce && localHash.value !== null) return;
        return triggerInnerRetrieveAll();
    };

    return {
        getAll: inner.getAll,
        getById: inner.getById,
        getOrFailById: inner.getOrFailById,
        generateNew: inner.generateNew,
        prime,
    };
};
