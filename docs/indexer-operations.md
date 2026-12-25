# Indexer operations

The indexer keeps its event-hash deduplication window bounded with
`EVENT_DEDUP_RETENTION_DAYS`. A scheduled bounded prune removes only processed records older
than the configured window; the unique transaction/event and event-hash indexes remain intact for
the active window.

Poll cycles apply `INDEXER_POLL_JITTER_MS`/`INDEXER_POLL_JITTER_RATIO` and exponentially back off
after `INDEXER_EMPTY_BACKOFF_THRESHOLD` consecutive empty ranges, capped by
`INDEXER_MAX_EMPTY_BACKOFF_MS`. The effective interval and empty-run count are exported as
metrics.

Lag transitions are classified as normal, warning, critical, or pager using the three lag-tier
thresholds. `indexer_lag_alert_level` exposes the current tier and transition logs include the
time spent in the previous tier.

`test:performance` contains deterministic mocked RPC percentile/throughput guards for the core
RPC operations. Budgets are configurable with `RPC_BENCHMARK_ITERATIONS` and
`RPC_BENCHMARK_MAX_P95_MS`.
