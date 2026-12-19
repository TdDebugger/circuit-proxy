import { createProxyApp } from "./proxy";

const PORT = Number(process.env.PORT ?? 6000);
const rawUpstreams =
    process.env.UPSTREAMS ?? "http://127.0.0.1:6001,http://127.0.0.1:6002";

const upstreams = rawUpstreams
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);

const failureThreshold = Number(process.env.FAILURE_THRESHOLD ?? 3);
const recoveryTimeoutMs = Number(process.env.RECOVERY_TIMEOUT_MS ?? 10_000);
const requestTimeoutMs = Number(process.env.REQUEST_TIMEOUT_MS ?? 2_000);

const { app } = createProxyApp({
    upstreams,
    breaker: {
        failureThreshold,
        recoveryTimeoutMs,
    },
    requestTimeoutMs,
});

app.listen(PORT, () => {
    console.log(`circuit-proxy listening on http://localhost:${PORT}`);
    console.log(`Upstreams: ${upstreams.join(", ")}`);
    console.log(`Status endpoint: http://localhost:${PORT}/status`);
});