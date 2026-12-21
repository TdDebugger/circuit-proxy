⚡ circuit-proxy

A fault-tolerant reverse proxy with built-in circuit breaking, automatic failover to healthy upstreams, and half-open health probing for self-healing traffic routing.
I built circuit-proxy to prevent cascading failures across distributed backend services. By monitoring upstream response health in real time, it isolates degraded nodes, seamlessly reroutes traffic to healthy instances, and automatically recovers once failing upstreams stabilize.

✨ Key Features

• Built-In Circuit Breaker: Tracks consecutive failures and error rate thresholds per upstream target, tripping to an OPEN state to fail fast rather than hanging client connections.
• Automatic Failover Routing: Immediately redistributes incoming requests across remaining healthy upstreams whenever a primary node degrades or becomes unreachable.
• Half-Open Health Probing: Periodically sends controlled probe traffic after a cooldown window (HALF-OPEN state) to verify upstream recovery before restoring full load.
• Self-Healing Traffic Recovery: Automatically transitions recovered upstreams back to CLOSED once probe requests succeed, requiring zero manual intervention.
• Configurable Load Balancing: Supports clean request distribution strategies (e.g., Round Robin, Least Connections) across upstream pools.
• Observability & State Metrics: Exposes structured logs and health status endpoints to inspect current circuit states (CLOSED, OPEN, HALF-OPEN) and upstream latency.

🔄 Circuit Breaker State Machine

Show Code
Download diagram SVG

🛠️ Tech Stack

(Update these to match your exact implementation)
• Language: Go / Rust / Node.js / Python
• Networking / HTTP: Standard net/http / httputil.ReverseProxy / Tokio / Fastify
• Configuration: YAML / JSON / Environment Variables
• Containerization: Docker & Docker Compose

🚀 Getting Started


1. Clone the Repository

bash
git clone https://github.com/your-username/circuit-proxy.git
cd circuit-proxy
Use code with caution.

2. Configure Upstreams & Thresholds

Create or edit config.yaml to define your backend pool and circuit breaker rules:
yaml
server:
  port: 8080
  timeout_ms: 3000

circuit_breaker:
  failure_threshold: 5        # Consecutive failures before tripping OPEN
  cooldown_seconds: 15        # Time to wait before entering HALF-OPEN
  half_open_max_probes: 3     # Successful probes required to close circuit

upstreams:
  - url: "http://localhost:9001"
    weight: 1
  - url: "http://localhost:9002"
    weight: 1
  - url: "http://localhost:9003"
    weight: 1
Use code with caution.

3. Build & Run

bash
# Example for Go
go run ./cmd/proxy --config config.yaml

# Example for Docker
docker build -t circuit-proxy .
docker run -p 8080:8080 -v $(pwd)/config.yaml:/app/config.yaml circuit-proxy
Use code with caution.

📡 Admin & Health Endpoints


Method	Endpoint	Description
GET
	/_proxy/health	Check overall proxy liveness status
GET
	/_proxy/status	Inspect real-time circuit states (CLOSED, OPEN, HALF-OPEN) and failure counts per upstream
POST
	/_proxy/reset	Manually reset all circuit breakers to CLOSED

📡 Admin & Health EndpointsExport to Sheets

🧪 Simulating Failover Locally

1. Start two or three local backend servers on ports 9001, 9002, and 9003.
2. Launch circuit-proxy on port 8080.
3. Send traffic to http://localhost:8080 and terminate one upstream server—watch the circuit trip to OPEN and traffic automatically route to the remaining healthy nodes.
4. Restart the stopped server and observe the proxy probe it in HALF-OPEN before restoring normal routing.

📄 License

Distributed under the MIT License. See LICENSE for more information.
