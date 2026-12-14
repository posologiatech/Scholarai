import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

interface ChatCompletionOptions {
  messages: Array<{ role: string; content: string }>;
  model?: string;
  stream?: boolean;
  tools?: any[];
  tool_choice?: any;
  modalities?: string[];
  [key: string]: any;
}

interface ProviderConfig {
  id: string;
  baseUrl: string;
  headerFn: (apiKey: string) => Record<string, string>;
  modelMap: Record<string, string>;
  defaultModel: string;
  transformRequest?: (body: any) => any;
  isOpenAICompatible: boolean;
}

// Anthropic is the primary provider for the whole system; Google is the fallback.
//
// Each call can declare how demanding it is with `_tier`:
//   light    -> Haiku  : extraction/classification/short summaries, a human or a
//                        deterministic check sits behind the answer.
//   standard -> Sonnet : the default; writing, synthesis, code with a safety net.
//   strong   -> Opus   : multi-step reasoning whose error becomes a scientific number
//                        or conclusion nobody re-checks automatically.
// Google ignores the tier (it keeps its own model mapping below).
export type AITier = "light" | "standard" | "strong";

const ANTHROPIC_TIERS: Record<AITier, { models: string[]; effort: string }> = {
  // Later entries are only tried if the key is not granted (or the provider is
  // overloaded on) the earlier ones, so a missing tier degrades instead of failing.
  light: { models: ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-sonnet-5"], effort: "low" },
  standard: { models: ["claude-sonnet-5-5", "claude-sonnet-5", "claude-sonnet-4-6"], effort: "medium" },
  strong: { models: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-sonnet-5"], effort: "high" },
};

const ANTHROPIC_PRIMARY_MODEL = ANTHROPIC_TIERS.standard.models[0];

// Lower number = tried first. Providers not listed keep their relative order after these.
const PROVIDER_PRIORITY: Record<string, number> = { anthropic: 0, google: 1 };

// "gemini-2.5-pro" doubles as the request for "this provider's strongest model":
// DataMind asks for it when generating statistical code, and each provider maps it
// to the best model it actually serves.
const PROVIDERS: ProviderConfig[] = [
  {
    id: "groq",
    baseUrl: "https://api.groq.com/openai/v1/chat/completions",
    headerFn: (key) => ({ Authorization: `Bearer ${key}`, "Content-Type": "application/json" }),
    modelMap: {
      "google/gemini-3-flash-preview": "llama-3.3-70b-versatile",
      "gemini-2.5-pro": "llama-3.3-70b-versatile",
    },
    defaultModel: "llama-3.3-70b-versatile",
    isOpenAICompatible: true,
  },
  {
    id: "openai",
    baseUrl: "https://api.openai.com/v1/chat/completions",
    headerFn: (key) => ({ Authorization: `Bearer ${key}`, "Content-Type": "application/json" }),
    modelMap: {
      "google/gemini-3-flash-preview": "gpt-4o-mini",
      "gemini-2.5-pro": "gpt-4o",
    },
    defaultModel: "gpt-4o-mini",
    isOpenAICompatible: true,
  },
  {
    id: "openrouter",
    baseUrl: "https://openrouter.ai/api/v1/chat/completions",
    headerFn: (key) => ({ Authorization: `Bearer ${key}`, "Content-Type": "application/json" }),
    modelMap: { "gemini-2.5-pro": "google/gemini-2.5-pro" },
    defaultModel: "google/gemini-2.5-flash",
    isOpenAICompatible: true,
  },
  {
    id: "google",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    headerFn: (key) => ({ Authorization: `Bearer ${key}`, "Content-Type": "application/json" }),
    modelMap: {
      "google/gemini-3-flash-preview": "gemini-3.5-flash",
      // The strongest-model alias has to name something this provider's key can
      // actually serve: the configured Google key has no pro tier, and pointing the
      // alias at gemini-2.5-pro made every DataMind request fail outright.
      "gemini-2.5-pro": "gemini-3.5-flash",
    },
    defaultModel: "gemini-3.5-flash",
    isOpenAICompatible: true,
  },
  {
    id: "anthropic",
    baseUrl: "https://api.anthropic.com/v1/messages",
    headerFn: (key) => ({
      "x-api-key": key,
      "Content-Type": "application/json",
      "anthropic-version": "2023-06-01",
    }),
    modelMap: {
      "google/gemini-3-flash-preview": ANTHROPIC_PRIMARY_MODEL,
      "gemini-2.5-pro": ANTHROPIC_PRIMARY_MODEL,
    },
    defaultModel: ANTHROPIC_PRIMARY_MODEL,
    isOpenAICompatible: false,
    transformRequest: toAnthropicRequest,
  },
];

// ---------------------------------------------------------------------------
// Anthropic adapter (OpenAI-shaped request in, OpenAI-shaped response out)
// ---------------------------------------------------------------------------

function toAnthropicContent(content: any): any {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return String(content ?? "");
  const blocks: any[] = [];
  for (const part of content) {
    if (part?.type === "text") {
      if (part.text) blocks.push({ type: "text", text: part.text });
    } else if (part?.type === "image_url") {
      const url: string = part.image_url?.url ?? "";
      const m = url.match(/^data:([^;]+);base64,(.*)$/s);
      if (m) {
        const [, mediaType, data] = m;
        blocks.push({
          type: mediaType === "application/pdf" ? "document" : "image",
          source: { type: "base64", media_type: mediaType, data },
        });
      } else if (url) {
        blocks.push({ type: "image", source: { type: "url", url } });
      }
    }
  }
  return blocks.length ? blocks : "";
}

function toAnthropicRequest(body: any): any {
  const systemParts: string[] = [];
  const messages: any[] = [];

  for (const m of body.messages || []) {
    if (m.role === "system") {
      const c = toAnthropicContent(m.content);
      systemParts.push(typeof c === "string" ? c : c.map((b: any) => b.text ?? "").join("\n"));
    } else if (m.role === "tool") {
      const block = { type: "tool_result", tool_use_id: m.tool_call_id, content: String(m.content ?? "") };
      const last = messages[messages.length - 1];
      if (last?.role === "user" && Array.isArray(last.content) && last.content[0]?.type === "tool_result") {
        last.content.push(block);
      } else {
        messages.push({ role: "user", content: [block] });
      }
    } else if (m.role === "assistant" && m.tool_calls?.length) {
      const blocks: any[] = [];
      if (m.content) blocks.push({ type: "text", text: String(m.content) });
      for (const tc of m.tool_calls) {
        let input = {};
        try { input = JSON.parse(tc.function?.arguments || "{}"); } catch { /* keep empty */ }
        blocks.push({ type: "tool_use", id: tc.id, name: tc.function?.name, input });
      }
      messages.push({ role: "assistant", content: blocks });
    } else {
      const content = toAnthropicContent(m.content);
      if (content === "" || (Array.isArray(content) && !content.length)) continue;
      messages.push({ role: m.role === "assistant" ? "assistant" : "user", content });
    }
  }

  const transformed: any = {
    model: body.model,
    // Headroom matters: the model thinks adaptively and thinking tokens count here.
    max_tokens: body.max_tokens || body.max_completion_tokens || 16000,
    messages,
  };
  if (body.stream) transformed.stream = true;

  if (body.response_format?.type === "json_object" || body.response_format?.type === "json_schema") {
    systemParts.push("Responda APENAS com um objeto JSON valido, sem texto antes ou depois e sem cercas de codigo.");
  }

  if (body.tools?.length) {
    transformed.tools = body.tools.map((t: any) => ({
      name: t.function.name,
      description: t.function.description,
      input_schema: t.function.parameters ?? { type: "object", properties: {} },
    }));
    const tc = body.tool_choice;
    if (tc === "none") {
      transformed.tool_choice = { type: "none" };
    } else {
      // Current Claude models reject forced tool_choice (any/tool) with a 400, so a
      // forced call is expressed as "auto" plus an explicit instruction; callAI then
      // verifies a tool call actually came back and falls through to the next provider.
      transformed.tool_choice = { type: "auto" };
      const forcedName = typeof tc === "object" ? tc?.function?.name : undefined;
      if (forcedName) systemParts.push(`Voce DEVE responder chamando a ferramenta "${forcedName}".`);
      else if (tc === "required") systemParts.push("Voce DEVE responder chamando uma das ferramentas disponiveis.");
    }
  }

  // Thinking depth/cost control; only sent when callAI picked the tier (never for a
  // user-chosen model, which might be an older one that rejects the field).
  if (body._effort) transformed.output_config = { effort: body._effort };

  if (systemParts.length) transformed.system = systemParts.join("\n\n");
  return transformed;
}

const ANTHROPIC_FINISH: Record<string, string> = {
  end_turn: "stop",
  stop_sequence: "stop",
  max_tokens: "length",
  tool_use: "tool_calls",
};

/** Re-emits Anthropic's SSE stream as OpenAI-style chat.completion.chunk events. */
function anthropicStreamToOpenAI(upstream: ReadableStream<Uint8Array>, model: string): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  let promptTokens = 0;
  let completionTokens = 0;
  let finish = "stop";
  const toolIndex = new Map<number, number>(); // anthropic block index -> tool_calls index
  let toolCount = 0;

  const chunk = (delta: any, finishReason: string | null = null, extra: any = {}) =>
    encoder.encode(
      `data: ${JSON.stringify({
        object: "chat.completion.chunk",
        model,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
        ...extra,
      })}\n\n`,
    );

  const handle = (event: any, controller: TransformStreamDefaultController<Uint8Array>) => {
    switch (event.type) {
      case "message_start":
        promptTokens = event.message?.usage?.input_tokens ?? 0;
        controller.enqueue(chunk({ role: "assistant", content: "" }));
        break;
      case "content_block_start":
        if (event.content_block?.type === "tool_use") {
          const idx = toolCount++;
          toolIndex.set(event.index, idx);
          controller.enqueue(chunk({
            tool_calls: [{
              index: idx, id: event.content_block.id, type: "function",
              function: { name: event.content_block.name, arguments: "" },
            }],
          }));
        }
        break;
      case "content_block_delta":
        if (event.delta?.type === "text_delta") {
          controller.enqueue(chunk({ content: event.delta.text }));
        } else if (event.delta?.type === "input_json_delta" && toolIndex.has(event.index)) {
          controller.enqueue(chunk({
            tool_calls: [{ index: toolIndex.get(event.index), function: { arguments: event.delta.partial_json } }],
          }));
        }
        break;
      case "message_delta":
        if (event.delta?.stop_reason) finish = ANTHROPIC_FINISH[event.delta.stop_reason] ?? "stop";
        completionTokens = event.usage?.output_tokens ?? completionTokens;
        break;
      case "message_stop":
        controller.enqueue(chunk({}, finish, {
          usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens },
        }));
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        break;
      case "error":
        console.error("[ai-caller] Anthropic stream error:", JSON.stringify(event.error));
        break;
    }
  };

  const parse = (raw: string, controller: TransformStreamDefaultController<Uint8Array>) => {
    const data = raw.split("\n").find((l) => l.startsWith("data:"))?.slice(5).trim();
    if (!data) return;
    try { handle(JSON.parse(data), controller); } catch { /* ignore malformed event */ }
  };

  return upstream.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(bytes, controller) {
      buffer += decoder.decode(bytes, { stream: true }).replace(/\r\n/g, "\n");
      let sep: number;
      while ((sep = buffer.indexOf("\n\n")) !== -1) {
        parse(buffer.slice(0, sep), controller);
        buffer = buffer.slice(sep + 2);
      }
    },
    flush(controller) {
      if (buffer.trim()) parse(buffer, controller);
    },
  }));
}

async function getActiveApiKeys(): Promise<Array<{ provider: string; api_key: string }>> {
  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const supabase = createClient(supabaseUrl, supabaseKey);

    const { data, error } = await supabase
      .from("ai_api_keys")
      .select("provider, api_key")
      .eq("is_active", true);

    if (error) {
      console.error("Failed to fetch AI API keys:", error);
      return [];
    }
    return data || [];
  } catch (err) {
    console.error("Error fetching AI API keys:", err);
    return [];
  }
}

function transformAnthropicResponse(data: any): any {
  // Convert Anthropic response to OpenAI format
  const content = data.content || [];
  const textParts = content.filter((c: any) => c.type === "text");
  const toolParts = content.filter((c: any) => c.type === "tool_use");

  const message: any = {
    role: "assistant",
    content: textParts.map((t: any) => t.text).join("") || null,
  };

  if (toolParts.length > 0) {
    message.tool_calls = toolParts.map((t: any) => ({
      id: t.id,
      type: "function",
      function: {
        name: t.name,
        arguments: JSON.stringify(t.input),
      },
    }));
  }

  return {
    choices: [{ message, finish_reason: ANTHROPIC_FINISH[data.stop_reason] ?? "stop" }],
    usage: {
      prompt_tokens: data.usage?.input_tokens ?? 0,
      completion_tokens: data.usage?.output_tokens ?? 0,
    },
  };
}

const PLACEHOLDER_USER_ID = "00000000-0000-0000-0000-000000000000";

/**
 * Circuit breaker, not a quota: returns false only when a user's total AI cost this
 * month has blown past the generous per-plan ceiling (see get_plan_cost_ceiling in
 * the DB) -- something no per-feature quota caught. Fails open on error so a transient
 * DB issue doesn't take down every AI feature at once.
 */
export async function checkCostCeiling(userId: string): Promise<boolean> {
  try {
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );
    const { data, error } = await supabase.rpc("check_cost_ceiling", { p_user_id: userId });
    if (error) {
      console.error("[ai-caller] check_cost_ceiling error:", error);
      return true;
    }
    return data === true;
  } catch (err) {
    console.error("[ai-caller] check_cost_ceiling threw:", err);
    return true;
  }
}

/**
 * For AI costs that don't flow through callAI() (currently: Gemini image generation
 * in generate-illustration, which hits Google's API directly -- see google-image.ts).
 * Records a flat, non-token-based cost so it still counts toward the cost ceiling.
 */
export async function logFlatCost(
  userId: string,
  provider: string,
  model: string,
  promptType: string,
  costUsd: number,
) {
  try {
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );
    await supabase.from("ai_usage_log").insert({
      user_id: userId,
      provider,
      model,
      prompt_type: promptType,
      tokens_input: 0,
      tokens_output: 0,
      estimated_cost_usd: costUsd,
    });
  } catch (err) {
    console.error("[ai-caller] logFlatCost failed:", err);
  }
}

export async function notifyCostCeilingBreach(userId: string) {
  try {
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );
    const { data: spent } = await supabase.rpc("get_user_monthly_ai_cost", { p_user_id: userId });
    await supabase.from("admin_notifications").insert({
      type: "cost_ceiling_breach",
      title: `Teto de custo de IA atingido`,
      body: `Usuário ${userId} passou de $${Number(spent ?? 0).toFixed(2)} em custo estimado de IA este mês e foi bloqueado até o próximo período.`,
      link: `/admin?tab=users`,
    });
  } catch (err) {
    console.error("[ai-caller] Failed to notify cost ceiling breach:", err);
  }
}

// Estimated cost per 1M tokens (approximate, kept in sync with each provider's
// published pricing -- this feeds get_user_monthly_ai_cost, so a stale entry here
// means the cost ceiling under/over-fires for that model).
const COST_PER_MILLION_TOKENS: Record<string, { input: number; output: number }> = {
  "gpt-4o-mini": { input: 0.15, output: 0.6 },
  "gpt-4o": { input: 2.5, output: 10 },
  "llama-3.3-70b-versatile": { input: 0.59, output: 0.79 },
  "gemini-2.5-flash": { input: 0.15, output: 0.6 },
  "gemini-2.5-pro": { input: 1.25, output: 5 },
  "gemini-3-flash-preview": { input: 0.5, output: 3 },
  "gemini-3-flash": { input: 0.5, output: 3 },
  "gemini-2.5-flash-lite": { input: 0.1, output: 0.4 },
  "claude-sonnet-4-20250514": { input: 3, output: 15 },
  "claude-opus-5-5": { input: 4, output: 20 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5 },
  "claude-sonnet-5-5": { input: 2, output: 10 },
  "claude-sonnet-4-6": { input: 3, output: 15 },
  "claude-sonnet-5": { input: 2, output: 10 },
};

/**
 * Exported because a streaming call gets no parsed body here -- the caller that
 * forwards the stream reads the usage chunk itself and logs the cost via
 * logFlatCost, and must use these same rates.
 */
export function estimateCostUsd(model: string, tokensInput: number, tokensOutput: number): number {
  // Unknown model: assume the pricier end of the "flash-tier" models seen above
  // rather than the cheapest, so an un-mapped model can't silently under-report.
  const rates = COST_PER_MILLION_TOKENS[model] || { input: 0.5, output: 3 };
  return (tokensInput * rates.input + tokensOutput * rates.output) / 1_000_000;
}

async function logAIUsage(
  provider: string,
  model: string,
  promptType: string,
  responseData: any,
  userId?: string,
) {
  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const supabase = createClient(supabaseUrl, supabaseKey);

    const usage = responseData?.usage;
    const tokensInput = usage?.prompt_tokens ?? 0;
    const tokensOutput = usage?.completion_tokens ?? 0;
    const estimatedCost = estimateCostUsd(model, tokensInput, tokensOutput);

    await supabase.from("ai_usage_log").insert({
      user_id: userId || PLACEHOLDER_USER_ID,
      provider,
      model,
      prompt_type: promptType,
      tokens_input: tokensInput,
      tokens_output: tokensOutput,
      estimated_cost_usd: estimatedCost,
    });
  } catch (err) {
    console.error("[ai-caller] Failed to log AI usage:", err);
  }
}

export async function callAI(options: ChatCompletionOptions): Promise<Response> {
  const forceProvider = (options as any)._forceProvider;
  const userId = (options as any)._userId;
  const promptType = (options as any)._promptType || "chat";

  if (userId && userId !== PLACEHOLDER_USER_ID) {
    const withinCeiling = await checkCostCeiling(userId);
    if (!withinCeiling) {
      notifyCostCeilingBreach(userId).catch(() => {});
      return new Response(
        JSON.stringify({
          error: "cost_ceiling_exceeded",
          message: "Você atingiu o teto de custo de IA do seu plano para este mês. Ele será renovado no próximo período, ou entre em contato com o suporte.",
        }),
        { status: 403, headers: { "Content-Type": "application/json" } },
      );
    }
  }

  const activeKeys = await getActiveApiKeys();

  // Clean internal fields
  const cleanOptions = { ...options };
  const skipProviders: string[] = (cleanOptions as any)._skipProviders || [];
  delete (cleanOptions as any)._forceProvider;
  delete (cleanOptions as any)._userId;
  delete (cleanOptions as any)._promptType;
  delete (cleanOptions as any)._skipProviders;
  const tier: AITier = ["light", "strong"].includes((options as any)._tier) ? (options as any)._tier : "standard";
  delete (cleanOptions as any)._tier;

  // If a specific provider is forced, try only that one
  const keysToTry = forceProvider 
    ? activeKeys.filter(k => k.provider === forceProvider)
    : activeKeys
        .filter(k => !skipProviders.includes(k.provider))
        // Anthropic first, Google second, everything else after (sort is stable).
        .sort((a, b) => (PROVIDER_PRIORITY[a.provider] ?? 99) - (PROVIDER_PRIORITY[b.provider] ?? 99));

  // Try each configured external provider
  for (const keyRecord of keysToTry) {
    const providerConfig = PROVIDERS.find((p) => p.id === keyRecord.provider);
    if (!providerConfig) continue;

    if (keyRecord.provider === "groq" && options.tools && options.tools.length > 0) continue;

    const useTier = keyRecord.provider === "anthropic" && !forceProvider;
    const primaryModel = forceProvider
      ? (cleanOptions.model || providerConfig.defaultModel)
      : useTier
        ? ANTHROPIC_TIERS[tier].models[0]
        : (providerConfig.modelMap[cleanOptions.model || ""] || providerConfig.defaultModel);

    // Per-provider fallback models — used when primary returns 503/429 (overload)
    const modelCandidates: string[] = [primaryModel];
    if (useTier) {
      for (const alt of ANTHROPIC_TIERS[tier].models) {
        if (!modelCandidates.includes(alt)) modelCandidates.push(alt);
      }
    } else if (keyRecord.provider === "google") {
      for (const alt of ["gemini-3.5-flash", "gemini-3-flash-preview", "gemini-2.5-flash"]) {
        if (!modelCandidates.includes(alt)) modelCandidates.push(alt);
      }
    } else if (keyRecord.provider === "openai") {
      for (const alt of ["gpt-4o-mini", "gpt-4o"]) {
        if (!modelCandidates.includes(alt)) modelCandidates.push(alt);
      }
    }

    for (const model of modelCandidates) {
      let requestBody: any;
      if (providerConfig.transformRequest) {
        requestBody = providerConfig.transformRequest({
          ...cleanOptions,
          model,
          _effort: useTier ? ANTHROPIC_TIERS[tier].effort : undefined,
        });
      } else {
        requestBody = { ...cleanOptions, model };
      }
      delete requestBody.modalities;

      try {
        console.log(`[ai-caller] Trying provider: ${keyRecord.provider} (model: ${model})`);

        const response = await fetch(providerConfig.baseUrl, {
          method: "POST",
          headers: providerConfig.headerFn(keyRecord.api_key),
          body: JSON.stringify(requestBody),
        });

        if (response.ok) {
          console.log(`[ai-caller] SUCCESS with provider: ${keyRecord.provider} (model: ${model})`);

          if (!providerConfig.isOpenAICompatible && options.stream) {
            return new Response(anthropicStreamToOpenAI(response.body!, model), {
              headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
            });
          }

          if (!providerConfig.isOpenAICompatible && !options.stream) {
            const data = await response.json();
            const transformed = transformAnthropicResponse(data);
            logAIUsage(keyRecord.provider, model, promptType, transformed, userId);

            // A 200 that did not do the job (refusal, empty answer, or a required tool
            // call that never happened) counts as a failure: hand it to the next provider.
            const msg = transformed.choices[0].message;
            const needsTool = !!cleanOptions.tools?.length &&
              (cleanOptions.tool_choice === "required" || typeof cleanOptions.tool_choice === "object");
            const failed = data.stop_reason === "refusal" ||
              (needsTool ? !msg.tool_calls?.length : (!msg.content && !msg.tool_calls?.length));
            if (failed) {
              console.warn(`[ai-caller] anthropic (${model}) nao concluiu a tarefa (stop_reason=${data.stop_reason}); usando proximo provedor`);
              break;
            }
            return new Response(JSON.stringify(transformed), {
              headers: { "Content-Type": "application/json" },
            });
          }

          if (!options.stream) {
            const cloned = response.clone();
            cloned.json().then((data) => {
              logAIUsage(keyRecord.provider, model, promptType, data, userId);
            }).catch(() => {});
          }

          return response;
        }

        const errText = await response.text();
        console.error(`[ai-caller] Provider ${keyRecord.provider} (${model}) failed (${response.status}): ${errText.slice(0, 300)}`);

        // 429/5xx are transient → try next candidate model (same provider)
        const isTransient = [429, 500, 502, 503, 504].includes(response.status);
        // A model this key cannot serve is not an auth problem: the provider is fine,
        // only the name is wrong. Treating it as a hard error is what turned a single
        // ungranted model into a total outage instead of a downgrade to a working one.
        const isUnknownModel =
          response.status === 404 || (response.status === 400 && /model/i.test(errText));
        if (isUnknownModel) {
          console.warn(`[ai-caller] ${keyRecord.provider} nao serve o modelo "${model}"; tentando o proximo candidato`);
          continue;
        }
        if (!isTransient) break; // auth/quota → other models on this key won't help
      } catch (err) {
        console.error(`[ai-caller] Provider ${keyRecord.provider} (${model}) error:`, err);
      }
    }
  }

  // No configured provider could handle the request — do not fall back to any
  // platform-wide key. Admins must configure at least one API key.
  console.error("[ai-caller] No configured AI provider succeeded and no provider was available");
  throw new Error(
    "Nenhuma chave de API de IA configurada ou todas as chaves configuradas falharam. Configure uma chave em Configurações → API Keys.",
  );
}

interface EmbeddingProviderConfig {
  id: "google" | "openai";
  baseUrl: string;
  model: string;
}

const EMBEDDING_PROVIDERS: EmbeddingProviderConfig[] = [
  {
    id: "google",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/embeddings",
    model: "text-embedding-004",
  },
  {
    id: "openai",
    baseUrl: "https://api.openai.com/v1/embeddings",
    model: "text-embedding-3-small",
  },
];

async function tryEmbeddingProvider(
  provider: EmbeddingProviderConfig,
  apiKey: string,
  input: string,
): Promise<number[] | null> {
  try {
    const response = await fetch(provider.baseUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: provider.model,
        input: input.slice(0, 8000),
      }),
    });

    if (!response.ok) {
      const errText = await response.text();
      console.error(`[ai-caller] Embeddings provider ${provider.id} failed (${response.status}): ${errText.slice(0, 300)}`);
      return null;
    }

    const data = await response.json();
    return data.data?.[0]?.embedding ?? null;
  } catch (err) {
    console.error(`[ai-caller] Embeddings provider ${provider.id} error:`, err);
    return null;
  }
}

export async function callEmbeddings(input: string): Promise<Response> {
  const activeKeys = await getActiveApiKeys();
  const keyByProvider = new Map(activeKeys.map((k) => [k.provider, k.api_key]));

  // Priority: Google first, then OpenAI — the only two configurable providers
  // that expose an embeddings endpoint.
  for (const provider of EMBEDDING_PROVIDERS) {
    const apiKey = keyByProvider.get(provider.id);
    if (!apiKey) continue;

    const embedding = await tryEmbeddingProvider(provider, apiKey, input);
    if (embedding) {
      return new Response(JSON.stringify({ data: [{ embedding }] }), {
        headers: { "Content-Type": "application/json" },
      });
    }
  }

  throw new Error(
    "Nenhuma chave de API do Google AI ou OpenAI configurada (ou ambas falharam) para gerar embeddings. Configure uma chave em Configurações → API Keys.",
  );
}
