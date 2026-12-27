import { collectDefaultMetrics, Counter, Gauge, Histogram, register } from 'prom-client';

collectDefaultMetrics();

const buckets = [1, 2, 5, 10, 20, 50, 100, 250, 500, 1000, 2500, 5000, 10_000, 30_000];
export const metrics = {
  requests: new Counter({ name: 'gateway_requests_total', help: 'Requests by status and provider', labelNames: ['status', 'provider', 'cache'] }),
  latency: new Histogram({ name: 'gateway_latency_ms', help: 'Total latency', buckets }),
  overhead: new Histogram({ name: 'gateway_overhead_ms', help: 'Latency minus provider and embedding time', buckets }),
  attempts: new Counter({ name: 'gateway_provider_attempts_total', help: 'Provider calls by outcome', labelNames: ['provider', 'outcome'] }),
  inFlight: new Gauge({ name: 'gateway_in_flight', help: 'Requests being served' }),
  loopLag: new Gauge({ name: 'gateway_loop_lag_ms', help: 'Usual wait per turn of the event loop. New requests are refused above MAX_LOOP_LAG_MS' }),
  spoolDepth: new Gauge({ name: 'gateway_usage_spool_depth', help: 'Usage events waiting on disk' }),
  shadow: new Counter({ name: 'gateway_shadow_total', help: 'Copies of requests for shadow tests, by outcome and reason', labelNames: ['outcome', 'reason'] }),
  tracesDropped: new Counter({ name: 'gateway_traces_dropped_total', help: 'Trace events dropped because Kafka was unavailable' }),
  configLag: new Gauge({ name: 'gateway_config_connected', help: '1 while the config topics are being followed' }),
};
export { register };
