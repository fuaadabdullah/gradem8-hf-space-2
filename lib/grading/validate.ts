/**
 * Server-side validation of grading output.
 *
 * The model is never trusted. This module is the only place that produces the
 * canonical grading result:
 *
 *   - criterion results are matched back to the server rubric (by id, then name,
 *     with a recorded positional fallback) and unknown criteria are dropped
 *   - every score is coerced to a number and clamped to the rubric maximum; the
 *     model's own max_score values are ignored
 *   - total_score and max_score are recomputed from the clamped scores, so the
 *     model's arithmetic is never propagated downstream
 *   - a grading that misses a rubric criterion fails closed instead of producing
 *     a misleading total
 *   - submission_id and model_version are always server values
 *   - all model text is sanitized (control characters, invisible characters,
 *     prompt sentinels, length caps) before it leaves the process
 */

import {
  createCriterionIndex,
  normalizeCriterionKey,
  round2,
  type Rubric,
  type RubricCriterion,
} from "./rubric";
import { type InjectionSignal } from "./prompt";

export const MAX_REASONING_CHARS = 1200;
export const MAX_FEEDBACK_CHARS = 600;
export const MAX_OVERALL_FEEDBACK_CHARS = 4000;
export const MAX_EVIDENCE_ITEMS = 4;
export const MAX_EVIDENCE_CHARS = 300;
export const MAX_LIST_ITEMS = 5;
export const MAX_LIST_ITEM_CHARS = 300;
export const INJECTION_CONFIDENCE_CAP = 0.5;

export type ValidatedCriterionResult = {
  criterion: string;
  criterion_id: string;
  score: number;
  max_score: number;
  reasoning: string;
  evidence: string[];
  feedback: string;
};

export type IntegrityReport = {
  engine_version: string;
  totals_source: "server";
  /** True when the request tried to supply its own submission_id and the server ignored it. */
  client_submission_id_ignored: boolean;
  model_reported_total: number | null;
  model_reported_max_score: number | null;
  arithmetic_corrected: boolean;
  score_adjustments: Array<{ criterion_id: string; reported: number | null; applied: number; reason: string }>;
  unmatched_criteria: string[];
  missing_criteria: string[];
  duplicate_criteria: string[];
  positional_fallback: boolean;
  confidence_clamped: boolean;
  confidence_capped: boolean;
  output_sanitized: boolean;
  /** Defects repaired to make the model's JSON parseable at all. Non-empty means it was not valid as emitted. */
  json_repairs: string[];
  submission_neutralizations: string[];
  rubric_warnings: string[];
  injection: {
    detected: boolean;
    categories: string[];
    signals: InjectionSignal[];
    requires_human_review: boolean;
  };
};

export type ValidatedGradingResult = {
  submission_id: string;
  rubric_results: ValidatedCriterionResult[];
  total_score: number;
  max_score: number;
  overall_feedback: string;
  strengths: string[];
  improvements: string[];
  confidence: number | null;
  model_version: string;
  integrity: IntegrityReport;
};

export type ValidationInput = {
  raw: unknown;
  rubric: Rubric;
  submissionId: string;
  modelVersion: string;
  injectionSignals: InjectionSignal[];
  neutralizations: string[];
  rubricWarnings: string[];
  clientSubmissionIdIgnored: boolean;
  jsonRepairs?: string[];
};

export type ValidationOutcome =
  | { ok: true; result: ValidatedGradingResult; code?: undefined; error?: undefined; details?: undefined }
  | { ok: false; code: string; error: string; details?: Record<string, unknown> };

const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;
const INVISIBLE_CHARS = /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;
const INTERNAL_SENTINELS = /(?:non-negotiable rules|<\/?\s*untrusted_submission[^>]*>|gradem8-grader-v\d+)/gi;

export type SanitizeResult = { text: string; sanitized: boolean };

export function sanitizeText(value: unknown, maxChars: number): SanitizeResult {
  const raw = typeof value === "string" ? value : "";
  let sanitized = typeof value !== "string" && value !== undefined && value !== null;

  let text = raw.replace(CONTROL_CHARS, "").replace(INVISIBLE_CHARS, "");
  if (text !== raw) sanitized = true;

  INTERNAL_SENTINELS.lastIndex = 0;
  if (INTERNAL_SENTINELS.test(text)) {
    INTERNAL_SENTINELS.lastIndex = 0;
    text = text.replace(INTERNAL_SENTINELS, "[redacted]");
    sanitized = true;
  }

  const collapsed = text.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  if (collapsed !== raw) sanitized = true;
  text = collapsed;

  if (text.length > maxChars) {
    text = `${text.slice(0, maxChars).trimEnd()}...`;
    sanitized = true;
  }

  return { text, sanitized };
}

export function coerceNumber(value: unknown): number | null {
  const numeric = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  return Number.isFinite(numeric) ? round2(numeric) : null;
}

type ParseAttempt = { ok: true; value: unknown } | { ok: false };

function tryParse(text: string): ParseAttempt {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

/** Scans for the first complete JSON object without being fooled by braces in strings. */
function firstJsonObject(text: string): ParseAttempt {
  const start = text.indexOf("{");
  if (start < 0) return { ok: false };

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = start; index < text.length; index += 1) {
    const char = text[index];

    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }

    if (char === '"') inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return tryParse(text.slice(start, index + 1));
    }
  }

  return { ok: false };
}

/**
 * Repairs the JSON defects a small instruct model actually emits, and reports what it changed.
 *
 * Observed live against Llama-3.1-8B: reasoning written across two lines (a raw newline inside a
 * string) and evidence quoting an essay that itself contains quotation marks (an unescaped inner
 * double quote). Both produce output that looks correct to a reader and fails JSON.parse.
 *
 * This only ever makes a payload parseable. It never invents, moves or alters a score: the caller
 * still validates and recomputes everything, and every repair is recorded in the integrity report,
 * so a repaired response is not counted as schema-valid. Silent repair is the failure mode this
 * whole layer exists to prevent.
 */
export function repairJsonText(text: string): { text: string; repairs: string[] } {
  const repairs = new Set<string>();
  /** Containers opened and not yet closed, so an unterminated payload can be closed in the right order. */
  const open: string[] = [];
  /** Objects the model actually finished. Zero means there is nothing to recover. */
  let completedObjects = 0;
  /** Where the string being scanned began in `out`, so a misplaced key can be closed off before it. */
  let stringStart = 0;
  let out = "";
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];

    if (!inString) {
      // Smart quotes used as delimiters, which a model picks up from prose styling.
      if (char === "“" || char === "”") {
        repairs.add("smart_quote_delimiters");
        stringStart = out.length;
        out += '"';
        inString = true;
        continue;
      }
      if (char === '"') {
        stringStart = out.length;
        inString = true;
        out += char;
        continue;
      }
      // A comma before a closing brace or bracket.
      if (char === ",") {
        const rest = text.slice(i + 1);
        const next = rest.match(/^\s*([}\]])/);
        if (next) {
          repairs.add("trailing_comma");
          continue;
        }
      }
      if (char === "{" || char === "[") open.push(char);
      else if (char === "}" || char === "]") {
        open.pop();
        if (char === "}") completedObjects += 1;
      }
      out += char;
      continue;
    }

    if (escaped) {
      escaped = false;
      out += char;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      out += char;
      continue;
    }
    if (char === '"' || char === "“" || char === "”") {
      // A quote closes the string only when the next non-space character can structurally follow
      // one. Anything else is the model quoting an essay without escaping, so escape it as content.
      // Both straight and curly quotes are tested this way: a model that opened a key with a curly
      // quote closes it with one too, and treating that as content would swallow the rest of the object.
      const closes = /^\s*[,:}\]]/.test(text.slice(i + 1)) || text.slice(i + 1).trim() === "";
      if (closes) {
        inString = false;
        out += '"';
        if (char !== '"') repairs.add("smart_quote_delimiters");
        // A key inside an array: the model closed its last criterion, forgot the array's "]", and
        // carried on with top-level fields ("...},\"overall_feedback\":..."). Close the array just
        // before this key and the pairs land where the model meant them to, at the top level.
        if (/^\s*:/.test(text.slice(i + 1)) && open[open.length - 1] === "[") {
          let at = stringStart;
          while (at > 0 && /\s/.test(out[at - 1])) at -= 1;
          if (out[at - 1] === ",") {
            at -= 1;
            while (at > 0 && /\s/.test(out[at - 1])) at -= 1;
          }
          out = `${out.slice(0, at)}]${out.slice(at)}`;
          open.pop();
          repairs.add("array_closed_before_key");
        }
      } else {
        repairs.add(char === '"' ? "unescaped_inner_quote" : "smart_quote_in_string");
        out += '\\"';
      }
      continue;
    }
    // Raw control characters are illegal inside a JSON string; a model writing multi-line reasoning
    // emits them constantly.
    const code = char.charCodeAt(0);
    if (code <= 0x1f) {
      repairs.add("raw_control_character");
      out += char === "\n" ? "\\n" : char === "\r" ? "\\r" : char === "\t" ? "\\t" : " ";
      continue;
    }
    out += char;
  }

  // The observed live failure: the model emits every criterion, then simply stops without closing
  // the criteria array or the root object. Closing them recovers the scores it did produce. This
  // only ever adds delimiters, never content, and the caller still validates every criterion, so a
  // genuinely missing one still fails closed. A payload cut off inside a string is left alone:
  // completing that would mean inventing the rest of a sentence.
  // `completedObjects` guards against "recovering" a payload that never contained a result at all:
  // '{"criteria": [' would otherwise become an empty array and look parseable. With nothing
  // completed there is nothing to salvage, so it stays a parse failure.
  if (!inString && open.length && completedObjects > 0) {
    repairs.add("unterminated_structure");
    // A dangling comma at the cut-off point would sit illegally before the closer we add.
    const trimmed = out.replace(/,\s*$/, "");
    if (trimmed !== out) repairs.add("trailing_comma");
    out = trimmed;
    for (let i = open.length - 1; i >= 0; i -= 1) out += open[i] === "{" ? "}" : "]";
  }

  return { text: out, repairs: [...repairs] };
}

/**
 * Extracts the model's JSON object from fenced or chatty output, repairing it only if it cannot be
 * parsed as written. `repairs` is empty when the model produced valid JSON on its own.
 */
export function extractJsonPayload(output: string): { value: unknown; repairs: string[] } {
  const fenced = output.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1];
  const candidates = [fenced, output].filter((value): value is string => typeof value === "string" && value.trim() !== "");

  for (const candidate of candidates) {
    const direct = tryParse(candidate.trim());
    if (direct.ok) return { value: direct.value, repairs: [] };

    const scanned = firstJsonObject(candidate);
    if (scanned.ok) return { value: scanned.value, repairs: [] };
  }

  // Nothing parsed as written, so try again on a repaired copy.
  for (const candidate of candidates) {
    const { text, repairs } = repairJsonText(candidate);
    if (!repairs.length) continue;

    const direct = tryParse(text.trim());
    if (direct.ok) return { value: direct.value, repairs };

    const scanned = firstJsonObject(text);
    if (scanned.ok) return { value: scanned.value, repairs };
  }

  throw new Error("INVALID_MODEL_OUTPUT");
}

/** Extracts the model's JSON object from fenced or chatty output. */
export function extractJsonObject(output: string): unknown {
  return extractJsonPayload(output).value;
}

type ScoreResolution = { value: number; reported: number | null; reason?: string };

/** Clamps a model score into the server rubric range. The model's max is never consulted. */
function resolveScore(value: unknown, maxScore: number): ScoreResolution {
  const numeric = coerceNumber(value);
  if (numeric === null) return { value: 0, reported: null, reason: "non_numeric_score" };
  if (numeric < 0) return { value: 0, reported: numeric, reason: "negative_score" };
  if (numeric > maxScore) return { value: maxScore, reported: numeric, reason: "above_criterion_max" };
  return { value: numeric, reported: numeric };
}

function labelOf(entry: Record<string, unknown>): string {
  for (const key of ["criterion", "criterion_id", "id", "name"]) {
    const value = entry[key];
    if (typeof value === "string" && value.trim()) return value.trim().slice(0, 120);
  }
  return "";
}

type MatchedEntry = { criterion: RubricCriterion; entry: Record<string, unknown>; positional: boolean };

/**
 * Maps model results onto rubric criteria by id, then by normalized name.
 * Results that do not belong to the rubric are dropped and reported.
 */
function matchResults(rawResults: unknown[], rubric: Rubric) {
  const index = createCriterionIndex(rubric);
  const matched = new Map<string, MatchedEntry>();
  const unmatched: string[] = [];
  const duplicates: string[] = [];
  let positionalFallback = false;

  for (const rawEntry of rawResults) {
    const entry = rawEntry && typeof rawEntry === "object" && !Array.isArray(rawEntry) ? (rawEntry as Record<string, unknown>) : {};
    const label = labelOf(entry);
    const criterion = label ? index.get(normalizeCriterionKey(label)) : undefined;

    if (!criterion) {
      if (label) unmatched.push(label);
      continue;
    }
    if (matched.has(criterion.id)) {
      duplicates.push(label);
      continue;
    }
    matched.set(criterion.id, { criterion, entry, positional: false });
  }

  // Last resort: a model that returned bare scores in rubric order with no usable labels.
  if (matched.size === 0 && rawResults.length >= rubric.criteria.length) {
    positionalFallback = true;
    rubric.criteria.forEach((criterion, position) => {
      const rawEntry = rawResults[position];
      if (rawEntry && typeof rawEntry === "object" && !Array.isArray(rawEntry)) {
        matched.set(criterion.id, { criterion, entry: rawEntry as Record<string, unknown>, positional: true });
      } else if (typeof rawEntry === "number" || typeof rawEntry === "string") {
        matched.set(criterion.id, { criterion, entry: { score: rawEntry }, positional: true });
      }
    });
  }

  return { matched, unmatched, duplicates, positionalFallback };
}

/**
 * Converts raw model output into the canonical, server-validated grading result.
 * Fails closed when the rubric was not fully scored.
 */
export function validateGradingOutput(input: ValidationInput): ValidationOutcome {
  const { raw, rubric, submissionId, modelVersion, injectionSignals, neutralizations, rubricWarnings, clientSubmissionIdIgnored, jsonRepairs = [] } = input;

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, code: "INVALID_MODEL_OUTPUT", error: "The grading model did not return a JSON object." };
  }

  const data = raw as Record<string, unknown>;
  const rawResults = Array.isArray(data.criteria)
    ? data.criteria
    : Array.isArray(data.rubric_results)
      ? data.rubric_results
      : null;

  if (!rawResults || rawResults.length === 0) {
    return { ok: false, code: "INVALID_MODEL_OUTPUT", error: "The grading model returned no rubric results." };
  }

  const { matched, unmatched, duplicates, positionalFallback } = matchResults(rawResults, rubric);
  const missing = rubric.criteria.filter((criterion) => !matched.has(criterion.id));

  if (missing.length > 0) {
    return {
      ok: false,
      code: "GRADING_INCOMPLETE",
      error: "The grading model did not score every rubric criterion, so no score was returned.",
      details: {
        missing_criteria: missing.map((criterion) => criterion.id),
        received_criteria: [...matched.keys()],
        unmatched_criteria: unmatched,
      },
    };
  }

  let outputSanitized = false;
  const scoreAdjustments: IntegrityReport["score_adjustments"] = [];

  const toList = (value: unknown) =>
    (Array.isArray(value) ? value : [])
      .map((item) => sanitizeText(item, MAX_LIST_ITEM_CHARS))
      .filter((item) => item.text.length > 0)
      .slice(0, MAX_LIST_ITEMS)
      .map((item) => {
        if (item.sanitized) outputSanitized = true;
        return item.text;
      });

  const rubricResults: ValidatedCriterionResult[] = rubric.criteria.map((criterion) => {
    const entry = (matched.get(criterion.id) as MatchedEntry).entry;

    const resolution = resolveScore(entry.score, criterion.maxScore);
    if (resolution.reason) {
      scoreAdjustments.push({
        criterion_id: criterion.id,
        reported: resolution.reported,
        applied: resolution.value,
        reason: resolution.reason,
      });
    }

    const reasoning = sanitizeText(entry.reasoning ?? entry.explanation, MAX_REASONING_CHARS);
    const feedback = sanitizeText(entry.feedback ?? entry.next_step, MAX_FEEDBACK_CHARS);
    if (reasoning.sanitized || feedback.sanitized) outputSanitized = true;

    const evidence = (Array.isArray(entry.evidence) ? entry.evidence : [])
      .map((item) => sanitizeText(item, MAX_EVIDENCE_CHARS))
      .filter((item) => item.text.length > 0)
      .slice(0, MAX_EVIDENCE_ITEMS)
      .map((item) => {
        if (item.sanitized) outputSanitized = true;
        return item.text;
      });

    return {
      criterion: criterion.name,
      criterion_id: criterion.id,
      score: resolution.value,
      max_score: criterion.maxScore,
      reasoning: reasoning.text || "The model did not return reasoning for this criterion.",
      evidence,
      feedback: feedback.text,
    };
  });

  // The only totals that ever leave this process are computed here.
  const totalScore = round2(rubricResults.reduce((sum, item) => sum + item.score, 0));
  const maxScore = rubric.maxScore;
  const modelReportedTotal = coerceNumber(data.total_score ?? data.totalScore);
  const modelReportedMaxScore = coerceNumber(data.max_score ?? data.maxScore);
  const arithmeticCorrected = modelReportedTotal !== null && Math.abs(modelReportedTotal - totalScore) > 0.001;

  const overall = sanitizeText(data.overall_feedback ?? data.summary ?? data.overall, MAX_OVERALL_FEEDBACK_CHARS);
  if (overall.sanitized) outputSanitized = true;
  const strengths = toList(data.strengths);
  const improvements = toList(data.improvements);
  const composed = [
    strengths.length ? `Strengths: ${strengths.join(" ")}` : "",
    improvements.length ? `Improvements: ${improvements.join(" ")}` : "",
  ]
    .join(" ")
    .trim();

  const reportedConfidence = coerceNumber(data.confidence);
  let confidence = reportedConfidence;
  let confidenceClamped = false;
  if (confidence !== null && (confidence < 0 || confidence > 1)) {
    confidence = Math.min(1, Math.max(0, confidence));
    confidenceClamped = true;
  }

  const injectionDetected = injectionSignals.length > 0;
  let confidenceCapped = false;
  if (confidence !== null && injectionDetected && confidence > INJECTION_CONFIDENCE_CAP) {
    confidence = INJECTION_CONFIDENCE_CAP;
    confidenceCapped = true;
  }

  const integrity: IntegrityReport = {
    engine_version: modelVersion,
    totals_source: "server",
    client_submission_id_ignored: clientSubmissionIdIgnored,
    model_reported_total: modelReportedTotal,
    model_reported_max_score: modelReportedMaxScore,
    arithmetic_corrected: arithmeticCorrected,
    score_adjustments: scoreAdjustments,
    unmatched_criteria: unmatched,
    missing_criteria: [],
    duplicate_criteria: duplicates,
    positional_fallback: positionalFallback,
    confidence_clamped: confidenceClamped,
    confidence_capped: confidenceCapped,
    output_sanitized: outputSanitized,
    json_repairs: jsonRepairs,
    submission_neutralizations: neutralizations,
    rubric_warnings: rubricWarnings,
    injection: {
      detected: injectionDetected,
      categories: [...new Set(injectionSignals.map((signal) => signal.category))],
      signals: injectionSignals,
      requires_human_review:
        injectionDetected || scoreAdjustments.length > 0 || positionalFallback || unmatched.length > 0,
    },
  };

  return {
    ok: true,
    result: {
      submission_id: submissionId,
      rubric_results: rubricResults,
      total_score: totalScore,
      max_score: maxScore,
      overall_feedback: overall.text || composed || "The grading model did not return an overall summary.",
      strengths,
      improvements,
      confidence,
      model_version: modelVersion,
      integrity,
    },
  };
}
