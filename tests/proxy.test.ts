import request from "supertest";
import { describe, expect, it } from "vitest";
import { CircuitBreaker } from "../src/circuitBreaker";
import { createProxyApp } from "../src/proxy";
import { UpstreamPool } from "../src/upstreamPool";

function abortableHang(signal?: AbortSignal | null): Promise<Response> {
    return new Promise((_resolve, reject) => {
        const makeAbortError = () => {
            const err = new Error("The operation was aborted.");
            err.name = "AbortError";
            return err;
        };

        if (signal?.aborted) {
            reject(makeAbortError());
            return;
        }

        signal?.addEventListener("abort", () => reject(makeAbortError()), {
            once: true,
        });
    });
}

describe("CircuitBreaker", () => {
    it("transitions closed -> open -> half_open -> closed and re-trips on probe failure", () => {
        let now = 1_000;
        const breaker = new CircuitBreaker({
            failureThreshold: 2,
            recoveryTimeoutMs: 5_000,
            successThreshold: 2,
            now: () => now,
        });

        expect(breaker.getState()).toBe("closed");
        expect(breaker.isAvailable()).toBe(true);

        breaker.recordFailure("err-1");
        expect(breaker.getState()).toBe("closed");
        expect(breaker.getSnapshot().consecutiveFailures).toBe(1);

        breaker.recordFailure("err-2");
        expect(breaker.getState()).toBe("open");
        expect(breaker.isAvailable()).toBe(false);
        expect(breaker.tryAcquire()).toBe(false);
        expect(breaker.getSnapshot().totalRejected).toBe(1);
        expect(breaker.getSnapshot().retryAfterMs).toBe(5_000);

        // Cooldown elapsed -> half_open allows only one probe at a time.
        now += 5_000;
        expect(breaker.getState()).toBe("half_open");
        expect(breaker.tryAcquire()).toBe(true);
        expect(breaker.tryAcquire()).toBe(false);
        expect(breaker.getSnapshot().totalRejected).toBe(2);

        // Failed probe trips back to open immediately.
        breaker.recordFailure("still down");
        expect(breaker.getState()).toBe("open");

        // Two consecutive probe successes close the breaker.
        now += 5_000;
        expect(breaker.getState()).toBe("half_open");
        expect(breaker.tryAcquire()).toBe(true);
        breaker.recordSuccess();
        expect(breaker.getState()).toBe("half_open");
        expect(breaker.getSnapshot().consecutiveSuccesses).toBe(1);

        expect(breaker.tryAcquire()).toBe(true);
        breaker.recordSuccess();
        expect(breaker.getState()).toBe("closed");
        expect(breaker.getSnapshot().consecutiveFailures).toBe(0);
        expect(breaker.getSnapshot().consecutiveSuccesses).toBe(0);
    });
});

describe("UpstreamPool", () => {
    it("validates targets and rotates candidates in round-robin order", () => {
        expect(() => new UpstreamPool([])).toThrow("at least one upstream URL");
        expect(() => new UpstreamPool(["not-a-url"])).toThrow("Invalid upstream URL");
        expect(() => new UpstreamPool(["ftp://example.com"])).toThrow("http:// or https://");
        expect(
            () =>
                new UpstreamPool([
                    { id: "dup", url: "http://a.local" },
                    { id: "dup", url: "http://b.local" },
                ])
        ).toThrow('Duplicate upstream ID: "dup"');

        const pool = new UpstreamPool([
            { id: "a", url: "http://a.local///" },
            { id: "b", url: "http://b.local" },
        ]);

        expect(pool.getById("a")?.url).toBe("http://a.local");
        expect(pool.getOrderedCandidates().map((e) => e.id)).toEqual(["a", "b"]);
        expect(pool.getOrderedCandidates().map((e) => e.id)).toEqual(["b", "a"]);
    });
});

describe("circuit-proxy Express app", () => {
    it("fails over on HTTP 5xx and copies upstream headers", async () => {
        const calledUrls: string[] = [];
        const fetchImpl: typeof fetch = async (input) => {
            const url = String(input);
            calledUrls.push(url);

            if (url.startsWith("http://u1.local")) {
                return new Response("down", { status: 503 });
            }

            return new Response(JSON.stringify({ ok: true, from: "u2" }), {
                status: 200,
                headers: {
                    "content-type": "application/json",
                    "x-backend": "u2",
                },
            });
        };

        const { app, pool } = createProxyApp({
            upstreams: [
                { id: "u1", url: "http://u1.local" },
                { id: "u2", url: "http://u2.local" },
            ],
            fetchImpl,
        });

        const res = await request(app).get("/proxy/api/items?limit=2");

        expect(res.status).toBe(200);
        expect(res.body).toEqual({ ok: true, from: "u2" });
        expect(res.headers["x-upstream-id"]).toBe("u2");
        expect(res.headers["x-failover-attempts"]).toBe("2");
        expect(res.headers["x-backend"]).toBe("u2");
        expect(calledUrls).toEqual([
            "http://u1.local/api/items?limit=2",
            "http://u2.local/api/items?limit=2",
        ]);
        expect(pool.getById("u1")?.breaker.getSnapshot().totalFailures).toBe(1);
        expect(pool.getById("u2")?.breaker.getSnapshot().totalSuccesses).toBe(1);
    });

    it("trips open on timeouts, rejects with 503, and recovers after cooldown", async () => {
        let now = 10_000;
        let mode: "timeout" | "ok" = "timeout";

        const fetchImpl: typeof fetch = async (_input, init) => {
            if (mode === "timeout") {
                return abortableHang(init?.signal);
            }
            return new Response(JSON.stringify({ recovered: true }), {
                status: 200,
                headers: { "content-type": "application/json" },
            });
        };

        const { app } = createProxyApp({
            upstreams: [{ id: "only", url: "http://slow.local" }],
            breaker: {
                failureThreshold: 2,
                recoveryTimeoutMs: 5_000,
                successThreshold: 1,
                now: () => now,
            },
            requestTimeoutMs: 50,
            fetchImpl,
        });

        const first = await request(app).get("/proxy/ping");
        expect(first.status).toBe(502);
        expect(first.body.failures[0].reason).toContain("timed out after 50ms");

        const second = await request(app).get("/proxy/ping");
        expect(second.status).toBe(502);

        const degradedHealth = await request(app).get("/health");
        expect(degradedHealth.status).toBe(503);
        expect(degradedHealth.body.status).toBe("degraded");
        expect(degradedHealth.body.pool.open).toBe(1);

        const blocked = await request(app).get("/proxy/ping");
        expect(blocked.status).toBe(503);
        expect(blocked.body.attempts).toBe(0);
        expect(blocked.body.error).toContain("All upstream circuits are open");

        // Advance past cooldown -> half_open probe succeeds and closes breaker.
        mode = "ok";
        now += 5_000;

        const recovered = await request(app).get("/proxy/ping");
        expect(recovered.status).toBe(200);
        expect(recovered.body).toEqual({ recovered: true });

        const healthyAgain = await request(app).get("/health");
        expect(healthyAgain.status).toBe(200);
        expect(healthyAgain.body.status).toBe("ok");
    });

    it("treats 4xx responses as healthy without failing over or tripping breakers", async () => {
        const fetchImpl: typeof fetch = async () =>
            new Response(JSON.stringify({ error: "missing" }), {
                status: 404,
                headers: { "content-type": "application/json" },
            });

        const { app, pool } = createProxyApp({
            upstreams: [
                { id: "u1", url: "http://u1.local" },
                { id: "u2", url: "http://u2.local" },
            ],
            fetchImpl,
        });

        const res = await request(app).get("/proxy/missing");
        expect(res.status).toBe(404);
        expect(res.body).toEqual({ error: "missing" });
        expect(res.headers["x-upstream-id"]).toBe("u1");
        expect(res.headers["x-failover-attempts"]).toBe("1");

        const snap = pool.getById("u1")?.breaker.getSnapshot();
        expect(snap?.state).toBe("closed");
        expect(snap?.totalSuccesses).toBe(1);
        expect(snap?.totalFailures).toBe(0);
    });

    it("forwards POST bodies past open breakers and supports status/admin reset endpoints", async () => {
        const fetchImpl: typeof fetch = async (input, init) => {
            const rawBody =
                init?.body instanceof Uint8Array
                    ? Buffer.from(init.body).toString("utf8")
                    : "";
            return new Response(
                JSON.stringify({
                    method: init?.method,
                    url: String(input),
                    received: JSON.parse(rawBody),
                }),
                {
                    status: 201,
                    headers: { "content-type": "application/json" },
                }
            );
        };

        const { app, pool } = createProxyApp({
            upstreams: [
                { id: "primary", url: "http://primary.local" },
                { id: "backup", url: "http://backup.local" },
            ],
            breaker: { failureThreshold: 1, recoveryTimeoutMs: 10_000 },
            fetchImpl,
        });

        pool.getById("primary")?.breaker.recordFailure("manual trip");

        const postRes = await request(app)
            .post("/proxy/orders")
            .send({ item: "keyboard" });

        expect(postRes.status).toBe(201);
        expect(postRes.headers["x-upstream-id"]).toBe("backup");
        expect(postRes.headers["x-failover-attempts"]).toBe("1");
        expect(postRes.body).toEqual({
            method: "POST",
            url: "http://backup.local/orders",
            received: { item: "keyboard" },
        });

        const statusRes = await request(app).get("/status");
        expect(statusRes.status).toBe(200);
        expect(statusRes.body.summary).toMatchObject({ open: 1, closed: 1 });

        const missingReset = await request(app).post("/admin/reset/unknown");
        expect(missingReset.status).toBe(404);

        const singleReset = await request(app).post("/admin/reset/primary");
        expect(singleReset.status).toBe(200);
        expect(singleReset.body.summary).toMatchObject({ open: 0, closed: 2 });

        pool.getById("primary")?.breaker.recordFailure("trip-1");
        pool.getById("backup")?.breaker.recordFailure("trip-2");

        const allReset = await request(app).post("/admin/reset");
        expect(allReset.status).toBe(200);
        expect(allReset.body.summary).toMatchObject({ open: 0, closed: 2 });
    });
});