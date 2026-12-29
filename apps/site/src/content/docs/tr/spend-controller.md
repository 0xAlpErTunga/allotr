---
title: "SpendController sözleşmesi"
description: "Allotr'un zincirdeki kısmı: izinler, limitler, yükleme, iptal, imzalı mesajlar, olaylar, hatalar ve gas."
---

SpendController, agent bütçelerini uygulayan akıllı sözleşmedir. Kullanıcının, kendi kripto cüzdanındaki USDC'yi
harcamaları için AI agent'larına sınırlı, iptal edilebilir ve hiyerarşik izin vermesini sağlar. **Sözleşme hiçbir zaman
token tutmaz:** yükleme parayı sahibin cüzdanından doğrudan agent'ın adresine aktarır.

| | |
|---|---|
| Ağ | Base (`eip155:8453`) |
| Adres | [`0x87e38D6913BbC0597726bc9761687249EB857d7f`](https://basescan.org/address/0x87e38D6913BbC0597726bc9761687249EB857d7f) |
| Token | USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` |
| Derleyici | Solidity 0.8.30, OpenZeppelin Contracts v5 |
| EIP-712 alanı | ad `Allotr SpendController`, sürüm `1`, zincir kimliği `8453`, doğrulayan sözleşme = yukarıdaki adres |
| Lisans | Apache-2.0 |
| Test ağı | Base Sepolia (`eip155:84532`): [`0x57E79Ad0a9c1D99814Ed554dD29Bcec6eec54a3F`](https://sepolia.basescan.org/address/0x57E79Ad0a9c1D99814Ed554dD29Bcec6eec54a3F), Circle test USDC `0x036CbD53842c5426634e7929541eC2318f3dCF7e`, zincir kimliği `84532` |

<div class="note care">

**Bu adrese para gönderme.** Sözleşmede para çıkaracak bir fonksiyon da bunu yapabilecek bir yönetici de yok; buraya gönderilen USDC ya da başka bir token geri alınamaz. Limit vermek için para göndermen gerekmez, paran cüzdanında kalır.

</div>

> Bir ağdaki herkes o ağın tek, ortak adresini kullanır; kullanıcıların sözleşme dağıtması gerekmez. Sözleşmenin **sahibi, yöneticisi, duraklatma ve
> yükseltme özelliği yoktur**; ortak adresi kullanmak bize paran üzerinde bir yetki vermez. Yeni sürüm yeni adres
> demektir. İsteyen kendi kopyasını dağıtabilir.

---

## Kısaca tasarım

- **Zincirde uygulanan limitler:** dönemsel limit (örneğin gün), toplam limit ve zorunlu bitiş tarihi. İki limitten en
  az biri verilmelidir; Allotr paneli ikisini de verir (toplam limit = bütçe).
- **Para sahibinde kalır:** sahip sözleşmeye USDC allowance'ı verir (`approve` ya da EIP-2612 `permit`). Yükleme
  `transferFrom(sahip, agent, tutar)` çağırır; sözleşmede hiçbir şey kalmaz.
- **Hiyerarşi:** izninde `canDelegate` açıksa bir agent, başka agent'lara daha dar alt izinler verebilir; kök
  dahil en fazla 4 seviye. Bir alt izinden yapılan yükleme, üstündeki bütün izinlerden düşer.
- **ETH gerekmez:** her işlemin, herhangi birinin (örneğin relay'in) gönderebileceği imzalı (EIP-712) bir sürümü vardır.
  İmzalarda rastgele ve sırasız, 32 baytlık bir nonce (EIP-3009'daki gibi) ve bir son tarih bulunur.
- **Gönderen için isteğe bağlı ücret:** imzalı işlemler bir ücret ve ücret alıcısı taşıyabilir. İkisi de imzanın
  parçasıdır; imzayı gönderen değiştiremez. Ücret sahibin cüzdanından doğrudan alıcıya gider. Sözleşme bir
  oran belirlemez: tutar, imzalanan neyse odur ve `amount + fee` iznin limitlerini aşamaz. Kendi gönderdiğin işlemlerde
  ücret yoktur.

---

## İzin

```solidity
struct GrantParams {
    address agent;       // yüklemenin tek alıcısı ve yükleme isteğini imzalayan adres
    uint96  periodLimit; // dönem başına en fazla (0 = dönemsel limit yok)
    uint32  period;      // dönem uzunluğu, saniye (periodLimit varsa zorunlu)
    uint96  totalLimit;  // izin boyunca toplam en fazla (0 = toplam limit yok)
    uint40  expiry;      // bu andan sonra izin geçersiz (zorunlu)
    bool    canDelegate; // agent alt izin verebilir mi
}
```

Her izin için ayrıca `owner`, `token`, `parent` (kök izinde 0), `depth`, `spent`, `spentInPeriod`, `periodStart` ve
`revoked` saklanır. İzin numaraları 1'den başlar.

**Dönemler** iznin oluşturulduğu andan itibaren sayılan sabit pencerelerdir; kayan 24 saat değildir. Yeni pencere
başlayınca dönem sayacı sıfırlanır.

**Alt izin kuralları:** alt izin, üst izninde olan hiçbir limitten geniş olamaz ve ondan uzun süremez. Alt izinde bir limit türü
hiç bulunmayabilir (örneğin üstte "günde 1", altta sadece "toplam 0.10"); her yükleme bütün zinciri kontrol ettiği için
üstteki limit yine uygulanır.

---

## Fonksiyonlar

### İzin oluşturma

| Fonksiyon | Kim çağırır | Not |
|---|---|---|
| `createGrant(token, p)` | sahip | Çağıranın kendi cüzdanından kök izin. Sözleşmeye ayrıca USDC allowance'ı gerekir. |
| `createGrantWithSig(owner, token, p, fee, feeRecipient, nonce, deadline, sig)` | herkes, sahibin imzasıyla | |
| `createGrantWithPermit(owner, token, p, fee, feeRecipient, nonce, deadline, sig, permit)` | herkes, sahibin imzasıyla | USDC `permit` + izin + ücret tek işlemde. Panel bunu kullanır. Sahip, permit'in tutarını, süresini ve token nonce'unu da kapsayan `CreateGrantWithPermit` mesajını imzalar; işlemden sonra harcama onayı (allowance) permit tutarının altındaysa ya da o permit hiç kullanılmamışsa işlemin tamamı geri alınır. |
| `createSubGrant(parentId, p)` | üst iznin agent'ı | Üst iznin `canDelegate` olması gerekir. |
| `createSubGrantWithSig(parentId, p, fee, feeRecipient, nonce, deadline, sig)` | herkes, üst agent'ın imzasıyla | Ücret üst zincirin limitlerinden düşer. |

Kök iznin ücreti iznin limitlerinden düşmez (sahip kendisi imzalar, ücret allowance'tan alınır). Alt iznin ücreti üst
iznin limitlerinden düşer; böylece bir agent, ücretleri kullanarak sahibin parasından kendi limitini aşan bir tutar harcatamaz.

### Yükleme

| Fonksiyon | Kim çağırır | Not |
|---|---|---|
| `topUp(grantId, amount)` | iznin agent'ı | `amount` tutarını sahipten agent'a aktarır. |
| `topUpWithSig(grantId, amount, fee, feeRecipient, nonce, deadline, sig)` | herkes, agent'ın imzasıyla | Alıcı her zaman iznin agent'ıdır; gönderen parayı başka yere yönlendiremez. Limitlerden `amount + fee` düşer. |

Her yüklemede, izinden köke kadar bütün zincir kontrol edilir. Zincirdeki her izin aktif olmalı (iptal edilmemiş, süresi
dolmamış) ve iki limitinde de bu tutar kadar yer kalmış olmalıdır; yoksa işlemin tamamı geri alınır. Durum transferden önce güncellenir ve fonksiyon yeniden girişe
karşı korumalıdır.

### İptal

| Fonksiyon | Kim çağırır | Not |
|---|---|---|
| `revoke(grantId)` | sahip, iznin agent'ı ya da üstündeki herhangi bir iznin agent'ı | Kalıcıdır. İkinci kez iptal etmenin bir etkisi olmaz. |
| `revokeWithSig(grantId, signer, nonce, deadline, sig)` | herkes, yetkili bir imzacının imzasıyla | İptalden hiçbir zaman ücret alınmaz. |
| `invalidateNonce(nonce)` | herhangi bir imzacı | Verdiğin ama henüz gönderilmemiş bir imzayı geçersiz kılar. |

İptal edilen bir iznin alt izinlerini tek tek iptal etmek gerekmez: her yükleme bütün zinciri kontrol ettiği için onlar
da çalışmaz.

### Okuma

| Fonksiyon | Döndürdüğü |
|---|---|
| `getGrant(grantId)` | saklanan izin |
| `available(grantId)` | şu an, üstündeki bütün izinler de hesaba katılınca yüklenebilecek en fazla tutar (izin iptal edilmişse ya da süresi dolmuşsa 0). Sahibin bakiyesi ve allowance'ı hesaba katılmaz; onları token'dan oku. |
| `grantCount()` | son izin numarası |
| `nonceUsed(signer, nonce)` | nonce kullanılmış mı |
| `domainSeparator()` | EIP-712 alan ayıracı |
| `MAX_DEPTH()` | 4 |

---

## İmzalı mesajlar (EIP-712)

```
CreateGrant(address owner,address token,address agent,uint96 periodLimit,uint32 period,uint96 totalLimit,uint40 expiry,bool canDelegate,uint256 fee,address feeRecipient,bytes32 nonce,uint256 deadline)
CreateGrantWithPermit(address owner,address token,address agent,uint96 periodLimit,uint32 period,uint96 totalLimit,uint40 expiry,bool canDelegate,uint256 fee,address feeRecipient,uint256 permitValue,uint256 permitDeadline,uint256 permitNonce,bytes32 nonce,uint256 deadline)
CreateSubGrant(uint256 parentId,address agent,uint96 periodLimit,uint32 period,uint96 totalLimit,uint40 expiry,bool canDelegate,uint256 fee,address feeRecipient,bytes32 nonce,uint256 deadline)
TopUp(uint256 grantId,uint256 amount,uint256 fee,address feeRecipient,bytes32 nonce,uint256 deadline)
Revoke(uint256 grantId,address signer,bytes32 nonce,uint256 deadline)
```

Normal hesap (ECDSA) ve akıllı hesap (ERC-1271, EIP-7702 ile yükseltilmiş hesaplar dahil) imzaları kabul edilir. Son
tarihi geçmiş ya da nonce'u kullanılmış imza reddedilir.

---

## Olaylar

| Olay | Ne zaman |
|---|---|
| `GrantCreated(grantId, parentId, owner, agent, token, periodLimit, period, totalLimit, expiry, canDelegate)` | izin ya da alt izin oluşturulunca |
| `ToppedUp(grantId, agent, amount)` | agent'a para aktarılınca |
| `FeePaid(grantId, recipient, fee)` | ücret ödenince |
| `Revoked(grantId, by)` | izin iptal edilince |
| `NonceInvalidated(signer, nonce)` | bir imza geçersiz kılınınca |

Panelin bir izin hakkında gösterdiği her şey zincirden gelir; aynı veriyi herkes bir blok gezgininde kontrol edebilir. Oradan
nasıl iptal edileceği: [Bir izni biz olmadan durdurmak](/tr/docs/troubleshooting#bir-izni-biz-olmadan-durdurmak).

## Hatalar

| Hata | Anlamı |
|---|---|
| `InvalidParams(reason)` | hatalı parametre (agent, bitiş tarihi, dönem, limit yok, token, ücret alıcısı, permit) |
| `UnknownGrant(id)` | böyle bir izin yok |
| `GrantInactive(id)` | zincirdeki bir izin iptal edilmiş ya da süresi dolmuş |
| `NotAuthorized()` | çağıranın ya da imzacının buna yetkisi yok |
| `NotDelegable(parentId)` | üst izin, alt izin verilmesine kapalı |
| `MaxDepthExceeded()` | 4 seviyeden fazla |
| `ExceedsParent(field)` | alt izin üst izninden geniş |
| `PeriodLimitExceeded(id, available)` / `TotalLimitExceeded(id, available)` | tutar kalan limiti aşıyor; `available` ne kadar limit kaldığını gösterir |
| `ZeroAmount()` | 0 tutarlı yükleme |
| `SignatureExpired()` / `NonceAlreadyUsed()` / `InvalidSignature()` | imza sorunları |

---

## Gas

Base Sepolia'da (canlı) ve testlerde (`--isolate`) ölçüldü:

| İşlem | Gas |
|---|---|
| `createGrantWithPermit` (permit + izin + ücret; panelin gönderdiği) | canlıda ~264k |
| ücretli `topUpWithSig` | canlıda ~122k (testlerde ~102k) |
| `topUpWithSig`, agent'ın aldığı ilk USDC | canlıda ~124k |
| agent'ın kendi gönderdiği `topUp` | testlerde ~59k |
| 4 seviyeli zincirin en altından yükleme | testlerde ~137k |
| `revokeWithSig` | canlıda ~69k |

Karşılaştırma için: agent'tan satıcıya ödeme (düz EIP-3009) yaklaşık 86k gas.

---

## Allowance ve panel

USDC'nin `permit`'i allowance'ı belirli bir değere ayarlar, üstüne eklemez. Bu yüzden izin oluştururken panel, imza
anında zincirden okuyarak şu kadar allowance ister: aktif kök izinlerinin kalanları (toplam limit eksi harcanan) +
yeni iznin bütçesi + ücreti. İptal edilmiş izinler sayılmaz, böylece allowance zamanla şişmez. Allowance bütün
izinlerin ortak havuzudur; panelin her izne bütçeye eşit bir toplam limit koymasının sebebi bu.

## Testler

Sözleşmenin Foundry birim, fuzz ve invariant testleri var. Base Sepolia'daki canlı deneme gerçek test USDC'siyle
permit → imzalı izin → imzalı yükleme → limit doldu → iptal adımlarını çalıştırır. Kaynak kod Apache-2.0
lisansıyla [GitHub](https://github.com/0xAlpErTunga/allotr/tree/main/contracts)'da, Basescan ve Sourcify'da da doğrulanmış durumda.
