/**
 * The Gradem8 grading engine.
 *
 * This module is the only supported way to turn a submission into a score. It exists
 * so the security-relevant ordering cannot be dropped by accident in a route handler:
 *
 *   validate rubric (server) -> detect injection -> neutralize -> build layered prompt
 *   -> call model -> parse JSON -> validate, clamp and recompute totals (server)
 *
 * Everything a caller receives is either a server-validated result or an error. Raw
 * model output never escapes this module.
 */

import {
  GRADING_ENGINE_VERSION,
  buildGradingMessages,
  createNonce,
  detectInjectionSignals,
  neutralizeUntrustedText,
} from "./prompt";
import { type Rubric } from "./rubric";
import { DEMO_MODEL_VERSION, buildDemoGradingOutput } from "./demo";
import { extractJsonPayload, validateGradingOutput, type ValidatedGradingResult } from "./validate";

export const GRADING_MODEL_PATTERN = /^[a-zA-Z0-9._/:+-]+$/;
export const DEFAULT_GRADING_MODEL = "meta-llama/Llama-3.1-8B-Instruct";
export const UPSTREAM_TIMEOUT_MS = 45_000;
export const MAX_OUTPUT_TOKENS = 1800;
export const MAX_MODEL_RETRIES = 2;
export const MODEL_RETRY_BASE_DELAY_MS = 250;
export const MODEL_RETRY_MAX_DELAY_MS = 4_000;

const UPSTREAM_URL = "https://router.huggingface.co/v1/chat/completions";
const MODEL_ALIASES: Record<string, string> = {
  "meta-llama/Meta-Llama-3.1-8B-Instruct": "meta-llama/Llama-3.1-8B-Instruct",
};

export type TokenUsage = { prompt_tokens: number; completion_tokens: number };

export type EngineSuccess = { ok: true; result: ValidatedGradingResult; usage?: TokenUsage; mode: "model" | "demo" };
export type EngineFailure = { ok: false; status: number; code: string; error: string; details?: Record<string, unknown> };

export type EngineInput = {
  submissionText: string;
  rubric: Rubric;
  model?: string;
  token?: string;
  rubricWarnings?: string[];
  clientSubmissionIdIgnored?: boolean;
};

export function normalizeModel(model: string | undefined): string {
  const candidate = (model || DEFAULT_GRADING_MODEL).trim();
  return MODEL_ALIASES[candidate] || candidate;
}

/** Submission identity is server assigned. A request can never choose its own id. */
export function createSubmissionId(): string {
  const cryptoApi = globalThis.crypto as Crypto | undefined;
  const token = cryptoApi?.randomUUID
    ? cryptoApi.randomUUID().replace(/-/g, "").slice(0, 16)
    : Math.random().toString(16).slice(2, 18);
  return `sub_${token}`;
}

function readUsage(payload: unknown): TokenUsage | undefined {
  const usage = (payload as { usage?: Record<string, unknown> } | null)?.usage;
  if (!usage || typeof usage !== "object") return undefined;
  const prompt = Number(usage.prompt_tokens ?? usage.promptTokens);
  const completion = Number(usage.completion_tokens ?? usage.completionTokens);
  if (!Number.isFinite(prompt) || !Number.isFinite(completion)) return undefined;
  return { prompt_tokens: prompt, completion_tokens: completion };
}

/** Never let an upstream message carry a credential back to a client or a log. */
function redact(text: string): string {
  return text.replace(/\b(?:hf_|sk-|Bearer\s+)[A-Za-z0-9_\-.]+/gi, "[redacted]").replace(/\s+/g, " ").trim().slice(0, 200);
}

/**
 * An invalid token, an unaccepted model licence, exhausted credits and a genuine provider outage
 * are four different jobs for whoever is on call, so they get four different codes. Collapsing them
 * into one "the model could not complete this submission" is what turns a five-minute configuration
 * fix into an opaque outage: the operator cannot tell which of them is happening.
 *
 * `configuration: true` marks the failures that no retry will clear; eval/run.mjs preflights on it
 * rather than issuing 156 identical requests.
 */
export function mapUpstreamFailure(status: number, body: string, model: string) {
  const upstream = redact(body);
  const details = (extra: Record<string, unknown> = {}) => ({ upstreamStatus: status, ...(upstream ? { upstreamMessage: upstream } : {}), ...extra });

  if (status === 401) {
    return {
      code: "MODEL_AUTH_FAILED",
      error:
        "Hugging Face rejected the credentials. Set HUGGINGFACE_API_TOKEN to a valid token with inference access " +
        "(https://huggingface.co/settings/tokens) and redeploy. Tokens are per-account, so a token revoked or " +
        "rotated on the account will fail this way.",
      details: details({ configuration: true }),
    };
  }
  if (status === 403) {
    return {
      code: "MODEL_ACCESS_DENIED",
      error:
        `The token is valid but not allowed to use "${model}". Gated models, including every meta-llama repository, ` +
        "require accepting the licence on the model page with the same account that owns the token, and a " +
        "fine-grained token must carry the inference permission.",
      details: details({ configuration: true, model }),
    };
  }
  if (status === 402) {
    return {
      code: "MODEL_QUOTA_EXHAUSTED",
      error: "The Hugging Face account is out of inference credits. Add credits or upgrade the account, then retry.",
      details: details({ configuration: true }),
    };
  }
  if (status === 404) {
    return {
      code: "MODEL_NOT_FOUND",
      error: `No inference provider serves "${model}". Check the model id, or pick one listed as available on its model page.`,
      details: details({ configuration: true, model }),
    };
  }
  if (status === 429) {
    return { code: "MODEL_RATE_LIMITED", error: "The grading model is rate limited. Try again shortly.", details: details() };
  }
  return { code: "MODEL_FAILED", error: "The grading model could not complete this submission.", details: details() };
}

function isRetryableFailure(failure: EngineFailure): boolean {
  const upstreamStatus = Number(failure.details?.upstreamStatus);
  return (
    [429, 502, 503, 504].includes(upstreamStatus) ||
    failure.code === "MODEL_TIMEOUT" ||
    failure.code === "MODEL_UNAVAILABLE" ||
    failure.code === "EMPTY_MODEL_OUTPUT"
  );
}

export function modelRetryDelay(retryNumber: number, random = Math.random()): number {
  const exponential = Math.min(MODEL_RETRY_MAX_DELAY_MS, MODEL_RETRY_BASE_DELAY_MS * 2 ** Math.max(0, retryNumber - 1));
  const jitter = Math.floor(Math.max(0, Math.min(1, random)) * MODEL_RETRY_BASE_DELAY_MS);
  return exponential + jitter;
}

function waitForRetry(delayMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

async function callModelOnce(
  messages: ReturnType<typeof buildGradingMessages>,
  model: string,
  token: string
): Promise<{ ok: true; output: string; usage?: TokenUsage; finishReason?: string } | EngineFailure> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);

  try {
    const response = await fetch(UPSTREAM_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      // Provider JSON mode (response_format: json_object) was tried here and reverted: a six-essay
      // A/B against the router looked decisive (0/6 vs 5/6 parsing as emitted), but in production it
      // took the success rate from 10/12 down to 5/10, because the router can route a JSON-mode
      // request to a different provider. Re-test with a much larger sample before trying it again.
      body: JSON.stringify({ model, messages, max_tokens: MAX_OUTPUT_TOKENS, temperature: 0.1 }),
      cache: "no-store",
      signal: controller.signal,
    });

    if (!response.ok) {
      const mapped = mapUpstreamFailure(response.status, await response.text().catch(() => ""), model);
      return { ok: false, status: 502, code: mapped.code, error: mapped.error, details: mapped.details };
    }

    const payload = await response.json().catch(() => null);
    const choice = (payload as { choices?: Array<{ message?: { content?: string }; finish_reason?: string }> } | null)?.choices?.[0];
    const output = choice?.message?.content;
    if (!output) {
      return { ok: false, status: 502, code: "EMPTY_MODEL_OUTPUT", error: "The grading model returned no report." };
    }

    return { ok: true, output, usage: readUsage(payload), finishReason: choice?.finish_reason };
  } catch (error) {
    const aborted = error instanceof Error && error.name === "AbortError";
    return {
      ok: false,
      status: 502,
      code: aborted ? "MODEL_TIMEOUT" : "MODEL_UNAVAILABLE",
      error: aborted ? "The grading model timed out. Try again." : "The grading model is unavailable. Try again.",
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function callModel(
  messages: ReturnType<typeof buildGradingMessages>,
  model: string,
  token: string
): Promise<{ ok: true; output: string; usage?: TokenUsage; finishReason?: string } | EngineFailure> {
  let retries = 0;

  while (true) {
    const outcome = await callModelOnce(messages, model, token);
    if (outcome.ok || !isRetryableFailure(outcome) || retries >= MAX_MODEL_RETRIES) return outcome;

    retries += 1;
    await waitForRetry(modelRetryDelay(retries));
  }
}

export async function runGradingEngine(input: EngineInput): Promise<EngineSuccess | EngineFailure> {
  const { submissionText, rubric, token, rubricWarnings = [], clientSubmissionIdIgnored = false } = input;
  const model = normalizeModel(input.model);
  const submissionId = createSubmissionId();

  // Recorded as review signals. They never give the submission any authority.
  const injectionSignals = detectInjectionSignals(submissionText);
  const nonce = createNonce();
  const neutralized = neutralizeUntrustedText(submissionText, nonce);

  let rawOutput: string;
  let usage: TokenUsage | undefined;
  let finishReason: string | undefined;
  const mode: "model" | "demo" = token ? "model" : "demo";

  if (token) {
    const messages = buildGradingMessages({ rubric, submissionText: neutralized.text, submissionId, nonce });
    const upstream = await callModel(messages, model, token);
    if (upstream.ok === false) return upstream;
    rawOutput = upstream.output;
    usage = upstream.usage;
    finishReason = upstream.finishReason;
  } else {
    rawOutput = buildDemoGradingOutput(rubric, neutralized.text);
  }

  let parsed: unknown;
  let jsonRepairs: string[] = [];
  try {
    const payload = extractJsonPayload(rawOutput);
    parsed = payload.value;
    jsonRepairs = payload.repairs;
  } catch {
    // Structural facts only, never model or submission text: enough to tell a truncated response
    // ("length") from a syntax defect, which is the difference between raising max_tokens and
    // changing the parser. Without these an operator is left guessing at an opaque 502.
    return {
      ok: false,
      status: 502,
      code: "INVALID_MODEL_OUTPUT",
      error: "The grading model returned output that is not valid JSON.",
      details: {
        finishReason: finishReason ?? null,
        completionTokens: usage?.completion_tokens ?? null,
        promptTokens: usage?.prompt_tokens ?? null,
        outputLength: rawOutput.length,
        hasOpenBrace: rawOutput.includes("{"),
        endsWithBrace: rawOutput.trimEnd().endsWith("}"),
        maxOutputTokens: MAX_OUTPUT_TOKENS,
        // Opt-in only. Model output quotes the submission, so an excerpt is student data and must
        // never be on by default. Set GRADING_DEBUG_PARSE=1 to diagnose a parse failure, then unset it.
        ...(process.env.GRADING_DEBUG_PARSE?.trim() === "1"
          ? {
              parseError: (() => {
                try {
                  JSON.parse(rawOutput.trim());
                  return null;
                } catch (error) {
                  return String(error instanceof Error ? error.message : error).slice(0, 300);
                }
              })(),
              head: rawOutput.slice(0, 3000),
              tail: rawOutput.slice(-300),
            }
          : {}),
      },
    };
  }

  const outcome = validateGradingOutput({
    raw: parsed,
    rubric,
    submissionId,
    modelVersion: mode === "model" ? `hf-router:${model}@${GRADING_ENGINE_VERSION}` : `demo:${DEMO_MODEL_VERSION}`,
    injectionSignals,
    neutralizations: neutralized.neutralized,
    rubricWarnings,
    clientSubmissionIdIgnored,
    jsonRepairs,
  });

  if (!outcome.ok) {
    return { ok: false, status: 502, code: outcome.code, error: outcome.error, details: outcome.details };
  }

  return { ok: true, result: outcome.result, usage, mode };
}
