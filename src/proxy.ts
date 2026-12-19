import express, { Express, Request, Response } from "express";
import { CircuitBreakerOptions } from "./circuitBreaker";
import { UpstreamInput, UpstreamPool } from "./upstreamPool";

export interface ProxyAppOptions {
    upstreams: UpstreamInput[];
    breaker?: CircuitBreakerOptions;
    requestTimeoutMs?: number;
    maxAttempts?: number;
    fetchImpl?: typeof fetch;
}

interface AttemptFailure {
    upstreamId: string;
    url: string;
    reason: string;
    status?: number;
}

const SKIPPED_REQUEST_HEADERS = new Set([
    "host",
    "connection",
    "content-length",
    "transfer-encoding",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "upgrade",
]);

const SKIPPED_RESPONSE_HEADERS = new Set([
    "connection",
    "content-length",
    "content-encoding",
    "transfer-encoding",
    "keep-alive",
]);

function buildForwardHeaders(req: Request): Headers {
    const headers = new Headers();

    for (const [key, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        if (SKIPPED_REQUEST_HEADERS.has(key.toLowerCase())) continue;

        if (Array.isArray(value)) {
            for (const item of value) {
                headers.append(key, item);
            }
        } else {
            headers.set(key, value);
        }
    }

    return headers;
}

function copyResponseHeaders(source: Headers, res: Response): void {
    source.forEach((value, key) => {
        if (SKIPPED_RESPONSE_HEADERS.has(key.toLowerCase())) return;
        res.setHeader(key, value);
    });
}

function getRequestBody(req: Request): BodyInit | undefined {
    if (req.method === "GET" || req.method === "HEAD") {
        return undefined;
    }

    if (Buffer.isBuffer(req.body) && req.body.length > 0) {
        return new Uint8Array(req.body);
    }

    if (typeof req.body === "string" && req.body.length > 0) {
        return req.body;
    }

    return undefined;
}

function formatErrorReason(err: unknown, timeoutMs: number): string {
    if (err instanceof Error) {
        if (err.name === "AbortError") {
            return `Upstream timed out after ${timeoutMs}ms`;
        }
        return err.message;
    }
    return String(err);
}

export function createProxyApp(options: ProxyAppOptions): {
    app: Express;
    pool: UpstreamPool;
} {
    const pool = new UpstreamPool(options.upstreams, options.breaker);
    const requestTimeoutMs = Math.max(50, Math.floor(options.requestTimeoutMs ?? 2_000));
    const attemptLimit = Math.max(
        1,
        Math.min(options.maxAttempts ?? pool.size, pool.size)
    );
    const fetchImpl = options.fetchImpl ?? fetch;

    const app = express();

    app.get("/health", (_req: Request, res: Response) => {
        const summary = pool.getSummary();
        const healthy = summary.available > 0;
        res.status(healthy ? 200 : 503).json({
            status: healthy ? "ok" : "degraded",
            pool: summary,
        });
    });

    app.get("/status", (_req: Request, res: Response) => {
        res.json({
            summary: pool.getSummary(),
            upstreams: pool.getStatuses(),
        });
    });

    app.post("/admin/reset", (_req: Request, res: Response) => {
        pool.resetAll();
        res.json({
            message: "All circuit breakers reset.",
            summary: pool.getSummary(),
        });
    });

    app.post("/admin/reset/:id", (req: Request, res: Response) => {
        const rawId = req.params.id;
        const id = Array.isArray(rawId) ? rawId[0] : rawId;
        if (!id || !pool.resetById(id)) {
            res.status(404).json({ error: `Upstream "${id ?? ""}" not found.` });
            return;
        }

        res.json({
            message: `Circuit breaker reset for "${id}".`,
            upstream: pool.getStatuses().find((entry) => entry.id === id),
            summary: pool.getSummary(),
        });
    });

    app.use(
        "/proxy",
        express.raw({ type: "*/*", limit: "1mb" }),
        async (req: Request, res: Response) => {
            const candidates = pool.getOrderedCandidates();
            const targetPath = req.url || "/";
            const forwardHeaders = buildForwardHeaders(req);
            const body = getRequestBody(req);
            const failures: AttemptFailure[] = [];

            let attempts = 0;

            for (const candidate of candidates) {
                if (attempts >= attemptLimit) break;

                if (!candidate.breaker.tryAcquire()) {
                    continue;
                }

                attempts += 1;
                const targetUrl = `${candidate.url}${targetPath}`;
                const controller = new AbortController();
                const timer = setTimeout(() => controller.abort(), requestTimeoutMs);

                try {
                    const upstreamRes = await fetchImpl(targetUrl, {
                        method: req.method,
                        headers: forwardHeaders,
                        body,
                        redirect: "manual",
                        signal: controller.signal,
                    });

                    // 5xx signals an unhealthy upstream; 2xx-4xx means the server responded normally.
                    if (upstreamRes.status >= 500) {
                        const reason = `HTTP ${upstreamRes.status}`;
                        candidate.breaker.recordFailure(reason);
                        failures.push({
                            upstreamId: candidate.id,
                            url: candidate.url,
                            reason,
                            status: upstreamRes.status,
                        });
                        continue;
                    }

                    const payload = Buffer.from(await upstreamRes.arrayBuffer());
                    candidate.breaker.recordSuccess();

                    copyResponseHeaders(upstreamRes.headers, res);
                    res.setHeader("X-Upstream-Id", candidate.id);
                    res.setHeader("X-Failover-Attempts", String(attempts));
                    res.status(upstreamRes.status).send(payload);
                    return;
                } catch (err) {
                    const reason = formatErrorReason(err, requestTimeoutMs);
                    candidate.breaker.recordFailure(reason);
                    failures.push({
                        upstreamId: candidate.id,
                        url: candidate.url,
                        reason,
                    });
                } finally {
                    clearTimeout(timer);
                }
            }

            const allCircuitsOpen = attempts === 0;
            res.status(allCircuitsOpen ? 503 : 502).json({
                error: allCircuitsOpen
                    ? "All upstream circuits are open or unavailable."
                    : "All attempted upstreams failed.",
                attempts,
                failures,
                pool: pool.getSummary(),
            });
        }
    );

    return { app, pool };
}