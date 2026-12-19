import {
    CircuitBreaker,
    CircuitBreakerOptions,
    CircuitSnapshot,
} from "./circuitBreaker";

export interface UpstreamConfig {
    id?: string;
    url: string;
    breaker?: CircuitBreakerOptions;
}

export type UpstreamInput = string | UpstreamConfig;

export interface UpstreamEntry {
    id: string;
    url: string;
    breaker: CircuitBreaker;
}

export interface UpstreamStatus {
    id: string;
    url: string;
    circuit: CircuitSnapshot;
}

export interface PoolSummary {
    total: number;
    closed: number;
    halfOpen: number;
    open: number;
    available: number;
}

function normalizeUpstreamUrl(rawUrl: string): string {
    const trimmed = rawUrl.trim();
    if (!trimmed) {
        throw new Error("Upstream URL cannot be empty.");
    }

    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        throw new Error(`Invalid upstream URL: "${rawUrl}"`);
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error(`Upstream URL must use http:// or https://: "${rawUrl}"`);
    }

    return trimmed.replace(/\/+$/, "");
}

export class UpstreamPool {
    private readonly entries: UpstreamEntry[];
    private nextIndex = 0;

    constructor(
        targets: UpstreamInput[],
        defaultBreakerOptions: CircuitBreakerOptions = {}
    ) {
        if (targets.length === 0) {
            throw new Error("UpstreamPool requires at least one upstream URL.");
        }

        const seenIds = new Set<string>();
        this.entries = targets.map((target, idx) => {
            const config: UpstreamConfig =
                typeof target === "string" ? { url: target } : target;
            const url = normalizeUpstreamUrl(config.url);
            const id = (config.id ?? `upstream-${idx + 1}`).trim();

            if (!id) {
                throw new Error(`Upstream ID at index ${idx} cannot be empty.`);
            }
            if (seenIds.has(id)) {
                throw new Error(`Duplicate upstream ID: "${id}"`);
            }
            seenIds.add(id);

            const breaker = new CircuitBreaker({
                ...defaultBreakerOptions,
                ...config.breaker,
            });

            return { id, url, breaker };
        });
    }

    get size(): number {
        return this.entries.length;
    }

    getById(id: string): UpstreamEntry | null {
        return this.entries.find((entry) => entry.id === id) ?? null;
    }

    /**
     * Returns all upstreams rotated in round-robin order so load balances
     * across healthy backends while failing over cleanly across the rest.
     */
    getOrderedCandidates(): UpstreamEntry[] {
        const count = this.entries.length;
        const start = this.nextIndex % count;
        this.nextIndex = (this.nextIndex + 1) % count;

        const ordered: UpstreamEntry[] = [];
        for (let i = 0; i < count; i++) {
            ordered.push(this.entries[(start + i) % count]);
        }
        return ordered;
    }

    getAvailableCount(): number {
        return this.entries.filter((entry) => entry.breaker.isAvailable()).length;
    }

    resetById(id: string): boolean {
        const entry = this.getById(id);
        if (!entry) return false;
        entry.breaker.reset();
        return true;
    }

    resetAll(): void {
        for (const entry of this.entries) {
            entry.breaker.reset();
        }
    }

    getStatuses(): UpstreamStatus[] {
        return this.entries.map((entry) => ({
            id: entry.id,
            url: entry.url,
            circuit: entry.breaker.getSnapshot(),
        }));
    }

    getSummary(): PoolSummary {
        let closed = 0;
        let halfOpen = 0;
        let open = 0;
        let available = 0;

        for (const entry of this.entries) {
            const state = entry.breaker.getState();
            if (state === "closed") closed += 1;
            else if (state === "half_open") halfOpen += 1;
            else open += 1;

            if (entry.breaker.isAvailable()) {
                available += 1;
            }
        }

        return {
            total: this.entries.length,
            closed,
            halfOpen,
            open,
            available,
        };
    }
}