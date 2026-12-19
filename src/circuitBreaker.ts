export type CircuitState = "closed" | "open" | "half_open";

export interface CircuitBreakerOptions {
    failureThreshold?: number;
    recoveryTimeoutMs?: number;
    successThreshold?: number;
    now?: () => number;
}

export interface CircuitSnapshot {
    state: CircuitState;
    consecutiveFailures: number;
    consecutiveSuccesses: number;
    failureThreshold: number;
    successThreshold: number;
    recoveryTimeoutMs: number;
    totalSuccesses: number;
    totalFailures: number;
    totalRejected: number;
    halfOpenInFlight: boolean;
    openedAt: string | null;
    nextAttemptAt: string | null;
    retryAfterMs: number;
    lastFailureReason: string | null;
    lastFailureAt: string | null;
}

export class CircuitBreaker {
    private readonly failureThreshold: number;
    private readonly recoveryTimeoutMs: number;
    private readonly successThreshold: number;
    private readonly nowFn: () => number;

    private state: CircuitState = "closed";
    private consecutiveFailures = 0;
    private consecutiveSuccesses = 0;
    private totalSuccesses = 0;
    private totalFailures = 0;
    private totalRejected = 0;
    private halfOpenInFlight = false;
    private openedAt: number | null = null;
    private nextAttemptAt: number | null = null;
    private lastFailureReason: string | null = null;
    private lastFailureAt: number | null = null;

    constructor(options: CircuitBreakerOptions = {}) {
        this.failureThreshold = Math.max(1, Math.floor(options.failureThreshold ?? 3));
        this.recoveryTimeoutMs = Math.max(0, Math.floor(options.recoveryTimeoutMs ?? 10_000));
        this.successThreshold = Math.max(1, Math.floor(options.successThreshold ?? 1));
        this.nowFn = options.now ?? (() => Date.now());
    }

    private refreshState(now: number): void {
        if (
            this.state === "open" &&
            this.nextAttemptAt !== null &&
            now >= this.nextAttemptAt
        ) {
            this.state = "half_open";
            this.consecutiveSuccesses = 0;
            this.halfOpenInFlight = false;
        }
    }

    private tripOpen(now: number): void {
        this.state = "open";
        this.openedAt = now;
        this.nextAttemptAt = now + this.recoveryTimeoutMs;
        this.consecutiveSuccesses = 0;
        this.halfOpenInFlight = false;
    }

    getState(): CircuitState {
        this.refreshState(this.nowFn());
        return this.state;
    }

    isAvailable(): boolean {
        const now = this.nowFn();
        this.refreshState(now);

        if (this.state === "closed") return true;
        if (this.state === "half_open") return !this.halfOpenInFlight;
        return false;
    }

    tryAcquire(): boolean {
        const now = this.nowFn();
        this.refreshState(now);

        if (this.state === "closed") {
            return true;
        }

        if (this.state === "half_open" && !this.halfOpenInFlight) {
            this.halfOpenInFlight = true;
            return true;
        }

        this.totalRejected += 1;
        return false;
    }

    releaseProbe(): void {
        if (this.state === "half_open") {
            this.halfOpenInFlight = false;
        }
    }

    recordSuccess(): void {
        const now = this.nowFn();
        this.refreshState(now);
        this.totalSuccesses += 1;
        this.halfOpenInFlight = false;

        if (this.state === "closed") {
            this.consecutiveFailures = 0;
            return;
        }

        if (this.state === "half_open") {
            this.consecutiveSuccesses += 1;
            if (this.consecutiveSuccesses >= this.successThreshold) {
                this.state = "closed";
                this.consecutiveFailures = 0;
                this.consecutiveSuccesses = 0;
                this.openedAt = null;
                this.nextAttemptAt = null;
            }
        }
    }

    recordFailure(reason = "Upstream request failed"): void {
        const now = this.nowFn();
        this.refreshState(now);
        this.totalFailures += 1;
        this.lastFailureReason = reason;
        this.lastFailureAt = now;
        this.halfOpenInFlight = false;

        if (this.state === "half_open") {
            this.tripOpen(now);
            return;
        }

        if (this.state === "closed") {
            this.consecutiveFailures += 1;
            if (this.consecutiveFailures >= this.failureThreshold) {
                this.tripOpen(now);
            }
        }
    }

    reset(): void {
        this.state = "closed";
        this.consecutiveFailures = 0;
        this.consecutiveSuccesses = 0;
        this.halfOpenInFlight = false;
        this.openedAt = null;
        this.nextAttemptAt = null;
        this.lastFailureReason = null;
        this.lastFailureAt = null;
    }

    getSnapshot(): CircuitSnapshot {
        const now = this.nowFn();
        this.refreshState(now);

        const retryAfterMs =
            this.state === "open" && this.nextAttemptAt !== null
                ? Math.max(0, this.nextAttemptAt - now)
                : 0;

        return {
            state: this.state,
            consecutiveFailures: this.consecutiveFailures,
            consecutiveSuccesses: this.consecutiveSuccesses,
            failureThreshold: this.failureThreshold,
            successThreshold: this.successThreshold,
            recoveryTimeoutMs: this.recoveryTimeoutMs,
            totalSuccesses: this.totalSuccesses,
            totalFailures: this.totalFailures,
            totalRejected: this.totalRejected,
            halfOpenInFlight: this.halfOpenInFlight,
            openedAt: this.openedAt !== null ? new Date(this.openedAt).toISOString() : null,
            nextAttemptAt:
                this.nextAttemptAt !== null ? new Date(this.nextAttemptAt).toISOString() : null,
            retryAfterMs,
            lastFailureReason: this.lastFailureReason,
            lastFailureAt:
                this.lastFailureAt !== null ? new Date(this.lastFailureAt).toISOString() : null,
        };
    }
}