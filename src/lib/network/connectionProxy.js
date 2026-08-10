import { getProxyPoolById, getProxyPools } from "@/models";

// Safely normalize any value into a trimmed string.
function normalizeString(value) {
  if (value === undefined || value === null) return "";
  return String(value).trim();
}

// ─── Proxy pool rotation state (in-memory) ─────────────────────────
const rotateState = new Map(); // providerId → { index }

/**
 * Pick one proxy pool ID from a list based on strategy.
 * round-robin: cycle sequentially (in-memory, resets on restart)
 * random:      uniform random pick
 * none/single: return first entry
 */
export function pickProxyPoolId(poolIds, strategy, providerId) {
  if (!poolIds || poolIds.length === 0) return null;
  if (poolIds.length === 1) return poolIds[0];

  if (strategy === "round-robin") {
    const state = rotateState.get(providerId) || { index: -1 };
    state.index = (state.index + 1) % poolIds.length;
    rotateState.set(providerId, state);
    return poolIds[state.index];
  }

  if (strategy === "random") {
    return poolIds[Math.floor(Math.random() * poolIds.length)];
  }

  return poolIds[0]; // "none" or unknown
}

/**
 * Normalize legacy proxy configuration.
 */
function normalizeLegacyProxy(providerSpecificData = {}) {
  const connectionProxyEnabled =
    providerSpecificData?.connectionProxyEnabled === true;

  const connectionProxyUrl = normalizeString(
    providerSpecificData?.connectionProxyUrl
  );

  const connectionNoProxy = normalizeString(
    providerSpecificData?.connectionNoProxy
  );

  return {
    connectionProxyEnabled,
    connectionProxyUrl,
    connectionNoProxy,
  };
}

function isUsablePool(pool) {
  return !!(
    pool &&
    pool.isActive === true &&
    normalizeString(pool.proxyUrl)
  );
}

function isHealthyPool(pool) {
  if (!isUsablePool(pool)) return false;
  const status = normalizeString(pool.testStatus).toLowerCase();
  // Treat known-failed health checks as offline; unknown/pending remain candidates.
  return status !== "failed" && status !== "error" && status !== "offline";
}

function buildPoolProxyResult(proxyPool, { failoverFrom = null } = {}) {
  const proxyUrl = normalizeString(proxyPool.proxyUrl);
  const noProxy = normalizeString(proxyPool.noProxy);
  const proxyPoolId = proxyPool.id;

  // Bound proxy ⇒ never allow direct. Pool-level strictProxy still recorded for UI/debug.
  const base = {
    proxyPoolId,
    proxyPool,
    failoverFrom,
    proxyRequired: true,
    strictProxy: true,
    alternateProxyUrls: [],
  };

  if (proxyPool.type === "vercel" || proxyPool.type === "cloudflare" || proxyPool.type === "deno") {
    return {
      ...base,
      source: proxyPool.type,
      connectionProxyEnabled: false,
      connectionProxyUrl: "",
      connectionNoProxy: noProxy,
      vercelRelayUrl: proxyUrl,
    };
  }

  return {
    ...base,
    source: "pool",
    connectionProxyEnabled: true,
    connectionProxyUrl: proxyUrl,
    connectionNoProxy: noProxy,
  };
}

/**
 * Prefer healthy active pools; fall back to any usable active pool.
 * Excludes the given pool id (the one that was offline / unusable).
 */
async function pickFailoverPool(excludePoolId = null) {
  const pools = await getProxyPools({ isActive: true });
  const usable = pools.filter(
    (p) => isUsablePool(p) && (!excludePoolId || p.id !== excludePoolId)
  );
  if (usable.length === 0) return null;

  const healthy = usable.filter(isHealthyPool);
  const candidates = healthy.length > 0 ? healthy : usable;
  return candidates[Math.floor(Math.random() * candidates.length)];
}

/**
 * Collect alternate proxy endpoints from other active pools (for runtime failover).
 * Skips relay types that don't share the same transport as the primary.
 */
async function collectAlternateProxyUrls(primaryPool) {
  if (!primaryPool) return [];
  const primaryType = primaryPool.type || "http";
  const isRelay =
    primaryType === "vercel" ||
    primaryType === "cloudflare" ||
    primaryType === "deno";

  const pools = await getProxyPools({ isActive: true });
  const urls = [];
  for (const pool of pools) {
    if (!isUsablePool(pool) || pool.id === primaryPool.id) continue;
    const type = pool.type || "http";
    const poolIsRelay =
      type === "vercel" || type === "cloudflare" || type === "deno";
    // Only mix same transport class (HTTP CONNECT vs relay rewrite).
    if (isRelay !== poolIsRelay) continue;
    if (!isHealthyPool(pool) && pools.some((p) => p.id !== primaryPool.id && isHealthyPool(p))) {
      continue;
    }
    const url = normalizeString(pool.proxyUrl);
    if (url && !urls.includes(url)) urls.push(url);
  }
  return urls;
}

function buildUnavailableProxyResult(proxyPoolId) {
  return {
    source: "pool-unavailable",
    proxyPoolId: proxyPoolId || null,
    proxyPool: null,
    connectionProxyEnabled: true,
    connectionProxyUrl: "",
    connectionNoProxy: "",
    vercelRelayUrl: "",
    proxyRequired: true,
    strictProxy: true,
    alternateProxyUrls: [],
  };
}

/**
 * Build the proxyOptions object used by proxyAwareFetch / executors.
 * Always enforces no-direct when a connection has a proxy binding.
 */
export function buildProxyOptionsFromResolved(resolved = {}) {
  const proxyRequired =
    resolved.proxyRequired === true ||
    resolved.connectionProxyEnabled === true ||
    !!normalizeString(resolved.vercelRelayUrl) ||
    !!normalizeString(resolved.connectionProxyUrl);

  return {
    connectionProxyEnabled: resolved.connectionProxyEnabled === true,
    connectionProxyUrl: resolved.connectionProxyUrl || "",
    connectionNoProxy: resolved.connectionNoProxy || "",
    vercelRelayUrl: resolved.vercelRelayUrl || "",
    alternateProxyUrls: Array.isArray(resolved.alternateProxyUrls)
      ? resolved.alternateProxyUrls
      : [],
    // Bound proxy must never fall back to direct — ignore callers that used to force false.
    strictProxy: proxyRequired ? true : resolved.strictProxy === true,
  };
}

/**
 * Resolve final proxy configuration.
 *
 * Priority:
 * 1. Proxy Pool (bound id) — failover to another active pool if offline
 * 2. Legacy Proxy
 * 3. No Proxy (direct) — ONLY when nothing is bound
 *
 * When a pool or legacy proxy is bound, direct is never returned.
 */
export async function resolveConnectionProxyConfig(
  providerSpecificData = {}
) {
  try {
    const proxyPoolIdRaw = normalizeString(
      providerSpecificData?.proxyPoolId
    );

    // "__none__" means explicitly disabled
    const proxyPoolId =
      proxyPoolIdRaw === "__none__" ? "" : proxyPoolIdRaw;

    const legacy = normalizeLegacyProxy(providerSpecificData);

    /**
     * -----------------------------
     * Proxy Pool Resolution
     * -----------------------------
     */
    if (proxyPoolId) {
      const proxyPool = await getProxyPoolById(proxyPoolId);

      if (isUsablePool(proxyPool) && isHealthyPool(proxyPool)) {
        const result = buildPoolProxyResult(proxyPool);
        result.alternateProxyUrls = await collectAlternateProxyUrls(proxyPool);
        return result;
      }

      // Assigned pool missing / inactive / failed health → another active pool
      const failover = await pickFailoverPool(proxyPoolId);
      if (failover) {
        const result = buildPoolProxyResult(failover, {
          failoverFrom: proxyPoolId,
        });
        result.alternateProxyUrls = await collectAlternateProxyUrls(failover);
        return result;
      }

      // Bound to a pool but none are usable — still require proxy (never direct)
      return buildUnavailableProxyResult(proxyPoolId);
    }

    /**
     * -----------------------------
     * Legacy Proxy Fallback
     * -----------------------------
     */
    if (
      legacy.connectionProxyEnabled &&
      legacy.connectionProxyUrl
    ) {
      return {
        source: "legacy",
        proxyPoolId: null,
        proxyPool: null,
        ...legacy,
        proxyRequired: true,
        strictProxy: true,
        alternateProxyUrls: [],
      };
    }

    /**
     * -----------------------------
     * No Proxy Config (direct OK)
     * -----------------------------
     */
    return {
      source: "none",
      proxyPoolId: null,
      proxyPool: null,
      ...legacy,
      proxyRequired: false,
      strictProxy: false,
      alternateProxyUrls: [],
    };
  } catch (error) {
    console.error(
      "[resolveConnectionProxyConfig] Failed to resolve proxy config:",
      error
    );

    // If the connection had an explicit pool binding, keep proxy required
    // even on resolver errors — never silently go direct.
    const boundId = normalizeString(providerSpecificData?.proxyPoolId);
    if (boundId && boundId !== "__none__") {
      return buildUnavailableProxyResult(boundId);
    }

    return {
      source: "error",
      proxyPoolId: null,
      proxyPool: null,
      connectionProxyEnabled: false,
      connectionProxyUrl: "",
      connectionNoProxy: "",
      proxyRequired: false,
      strictProxy: false,
      alternateProxyUrls: [],
    };
  }
}
