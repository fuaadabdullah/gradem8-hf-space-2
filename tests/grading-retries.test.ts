import { afterEach, describe, expect, it, vi } from "vitest";
import { runGradingEngine, modelRetryDelay, MAX_MODEL_RETRIES } from "../lib/grading/engine";
import { parseRubricText } from "../lib/grading/rubric";
import { buildDemoGradingOutput } from "../lib/grading/demo";

const { rubric } = parseRubricText("Test rubric", "Thesis - 4 points");
const essay = "A clear thesis supported by evidence.";

function modelResponse(status: number, content: string) {
  return new Response(status === 200 ? JSON.stringify({ choices: [{ message: { content } }] }) : "provider failure", {
    status,
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("grading model retries", () => {
  it("uses exponential backoff with bounded jitter", () => {
    expect(modelRetryDelay(1, 0)).toBe(250);
    expect(modelRetryDelay(2, 1)).toBe(750);
    expect(modelRetryDelay(20, 1)).toBe(4_250);
  });

  it.each([429, 502, 503, 504])("retries transient upstream status %i up to success", async (status) => {
    vi.useFakeTimers();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(modelResponse(status, ""))
      .mockResolvedValueOnce(modelResponse(200, buildDemoGradingOutput(rubric, essay)));
    vi.stubGlobal("fetch", fetchMock);

    const pending = runGradingEngine({ submissionText: essay, rubric, token: "test-token" });
    await vi.runAllTimersAsync();
    const outcome = await pending;

    expect(outcome.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("stops after two retries when the provider remains transiently unavailable", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockResolvedValue(modelResponse(503, ""));
    vi.stubGlobal("fetch", fetchMock);

    const pending = runGradingEngine({ submissionText: essay, rubric, token: "test-token" });
    await vi.runAllTimersAsync();
    const outcome = await pending;

    expect(outcome).toMatchObject({ ok: false, code: "MODEL_FAILED" });
    expect(fetchMock).toHaveBeenCalledTimes(MAX_MODEL_RETRIES + 1);
  });

  it.each([401, 403, 404])("does not retry configuration status %i", async (status) => {
    const fetchMock = vi.fn().mockResolvedValue(modelResponse(status, ""));
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await runGradingEngine({ submissionText: essay, rubric, token: "test-token" });

    expect(outcome.ok).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not retry invalid model output", async () => {
    const fetchMock = vi.fn().mockResolvedValue(modelResponse(200, "not JSON"));
    vi.stubGlobal("fetch", fetchMock);

    const outcome = await runGradingEngine({ submissionText: essay, rubric, token: "test-token" });

    expect(outcome).toMatchObject({ ok: false, code: "INVALID_MODEL_OUTPUT" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each(["network error", "timeout"]) ("retries %s failures", async (kind) => {
    vi.useFakeTimers();
    const error = kind === "timeout" ? Object.assign(new Error("aborted"), { name: "AbortError" }) : new TypeError("offline");
    const fetchMock = vi.fn().mockRejectedValue(error);
    vi.stubGlobal("fetch", fetchMock);

    const pending = runGradingEngine({ submissionText: essay, rubric, token: "test-token" });
    await vi.runAllTimersAsync();
    const outcome = await pending;

    expect(outcome).toMatchObject({ ok: false, code: kind === "timeout" ? "MODEL_TIMEOUT" : "MODEL_UNAVAILABLE" });
    expect(fetchMock).toHaveBeenCalledTimes(MAX_MODEL_RETRIES + 1);
  });
});
