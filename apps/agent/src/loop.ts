// Agent döngüsü (elle yazılmış): model → araç çağrıları → sonuçlar → model → ... → cevap.
//
//   1. Konuşmayı modele gönder.
//   2. stop_reason "tool_use" ise: istenen araçları çalıştır, TÜM sonuçları tek bir user mesajında geri ver.
//   3. "end_turn" (cevap bitti), "refusal" (model reddetti) ya da yineleme sınırına gelinceye kadar tekrarla.
//
// Model çağrısı dışarıdan verilir (callModel): gerçek uygulamada Anthropic SDK'sının stream'i,
// testlerde senaryolu sahte bir model. Döngü hangisiyle çalıştığını bilmez.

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

// Araç döngüsünün sonsuza gitmesini (ve sınırsız para/token harcamasını) engelleyen güvenlik sınırı.
export const DEFAULT_MAX_ITERATIONS = 8;

export async function runTurn(
  messages: MessageParam[], // yerinde güncellenir: konuşma geçmişi tur boyunca büyür
  callModel: CallModel,
  ctx: ToolContext,
  hooks: TurnHooks = {},
  maxIterations = DEFAULT_MAX_ITERATIONS,
): Promise<TurnResult> {
  const paid: TurnResult["paid"] = [];

  for (let i = 1; i <= maxIterations; i++) {
    const response = await callModel(messages);
    hooks.onModelResponse?.(response);

    // Modelin cevabı (düşünce blokları dahil) değiştirilmeden geçmişe eklenir; sonraki isteklerde aynen geri gider.
    messages.push({ role: "assistant", content: response.content });

    const text = response.content
      .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text")
      .map((b) => b.text)
      .join("");

    if (response.stop_reason === "pause_turn") continue; // sunucu tarafı bir duraklatma: aynen devam ettir
    if (response.stop_reason !== "tool_use") {
      // end_turn, refusal, max_tokens, stop_sequence: tur bitti. Refusal/max_tokens'ta yarım kalmış araç
      // çağrıları ÇALIŞTIRILMAZ; ama geçmişte cevapsız tool_use kalırsa sonraki istek 400 alır, o yüzden
      // her birini "çalıştırılmadı" sonucuyla kapatıyoruz.
      const dangling = response.content.filter((b): b is ToolUse => b.type === "tool_use");
      if (dangling.length)
        messages.push({
          role: "user",
          content: dangling.map((t) => ({ type: "tool_result" as const, tool_use_id: t.id, content: `çalıştırılmadı (${response.stop_reason})`, is_error: true })),
        });
      return { stopReason: response.stop_reason, finalText: text, iterations: i, paid };
    }

    const toolUses = response.content.filter((b): b is ToolUse => b.type === "tool_use");
    const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
    // Sırayla çalıştırıyoruz: aynı anda iki ödeme bütçe defterinde zaten sıraya girer, ama çıktının
    // okunabilir olması ve modelin bir sonraki çağrıda sonuçları sırayla görmesi için basit tutuyoruz.
    for (const tool of toolUses) {
      hooks.onToolCall?.(tool);
      let outcome: ToolOutcome;
      try {
        outcome = await runTool(tool.name, tool.input, ctx);
      } catch (e) {
        outcome = { content: `araç hatası: ${(e as Error).message}`, isError: true };
      }
      if (outcome.paid) paid.push(outcome.paid);
      hooks.onToolResult?.(tool, outcome);
      results.push({ type: "tool_result", tool_use_id: tool.id, content: outcome.content, ...(outcome.isError ? { is_error: true } : {}) });
    }
    // Tüm sonuçlar TEK bir user mesajında: ayrı mesajlara bölmek modelin paralel araç kullanımını bozar.
    messages.push({ role: "user", content: results });
  }

  // Sınıra gelindi: son mesaj tool_result'larla bitti; bir sonraki kullanıcı mesajı bunun ardına eklenebilir.
  return { stopReason: "iteration_limit", finalText: "", iterations: maxIterations, paid };
}
