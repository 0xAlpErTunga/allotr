// /verify: "Bu çek geçerli mi?" sorusunun cevabı.
//
// Hiçbir şey zincire YAZILMAZ, gas harcanmaz. Kontroller ucuzdan pahalıya sıralıdır:
//   A. Şartlar ve format       (bedava, sadece JSON'a bakar)
//   B. Çekin içeriği           (tutar, alıcı, süre; bedava)
//   C. İmza                    (çevrimdışı kriptografi; milisaniyeler)
//   D. Zincir durumu           (RPC okumaları: kod, nonce, bakiye, simülasyon)
// İlk başarısız kontrolde durur ve makinenin okuyabileceği bir hata kodu döner.

import { getAddress, isAddress, isHex, parseSignature, recoverTypedDataAddress, type Address, type Hex } from "viem";
import { ERR, X402_VERSION, authorizationTypes, type FacilitatorRequest, type VerifyResponse } from "@allotr/shared";
import type { Authorization, ChainReader } from "./ports.ts";

export type VerifyDeps = {
  chain: ChainReader;
  networks: Record<string, number>; // desteklenen ağlar: CAIP-2 → chainId
  now?: () => number; // unix saniye; testlerde saati sabitlemek için
  simulate?: boolean; // varsayılan true
};

// Zincir saatine göre imzanın en az bu kadar daha geçerli olması gerekir; yoksa işlem
// bloğa girene kadar süresi dolabilir. (Referans facilitator ile aynı: 6 sn)
export const VALID_BEFORE_BUFFER_SECONDS = 6;

// secp256k1 eğrisinin mertebesinin yarısı. ECDSA'da her imzanın (r, s) ve (r, n-s) olmak üzere
// iki geçerli hâli vardır; "yüksek s" hâlini reddederek imzanın tek biçimli olmasını sağlarız.
const SECP256K1_HALF_N = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

const UINT256_DECIMAL = /^(0|[1-9][0-9]{0,77})$/;

type Fail = { ok: false; reason: string; message: string };
type Parsed = { ok: true; auth: Authorization; signature: Hex; asset: Address; chainId: number; domainName: string; domainVersion: string };

const fail = (reason: string, message: string): Fail => ({ ok: false, reason, message });

// A + B: zincire gitmeden yapılabilen her şey. Testlerde ayrıca kullanılır.
export function checkOffline(req: FacilitatorRequest, deps: Pick<VerifyDeps, "networks" | "now">): Parsed | Fail {
  const now = BigInt(Math.floor(deps.now ? deps.now() : Date.now() / 1000));
  const { paymentPayload: p, paymentRequirements: r } = req ?? ({} as FacilitatorRequest);
  if (!p || !r) return fail(ERR.invalidPayload, "paymentPayload ve paymentRequirements zorunlu");

  // ── A. Şartlar ve format ────────────────────────────────────────────────
  if (req.x402Version !== X402_VERSION || p.x402Version !== X402_VERSION)
    return fail(ERR.invalidVersion, `sadece x402Version ${X402_VERSION} destekleniyor`);
  if (r.scheme !== "exact") return fail(ERR.unsupportedScheme, `desteklenmeyen şema: ${r.scheme}`);
  if (p.accepted?.scheme !== "exact") return fail(ERR.schemeMismatch, "istemcinin seçtiği şema 'exact' değil");

  const chainId = deps.networks[r.network];
  if (chainId === undefined) return fail(ERR.invalidNetwork, `desteklenmeyen ağ: ${r.network}`);
  if (p.accepted.network !== r.network) return fail(ERR.networkMismatch, "istemcinin ağı ile sunucunun ağı farklı");

  if (r.extra?.assetTransferMethod && r.extra.assetTransferMethod !== "eip3009")
    return fail(ERR.invalidRequirements, `sadece eip3009 destekleniyor (${r.extra.assetTransferMethod} değil)`);
  if (!r.extra?.name || !r.extra?.version)
    return fail(ERR.missingDomain, "extra.name ve extra.version (EIP-712 domain) zorunlu");
  if (!isAddress(r.asset) || !isAddress(r.payTo) || !UINT256_DECIMAL.test(r.amount))
    return fail(ERR.invalidRequirements, "asset/payTo adres, amount decimal string olmalı");

  // Kendi sertleştirmemiz: istemcinin "kabul ettim" dediği şartlar, sunucunun şu an istediğiyle
  // birebir aynı olmalı. (Referans facilitator sadece ağı karşılaştırıyor.)
  const a = p.accepted;
  const same =
    a.network === r.network &&
    a.amount === r.amount &&
    isAddress(a.asset) && getAddress(a.asset) === getAddress(r.asset) &&
    isAddress(a.payTo) && getAddress(a.payTo) === getAddress(r.payTo);
  if (!same) return fail(ERR.acceptedMismatch, "istemcinin kabul ettiği şartlar sunucununkilerle uyuşmuyor");

  const pl = p.payload;
  const au = pl?.authorization;
  if (
    !pl || !au ||
    !isHex(pl.signature) ||
    !isAddress(au.from) || !isAddress(au.to) ||
    !UINT256_DECIMAL.test(au.value) || !UINT256_DECIMAL.test(au.validAfter) || !UINT256_DECIMAL.test(au.validBefore) ||
    !isHex(au.nonce) || au.nonce.length !== 66
  )
    return fail(ERR.badEvmPayload, "imza veya authorization alanları biçimsiz");
  // 65 bayt = 0x + 130 hex. Daha uzunu akıllı cüzdan (EIP-1271/6492) imzasıdır; şimdilik desteklemiyoruz.
  if (pl.signature.length !== 132)
    return fail(ERR.unsupportedSignature, "sadece 65 baytlık normal cüzdan (EOA) imzaları destekleniyor");

  const auth: Authorization = {
    from: getAddress(au.from),
    to: getAddress(au.to),
    value: BigInt(au.value),
    validAfter: BigInt(au.validAfter),
    validBefore: BigInt(au.validBefore),
    nonce: au.nonce,
  };

  // ── B. Çekin içeriği ────────────────────────────────────────────────────
  if (auth.to !== getAddress(r.payTo))
    return fail(ERR.recipientMismatch, `çekteki alıcı (${auth.to}) sunucunun payTo adresi değil`);
  if (auth.value !== BigInt(r.amount))
    return fail(ERR.valueMismatch, `çekteki tutar ${auth.value}, istenen tam olarak ${r.amount}`);
  if (auth.validBefore < now + BigInt(VALID_BEFORE_BUFFER_SECONDS))
    return fail(ERR.validBefore, "çekin süresi dolmuş ya da dolmak üzere");
  if (auth.validAfter > now) return fail(ERR.validAfter, "çek henüz geçerli değil (validAfter gelecekte)");

  return {
    ok: true,
    auth,
    signature: pl.signature,
    asset: getAddress(r.asset),
    chainId,
    domainName: r.extra.name,
    domainVersion: r.extra.version,
  };
}

// C: imzadan adresi geri bul. Zincire gitmez ama kriptografi gerektirir.
export async function checkSignature(parsed: Parsed): Promise<Fail | null> {
  const { s } = parseSignature(parsed.signature);
  if (BigInt(s) > SECP256K1_HALF_N)
    return fail(ERR.nonCanonicalSignature, "imza standart (düşük s) biçimde değil");

  const signer = await recoverTypedDataAddress({
    domain: { name: parsed.domainName, version: parsed.domainVersion, chainId: parsed.chainId, verifyingContract: parsed.asset },
    types: authorizationTypes,
    primaryType: "TransferWithAuthorization",
    message: parsed.auth,
    signature: parsed.signature,
  });
  if (signer !== parsed.auth.from)
    return fail(ERR.badSignature, `imza ${parsed.auth.from} adresine değil ${signer} adresine ait`);
  return null;
}

export async function verify(req: FacilitatorRequest, deps: VerifyDeps): Promise<VerifyResponse> {
  const parsed = checkOffline(req, deps);
  if (!parsed.ok) return invalid(parsed);
  const payer = parsed.auth.from;

  const sigFail = await checkSignature(parsed);
  if (sigFail) return invalid(sigFail, payer);

  // ── D. Zincir durumu ────────────────────────────────────────────────────
  const { chain } = deps;
  const { auth, asset, signature } = parsed;

  // Adreste kod varsa bu bir akıllı kontrat cüzdanıdır; onların imzası ecrecover ile değil
  // EIP-1271 ile doğrulanır. Şimdilik desteklemiyoruz.
  const payerCode = await chain.getCode(auth.from);
  if (payerCode && payerCode !== "0x")
    return invalid(fail(ERR.smartWalletUnsupported, "ödeyen adres bir akıllı kontrat; şimdilik sadece EOA"), payer);

  // Kodu olmayan bir adrese eth_call "başarılı" görünür; token adresinin gerçekten kontrat olduğundan emin ol.
  const assetCode = await chain.getCode(asset);
  if (!assetCode || assetCode === "0x")
    return invalid(fail(ERR.assetNotContract, `${asset} adresinde kontrat yok`), payer);

  if (await chain.authorizationState(asset, auth.from, auth.nonce))
    return invalid(fail(ERR.nonceUsed, "bu çek (nonce) daha önce kullanılmış"), payer);

  const balance = await chain.balanceOf(asset, auth.from);
  if (balance < auth.value)
    return invalid(fail(ERR.insufficientFunds, `bakiye ${balance}, gereken ${auth.value}`), payer);

  // Son kontrol: işlemi gerçekten göndermiş gibi dene. Yukarıdakilerin yakalayamadığı her şeyi
  // (ör. adresin kara listede olması, kontratın durdurulmuş olması) bu yakalar.
  if (deps.simulate !== false) {
    const sim = await chain.simulateTransfer(asset, auth, signature);
    if (!sim.ok) return invalid(fail(ERR.simulationFailed, sim.message), payer);
  }

  return { isValid: true, payer };
}

function invalid(f: Fail, payer?: string): VerifyResponse {
  return { isValid: false, invalidReason: f.reason, invalidMessage: f.message, ...(payer ? { payer } : {}) };
}
