// Sunucunun facilitator ile konuştuğu arayüz.
//
// İki uygulaması var, middleware hangisiyle çalıştığını bilmez:
//   - httpFacilitator(url): ayrı çalışan bir facilitator servisine HTTP ile gider
//     (bizim apps/facilitator'ımız ya da https://x402.org/facilitator).
//   - Gömülü: @allotr/facilitator'ın createFacilitator() çıktısı bu arayüzü zaten karşılar;
//     doğrudan verilebilir, o zaman doğrulama ve tahsilat aynı süreç içinde yapılır.

import type { FacilitatorRequest, SettleResponse, SupportedResponse, VerifyResponse } from "@allotr/shared";

export interface FacilitatorClient {
  verify(req: FacilitatorRequest): Promise<VerifyResponse>;
  settle(req: FacilitatorRequest): Promise<SettleResponse>;
  supported?(): Promise<SupportedResponse> | SupportedResponse;
}

// `apiKey`: barındırılan facilitator'lar (ör. Allotr) tahsilat için anahtar ister → `Authorization: Bearer <anahtar>`.
// /verify ve /settle'a gider; /supported herkese açık olduğu için gönderilmez.
export function httpFacilitator(baseUrl: string, opts: { timeoutMs?: number; apiKey?: string } = {}): FacilitatorClient {
  const base = baseUrl.replace(/\/$/, "");
  const timeoutMs = opts.timeoutMs ?? 90_000; // tahsilat makbuz beklediği için cömert
  const auth: Record<string, string> = opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {};

  async function post<T>(path: string, body: unknown): Promise<T> {
    const res = await fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...auth },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    // Facilitator geçersiz çekte de 200 döner; 2xx dışı = facilitator'ın kendisinde sorun.
    if (!res.ok) throw new Error(`facilitator ${path} → HTTP ${res.status}: ${await res.text()}`);
    return res.json() as Promise<T>;
  }

  return {
    verify: (req) => post<VerifyResponse>("/verify", req),
    settle: (req) => post<SettleResponse>("/settle", req),
    async supported() {
      const res = await fetch(`${base}/supported`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) throw new Error(`facilitator /supported → HTTP ${res.status}`);
      return res.json() as Promise<SupportedResponse>;
    },
  };
}
