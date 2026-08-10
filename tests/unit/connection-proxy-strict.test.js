import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getProxyPoolById: vi.fn(),
  getProxyPools: vi.fn(),
}));

vi.mock("@/models", () => ({
  getProxyPoolById: mocks.getProxyPoolById,
  getProxyPools: mocks.getProxyPools,
}));

const {
  resolveConnectionProxyConfig,
  buildProxyOptionsFromResolved,
} = await import("../../src/lib/network/connectionProxy.js");

describe("resolveConnectionProxyConfig — no direct when proxy bound", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getProxyPools.mockResolvedValue([]);
  });

  it("returns direct (none) only when no proxy is bound", async () => {
    const result = await resolveConnectionProxyConfig({});
    expect(result.source).toBe("none");
    expect(result.proxyRequired).toBe(false);
    expect(result.connectionProxyEnabled).toBe(false);
    expect(buildProxyOptionsFromResolved(result).strictProxy).toBe(false);
  });

  it("uses the bound active pool and forces strictProxy", async () => {
    mocks.getProxyPoolById.mockResolvedValue({
      id: "pool-a",
      isActive: true,
      proxyUrl: "http://proxy-a:8080",
      noProxy: "",
      type: "http",
      testStatus: "active",
    });
    mocks.getProxyPools.mockResolvedValue([
      {
        id: "pool-a",
        isActive: true,
        proxyUrl: "http://proxy-a:8080",
        type: "http",
        testStatus: "active",
      },
      {
        id: "pool-b",
        isActive: true,
        proxyUrl: "http://proxy-b:8080",
        type: "http",
        testStatus: "active",
      },
    ]);

    const result = await resolveConnectionProxyConfig({ proxyPoolId: "pool-a" });
    expect(result.source).toBe("pool");
    expect(result.connectionProxyUrl).toBe("http://proxy-a:8080");
    expect(result.proxyRequired).toBe(true);
    expect(result.strictProxy).toBe(true);
    expect(result.alternateProxyUrls).toContain("http://proxy-b:8080");
    expect(buildProxyOptionsFromResolved(result).strictProxy).toBe(true);
  });

  it("failovers to another active pool when bound pool is offline", async () => {
    mocks.getProxyPoolById.mockResolvedValue({
      id: "pool-a",
      isActive: false,
      proxyUrl: "http://proxy-a:8080",
      type: "http",
      testStatus: "error",
    });
    mocks.getProxyPools.mockResolvedValue([
      {
        id: "pool-b",
        isActive: true,
        proxyUrl: "http://proxy-b:8080",
        type: "http",
        testStatus: "active",
      },
    ]);

    const result = await resolveConnectionProxyConfig({ proxyPoolId: "pool-a" });
    expect(result.source).toBe("pool");
    expect(result.proxyPoolId).toBe("pool-b");
    expect(result.failoverFrom).toBe("pool-a");
    expect(result.connectionProxyUrl).toBe("http://proxy-b:8080");
    expect(result.proxyRequired).toBe(true);
    expect(result.connectionProxyEnabled).toBe(true);
  });

  it("never returns direct when bound pool is offline and no failover exists", async () => {
    mocks.getProxyPoolById.mockResolvedValue({
      id: "pool-a",
      isActive: false,
      proxyUrl: "http://proxy-a:8080",
      type: "http",
      testStatus: "error",
    });
    mocks.getProxyPools.mockResolvedValue([]);

    const result = await resolveConnectionProxyConfig({ proxyPoolId: "pool-a" });
    expect(result.source).toBe("pool-unavailable");
    expect(result.proxyRequired).toBe(true);
    expect(result.strictProxy).toBe(true);
    expect(result.connectionProxyEnabled).toBe(true);
    expect(result.connectionProxyUrl).toBe("");
    expect(buildProxyOptionsFromResolved(result).strictProxy).toBe(true);
  });

  it("treats legacy connection proxy as required (no direct)", async () => {
    const result = await resolveConnectionProxyConfig({
      connectionProxyEnabled: true,
      connectionProxyUrl: "http://legacy-proxy:3128",
    });
    expect(result.source).toBe("legacy");
    expect(result.proxyRequired).toBe(true);
    expect(result.strictProxy).toBe(true);
  });
});
