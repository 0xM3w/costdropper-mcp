#!/usr/bin/env node

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import manifest from "./package.json" with { type: "json" };

const site = "https://costdropper.com";
const datasetUrl = site + "/open-data/ai-saas-pricing.json";
const cacheDurationMs = 3_600_000;
let cached;
let expires = 0;
let inFlight;

async function fetchPricing() {
  const response = await fetch(datasetUrl, { signal: AbortSignal.timeout(8_000) });
  if (!response.ok) throw new Error(`Pricing endpoint returned HTTP ${response.status}.`);
  const data = await response.json();
  if (data.schema_version !== 1 || !Array.isArray(data.entities) || typeof data.pricing_as_of !== "string") {
    throw new Error("Pricing endpoint returned an unsupported dataset.");
  }
  cached = data;
  expires = Date.now() + cacheDurationMs;
  return data;
}

export async function getPricing() {
  if (cached && Date.now() < expires) return cached;
  inFlight ??= fetchPricing().finally(() => { inFlight = undefined; });
  return inFlight;
}

const isModel = (row) => row.vertical === "ai" && row.kind === "model";
const normalize = (value) => value?.trim().toLowerCase();
const usableRate = (rate) => Number.isFinite(rate) && rate >= 0;

function findRow(rows, identifier) {
  const key = normalize(identifier);
  const matches = rows.filter((row) => [row.id, row.model_id, row.name].some((value) => normalize(value) === key));
  if (matches.length !== 1) {
    throw new Error(matches.length ? "Ambiguous identifier. Use the unique entity ID." :
      "Pricing entry not found. Use list_latest_pricing to find a supported identifier.");
  }
  return matches[0];
}

function tokenRates(row) {
  return {
    input_per_million: row.input_per_million_tokens,
    output_per_million: row.output_per_million_tokens,
    cached_input_per_million: row.cached_input_per_million_tokens,
  };
}

function calculatorFor(row, data) {
  if (row.audit_url) return row.audit_url;
  const tools = data.calculator_urls ?? {};
  if (!isModel(row) || !tools.token_estimator) return tools[row.vertical] ?? data.url;

  const url = new URL(tools.token_estimator);
  url.searchParams.set("a_preset", row.id);
  const rates = tokenRates(row);
  for (const [param, rate] of Object.entries({
    a_input: rates.input_per_million,
    a_output: rates.output_per_million,
    a_cache: rates.cached_input_per_million,
  })) {
    if (usableRate(rate)) url.searchParams.set(param, rate);
  }
  return url.href;
}

function describe(row, data) {
  const details = {
    id: row.id,
    name: row.name,
    vertical: row.vertical,
    kind: row.kind,
    status: row.status,
    currency: row.currency,
    pricing_basis: row.pricing_basis,
    checked_on: row.checked_on,
    calculator_url: calculatorFor(row, data),
    billing_caveats: row.billing_caveats,
    sources: row.sources,
  };
  if (row.vertical === "ai") {
    return {
      ...details, model_id: row.model_id, rates: tokenRates(row),
      context_tokens: row.context_tokens, hourly_gpu_cost_usd: row.hourly_gpu_cost_usd,
      pricing_details: row.pricing_details,
    };
  }
  return {
    ...details, base_monthly: row.base_monthly, unit: row.unit, included_units: row.included_units,
    overage_unit_cost: row.overage_unit_cost, tiers: row.tiers ?? [],
  };
}

function pricedTotal(rates, input, output, cacheHit) {
  if (!usableRate(rates.input_per_million) || !usableRate(rates.output_per_million)
      || (cacheHit > 0 && input > 0 && !usableRate(rates.cached_input_per_million))) return null;
  const cachedInput = input * cacheHit / 100;
  const monthly = ((input - cachedInput) * rates.input_per_million +
    cachedInput * (rates.cached_input_per_million ?? 0) + output * rates.output_per_million) / 1_000_000;
  return { monthly: Number(monthly.toFixed(8)), annual: Number((monthly * 12).toFixed(8)) };
}

export function estimateLlmCost(data, args) {
  const row = findRow(data.entities.filter(isModel), args.model);
  if (row.status !== "active" && row.status !== "limited") {
    throw new Error("This model has no active public estimate. Use list_latest_pricing for current models.");
  }
  const { monthly_input_tokens: input, monthly_output_tokens: output, cache_hit_percent: cacheHit,
    input_tokens_per_request: perRequest } = args;
  const cap = row.max_input_tokens ?? row.context_tokens;
  if (perRequest !== undefined && cap && perRequest > cap) {
    throw new Error(`Input tokens per request exceed the published ${cap.toLocaleString("en-US")}-token limit.`);
  }
  const pricing = row.pricing_details;
  const long = pricing?.long_context ??
    (pricing?.above_128k && { ...pricing.above_128k, min_prompt_tokens: 128001 });
  const useLong = long && perRequest >= long.min_prompt_tokens;
  const base = tokenRates(row);
  const total = pricedTotal(useLong ? long : base, input, output, cacheHit);
  if (!total) throw new Error("The applicable token or cache-hit rate is unavailable for this estimate.");
  return {
    ...describe(row, data), dataset_url: datasetUrl, pricing_as_of: data.pricing_as_of,
    estimate: { ...total, applied_rate: useLong ? "long_context" : "reference", rates: useLong ? long : base },
    context_cliff: long ? {
      min_prompt_tokens: long.min_prompt_tokens,
      all_long_requests_estimate: pricedTotal(long, input, output, cacheHit),
      note: perRequest === undefined ?
        "Monthly totals cannot identify per-request pricing. The main estimate uses the reference rate." :
        "The supplied prompt length is applied to all requests. Price mixed traffic in separate batches.",
    } : null,
    assumptions: "Twelve months at the selected snapshot rate. Excludes tools, cache writes, taxes, and separately priced processing.",
  };
}

export function comparePricing(data, args) {
  const left = findRow(data.entities, args.tool_a);
  const right = findRow(data.entities, args.tool_b);
  if (left.id === right.id) throw new Error("Choose two different pricing entries.");
  const key = [left.id, right.id].sort().join("-vs-");
  const comparisonUrl = data.comparison_urls?.[key] ?? null;
  return {
    dataset_url: datasetUrl, pricing_as_of: data.pricing_as_of,
    comparison_url: comparisonUrl,
    note: comparisonUrl ? undefined : "No published head-to-head calculator for this pair. Use the individual calculator links.",
    tools: [describe(left, data), describe(right, data)],
  };
}

export function listPricing(data, { vertical = "all" }) {
  const entries = data.entities.filter((row) => row.status === "active" &&
    (vertical === "all" || row.vertical === vertical) && (row.vertical === "saas" || isModel(row)));
  return {
    dataset_url: datasetUrl, pricing_as_of: data.pricing_as_of,
    entries: entries.map((row) => describe(row, data)),
  };
}


const identifier = { type: "string", minLength: 1, maxLength: 160 };
const tokens = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };

const tools = {
  estimate_llm_cost: {
    description: "Estimate current monthly and annual model spend, including cache hits and per-request long-context price cliffs.",
    properties: {
      model: { ...identifier, description: "Catalog slug, provider API model ID, or model name." },
      monthly_input_tokens: tokens,
      monthly_output_tokens: tokens,
      cache_hit_percent: { type: "number", minimum: 0, maximum: 100 },
      input_tokens_per_request: { ...tokens, minimum: 1, description: "Optional prompt length to apply to every request." },
    },
    required: ["model", "monthly_input_tokens", "monthly_output_tokens", "cache_hit_percent"],
    run: estimateLlmCost,
  },
  compare_saas_pricing: {
    description: "Compare two SaaS or AI entries with billing units, tiers, sources, and the published Costdropper comparison when available.",
    properties: {
      tool_a: { ...identifier, description: "First catalog ID or name, such as make." },
      tool_b: { ...identifier, description: "Second catalog ID or name, such as zapier." },
    },
    required: ["tool_a", "tool_b"],
    run: comparePricing,
  },
  list_latest_pricing: {
    description: "List active AI model rates and SaaS pricing tiers, with provider sources and the pricing snapshot date.",
    properties: { vertical: { type: "string", enum: ["all", "ai", "saas"] } },
    required: [],
    run: listPricing,
  },
};

function validate(args, tool) {
  for (const key of tool.required) {
    if (!Object.hasOwn(args, key)) throw new Error(`Missing required argument: ${key}.`);
  }
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(tool.properties, key)) throw new Error(`Unknown argument: ${key}.`);
    const schema = tool.properties[key];
    const valid = schema.type === "string" ?
      typeof value === "string" && value.trim().length > 0 && value.length <= (schema.maxLength ?? Infinity) &&
        (!schema.enum || schema.enum.includes(value)) :
      Number.isFinite(value) && value >= schema.minimum && value <= schema.maximum &&
        (schema.type !== "integer" || Number.isSafeInteger(value));
    if (!valid) throw new Error(`Invalid argument: ${key}.`);
  }
}

const server = new Server({ name: manifest.name, version: manifest.version }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: Object.entries(tools).map(([name, { description, properties, required }]) => ({
    name,
    description,
    inputSchema: { type: "object", properties, required, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false },
  })),
}));

server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  try {
    if (!Object.hasOwn(tools, params.name)) throw new Error("Unknown Costdropper tool.");
    const tool = tools[params.name];
    const args = params.arguments ?? {};
    validate(args, tool);
    const pricing = await getPricing();
    const result = tool.run(pricing, args);
    return { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result };
  } catch (error) {
    const message = error.name === "TimeoutError" ? "The Costdropper pricing request timed out." : error.message;
    return { isError: true, content: [{ type: "text", text: message }] };
  }
});

await server.connect(new StdioServerTransport());
