/**
 * OpenTelemetry tracing. Enabled only when OTEL_EXPORTER_OTLP_ENDPOINT is set.
 * A scrubbing span processor removes attributes that could identify a caller (IP, UA, headers, peer address)
 * before spans are exported.
 */
import type { SpanProcessor } from '@opentelemetry/sdk-trace-base';

const FORBIDDEN_ATTR = /(client\.address|client_ip|net\.peer|network\.peer|user_agent|user-agent|http\.request\.header|http\.response\.header|enduser|db\.statement|db\.query\.text)/i;

export interface Tracing {
  shutdown(): Promise<void>;
}

export async function initTracing(opts: { service: string; version: string; endpoint?: string | undefined }): Promise<Tracing> {
  if (!opts.endpoint) return { shutdown: async () => {} };

  const [{ NodeSDK }, { BatchSpanProcessor }, { OTLPTraceExporter }, { getNodeAutoInstrumentations }] = await Promise.all([
    import('@opentelemetry/sdk-node'),
    import('@opentelemetry/sdk-trace-base'),
    import('@opentelemetry/exporter-trace-otlp-http'),
    import('@opentelemetry/auto-instrumentations-node'),
  ]);

  const exporter = new OTLPTraceExporter({ url: `${opts.endpoint.replace(/\/$/, '')}/v1/traces` });
  const batch = new BatchSpanProcessor(exporter);
  const scrubbing: SpanProcessor = {
    onStart: (span, ctx) => batch.onStart(span, ctx),
    onEnd: (span) => {
      const attrs = span.attributes as Record<string, unknown>;
      for (const k of Object.keys(attrs)) if (FORBIDDEN_ATTR.test(k)) delete attrs[k];
      batch.onEnd(span);
    },
    forceFlush: () => batch.forceFlush(),
    shutdown: () => batch.shutdown(),
  };

  const sdk = new NodeSDK({
    serviceName: opts.service,
    spanProcessors: [scrubbing],
    instrumentations: [
      getNodeAutoInstrumentations({
        '@opentelemetry/instrumentation-fs': { enabled: false },
        '@opentelemetry/instrumentation-dns': { enabled: false },
        '@opentelemetry/instrumentation-net': { enabled: false },
        '@opentelemetry/instrumentation-pg': { enhancedDatabaseReporting: false },
      }),
    ],
  });
  sdk.start();
  return { shutdown: () => sdk.shutdown() };
}

export { FORBIDDEN_ATTR };
