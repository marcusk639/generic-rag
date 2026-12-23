import { beforeEach, describe, expect, it, vi } from "vitest";

const useAzureMonitor = vi.fn();
const sentryInit = vi.fn();
const span = {
  recordException: vi.fn(),
  setStatus: vi.fn(),
  end: vi.fn(),
};
const startSpan = vi.fn(() => span);

vi.mock("@azure/monitor-opentelemetry", () => ({
  useAzureMonitor: (...args: unknown[]) => useAzureMonitor(...args),
}));
vi.mock("@sentry/node", () => ({
  init: (...args: unknown[]) => sentryInit(...args),
  withScope: vi.fn(),
  captureException: vi.fn(),
}));
vi.mock("@opentelemetry/api", () => ({
  trace: { getTracer: () => ({ startSpan }) },
  SpanStatusCode: { ERROR: 2 },
}));

const CS =
  "InstrumentationKey=k;IngestionEndpoint=https://eastus2-3.in.applicationinsights.azure.com/";
const allowAll = { assertAllowed: vi.fn() };

describe("monitoring", () => {
  beforeEach(() => {
    vi.resetModules();
    useAzureMonitor.mockReset();
    sentryInit.mockReset();
    allowAll.assertAllowed.mockReset();
    span.recordException.mockReset();
    span.setStatus.mockReset();
    span.end.mockReset();
    startSpan.mockClear();
    delete process.env.APPLICATION_INSIGHTS_NO_STATSBEAT;
  });

  it("initMonitoring does not start Azure Monitor without a connection string", async () => {
    const { initMonitoring } = await import("./monitoring.js");
    initMonitoring(undefined, allowAll);
    initMonitoring({ sentryDsn: "https://k@o1.ingest.sentry.io/1" }, allowAll);
    expect(useAzureMonitor).not.toHaveBeenCalled();
    expect(sentryInit).toHaveBeenCalledOnce();
  });

  it("initMonitoring starts Azure Monitor with live metrics off and only http, postgreSql and azureSdk instrumentation", async () => {
    const { initMonitoring } = await import("./monitoring.js");
    initMonitoring({ appInsightsConnectionString: CS }, allowAll);
    expect(allowAll.assertAllowed).toHaveBeenCalledWith(
      "https://eastus2-3.in.applicationinsights.azure.com/",
    );
    expect(useAzureMonitor).toHaveBeenCalledOnce();
    expect(useAzureMonitor).toHaveBeenCalledWith({
      azureMonitorExporterOptions: { connectionString: CS },
      enableLiveMetrics: false,
      instrumentationOptions: {
        http: { enabled: true },
        postgreSql: { enabled: true },
        azureSdk: { enabled: true },
        mongoDb: { enabled: false },
        mySql: { enabled: false },
        redis: { enabled: false },
        redis4: { enabled: false },
        bunyan: { enabled: false },
        winston: { enabled: false },
      },
    });
    expect(sentryInit).not.toHaveBeenCalled();
  });

  it("initMonitoring refuses an ingestion host outside EGRESS_ALLOWED_HOSTS and starts nothing", async () => {
    const { initMonitoring } = await import("./monitoring.js");
    const denied = new Error("egress denied");
    const egress = {
      assertAllowed: vi.fn(() => {
        throw denied;
      }),
    };
    expect(() =>
      initMonitoring({ appInsightsConnectionString: CS }, egress),
    ).toThrow(denied);
    expect(useAzureMonitor).not.toHaveBeenCalled();
  });

  it("initMonitoring turns off the SDK's own usage telemetry before starting", async () => {
    const { initMonitoring, STATSBEAT_DISABLE_ENV } =
      await import("./monitoring.js");
    let seen: string | undefined;
    useAzureMonitor.mockImplementation(() => {
      seen = process.env[STATSBEAT_DISABLE_ENV];
    });
    initMonitoring({ appInsightsConnectionString: CS }, allowAll);
    expect(seen).toBe("true");
  });

  it("captureException records the error on a span when Azure Monitor is on", async () => {
    const { initMonitoring, captureException } =
      await import("./monitoring.js");
    initMonitoring({ appInsightsConnectionString: CS }, allowAll);
    const err = new Error("boom");
    captureException(err);
    expect(span.recordException).toHaveBeenCalledWith(err);
    expect(span.setStatus).toHaveBeenCalledWith(
      expect.objectContaining({ code: 2 }),
    );
    expect(span.end).toHaveBeenCalledOnce();
  });
});
