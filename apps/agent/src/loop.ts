// Agent loop (hand-written): model → tool calls → results → model → ... → answer.
//
//   1. Send the conversation to the model.
//   2. If stop_reason is "tool_use": run the requested tools, return ALL results in a single user message.
//   3. Repeat until "end_turn" (answer finished), "refusal" (the model refused) or the iteration limit.
//
// The model call is passed in (callModel): in the real app the Anthropic SDK stream,
// in tests a scripted fake model. The loop doesn't know which one it runs with.

import type Anthropic from "@anthropic-ai/sdk";
import { runTool, type ToolContext, type ToolOutcome } from "./tools.ts";

type Message = Anthropic.Beta.BetaMessage;
type MessageParam = Anthropic.Beta.BetaMessageParam;
type ToolUse = Anthropic.Beta.BetaToolUseBlock;

export type CallModel = (messages: MessageParam[]) => Promise<Message>;

export type TurnHooks = {
  onToolCall?: (tool: ToolUse) => void;
  onToolResult?: (tool: ToolUse, outcome: ToolOutcome) => void;
  onModelResponse?: (message: Message) => void;
};

export type TurnResult = {
  stopReason: Message["stop_reason"] | "iteration_limit";
  finalText: string;
  iterations: number;
  paid: { amount: string; tx: string }[];
};

// Safety limit that keeps the tool loop from running forever (and spending unlimited money/tokens).
export const DEFAULT_MAX_ITERATIONS = 8;

export async function runTurn(
  messages: MessageParam[], // updated in place: the conversation history grows during the turn
  callModel: CallModel,
  ctx: ToolContext,
  hooks: TurnHooks = {},
  maxIterations = DEFAULT_MAX_ITERATIONS,
): Promise<TurnResult> {
  const paid: TurnResult["paid"] = [];

  for (let i = 1; i <= maxIterations; i++) {
    const response = await callModel(messages);
    hooks.onModelResponse?.(response);

    // The model's answer (thinking blocks included) is appended to the history unchanged; it goes back as is in later requests.
    messages.push({ role: "assistant", content: response.content });

    const text = response.content
      .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
      .map((b) => b.text)
      .join("");

    if (response.stop_reason === "pause_turn") continue; // a server-side pause: continue as is
    if (response.stop_reason !== "tool_use") {
      // end_turn, refusal, max_tokens, stop_sequence: the turn is over. On refusal/max_tokens half-finished tool
      // calls are NOT run; but an unanswered tool_use left in the history makes the next request fail with 400, so
      // we close each one with a "not run" result.
      const dangling = response.content.filter((b): b is ToolUse => b.type === "tool_use");
      if (dangling.length)
        messages.push({
          role: "user",
          content: dangling.map((t) => ({ type: "tool_result" as const, tool_use_id: t.id, content: `not run (${response.stop_reason})`, is_error: true })),
        });
      return { stopReason: response.stop_reason, finalText: text, iterations: i, paid };
    }

    const toolUses = response.content.filter((b): b is ToolUse => b.type === "tool_use");
    const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
    // We run them in order: two concurrent payments would queue in the budget ledger anyway, but we keep it simple so
    // the output is readable and the model sees the results in order on the next call.
    for (const tool of toolUses) {
      hooks.onToolCall?.(tool);
      let outcome: ToolOutcome;
      try {
        outcome = await runTool(tool.name, tool.input, ctx);
      } catch (e) {
        outcome = { content: `tool error: ${(e as Error).message}`, isError: true };
      }
      if (outcome.paid) paid.push(outcome.paid);
      hooks.onToolResult?.(tool, outcome);
      results.push({ type: "tool_result", tool_use_id: tool.id, content: outcome.content, ...(outcome.isError ? { is_error: true } : {}) });
    }
    // All results in ONE user message: splitting them into separate messages breaks the model's parallel tool use.
    messages.push({ role: "user", content: results });
  }

  // Limit reached: the last message ended with tool_results; the next user message can be appended after it.
  return { stopReason: "iteration_limit", finalText: "", iterations: maxIterations, paid };
}
