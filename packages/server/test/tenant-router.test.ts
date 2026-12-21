import type { TenantContext, TenantRequest } from "@philo/contracts";
import { describe, expect, it } from "vitest";
import {
  createTenantRouter,
  requestHost,
  type RequestHandler,
} from "../src/tenancy/router.ts";

// The router reads only the tenant id; the rest of a context is never touched here.
function tenant(tenantId: string): TenantContext<unknown> {
  return { tenantId } as TenantContext<unknown>;
}

const byHost: Record<string, TenantContext<unknown>> = {
  "acme.example.com": tenant("acme"),
  "globex.example.com": tenant("globex"),
};

/** Resolves by host, and records what it was asked. */
function hostProvider(asked: TenantRequest[] = []): {
  resolve(request: TenantRequest): TenantContext<unknown> | undefined;
} {
  return {
    resolve: (request) => {
      asked.push(request);
      return request.kind === "http" ? byHost[request.host] : undefined;
    },
  };
}

/** An app that says whose it is and which build of it answered. */
function namingApps(): {
  appFor: (t: TenantContext<unknown>) => RequestHandler;
  built: string[];
} {
  const built: string[] = [];
  return {
    built,
    appFor: (t) => {
      built.push(t.tenantId);
      const build = built.length;
      return {
        fetch: (request) =>
          Response.json({
            tenant: t.tenantId,
            build,
            path: new URL(request.url).pathname,
          }),
      };
    },
  };
}

describe("requestHost", () => {
  it("takes the Host header, lower-cased, without a port", () => {
    const request = new Request("http://ignored.example.com/x", {
      headers: { host: "Acme.Example.com:8443" },
    });
    expect(requestHost(request)).toBe("acme.example.com");
  });

  it("falls back to the URL's host when no Host header was sent", () => {
    expect(requestHost(new Request("http://acme.example.com:3000/x"))).toBe(
      "acme.example.com",
    );
  });

  it("keeps an IPv6 literal whole", () => {
    expect(requestHost(new Request("http://[::1]:3000/x"))).toBe("[::1]");
  });
});

describe("the tenant router (ADR-0030)", () => {
  it("answers each host with its own tenant's app, and asks the provider for the host and url", async () => {
    const asked: TenantRequest[] = [];
    const { appFor } = namingApps();
    const router = createTenantRouter(hostProvider(asked), appFor);

    const acme = await router.request("http://acme.example.com/api/v1/leads");
    const globex = await router.request(
      "http://globex.example.com/api/v1/leads",
    );

    expect(await acme.json()).toMatchObject({
      tenant: "acme",
      path: "/api/v1/leads",
    });
    expect(await globex.json()).toMatchObject({ tenant: "globex" });
    expect(asked[0]).toEqual({
      kind: "http",
      host: "acme.example.com",
      url: "http://acme.example.com/api/v1/leads",
    });
  });

  it("answers an unknown host 404 without building any app", async () => {
    const { appFor, built } = namingApps();
    const router = createTenantRouter(hostProvider(), appFor);

    const res = await router.request("http://nobody.example.com/api/v1/leads");

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
    expect(built).toEqual([]);
  });

  it("builds a tenant's app once and reuses it", async () => {
    const { appFor, built } = namingApps();
    const router = createTenantRouter(hostProvider(), appFor);

    await router.request("http://acme.example.com/a");
    const again = await router.request("http://acme.example.com/b");

    expect(built).toEqual(["acme"]);
    expect(await again.json()).toMatchObject({ build: 1 });
  });

  it("drops the least recently used app past the limit, and rebuilds it on its next request", async () => {
    const { appFor, built } = namingApps();
    const router = createTenantRouter(hostProvider(), appFor, { maxApps: 1 });

    await router.request("http://acme.example.com/");
    await router.request("http://globex.example.com/");
    const rebuilt = await router.request("http://acme.example.com/");

    expect(built).toEqual(["acme", "globex", "acme"]);
    expect(await rebuilt.json()).toMatchObject({ tenant: "acme", build: 3 });
  });

  it("keeps a recently used app over an older one", async () => {
    const { appFor, built } = namingApps();
    const router = createTenantRouter(hostProvider(), appFor, { maxApps: 2 });
    byHost["initech.example.com"] = tenant("initech");
    try {
      await router.request("http://acme.example.com/");
      await router.request("http://globex.example.com/");
      await router.request("http://acme.example.com/"); // acme is now the most recent
      await router.request("http://initech.example.com/"); // so globex goes
      await router.request("http://acme.example.com/");
      expect(built).toEqual(["acme", "globex", "initech"]);
    } finally {
      delete byHost["initech.example.com"];
    }
  });

  it("answers every host with the one tenant when the provider has only one", async () => {
    const one = tenant("only");
    const { appFor } = namingApps();
    const router = createTenantRouter({ resolve: () => one }, appFor);

    for (const host of ["localhost", "crm.example.com", "10.0.0.5"]) {
      const res = await router.request("http://x/", { headers: { host } });
      expect(await res.json()).toMatchObject({ tenant: "only" });
    }
  });
});
