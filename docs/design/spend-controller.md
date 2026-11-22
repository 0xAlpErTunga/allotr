# SpendController — tasarım (taslak, 2026-11-22)

Kullanıcının cüzdanındaki paraya dokunmadan agent'lara **limitli, iptal edilebilir, hiyerarşik** harcama izni veren
kontrat. Karma modelin "doldurma" adımını yapar: para kullanıcının cüzdanından **doğrudan** agent'ın harcama
cüzdanına gider; satıcılara ödemeler oradan standart EIP-3009 ile yapılır (x402 uyumlu). Kontrat para tutmaz.

## Akış

```
Kurulum (bir kez, kullanıcı ETH tutmadan):
  1. USDC.permit(owner → SpendController, toplam bütçe)          ← kullanıcı imzası, relay gönderir
  2. createGrantWithSig(izin parametreleri, kullanıcı imzası)     ← relay gönderir

Doldurma (gerektiğinde, agent ETH tutmadan):
  agent: TopUp(grantId, amount, nonce, deadline) imzalar → relay topUp(...) gönderir
  kontrat: izin + tüm üst izinler geçerli mi, limitler aşılıyor mu → USDC.transferFrom(owner → agent, amount)

İptal: kullanıcı revoke(grantId) (ya da permit/approve'u sıfırlar). Üst izin iptal edilince alt izinler de geçersiz.
```

## Veri

```solidity
struct Grant {
    // değişmez
    address owner;        // parayı veren kullanıcı (kök izinde imzalayan; alt izinde kökten devralınır)
    address agent;        // doldurmanın tek alıcısı ve doldurma isteğini imzalayan adres
    address token;        // ör. USDC
    bytes32 parent;       // kök izinde 0
    uint96  periodLimit;  // dönem başına en fazla (0 = dönemsel limit yok)
    uint32  period;       // saniye (ör. 86400)
    uint96  totalLimit;   // izin boyunca toplam en fazla (0 = yok)
    uint64  expiry;       // bu andan sonra geçersiz (ZORUNLU)
    bool    canDelegate;  // agent alt izin oluşturabilir mi (orkestratör)
    bool    revoked;
    // durum: üç sayaç tek depolama alanında (96 + 96 + 64 bit) → doldurma başına tek yazım
    uint96  spent;        // toplam doldurulan
    uint96  spentInPeriod;
    uint64  periodStart;
}
```

## Kurallar (kontratın zorunlu kıldıkları)

1. **Para sadece `grant.agent`'a gider.** Doldurma isteğinde alıcı parametresi yoktur.
2. **Limitler:** doldurma; dönemsel limit, toplam limit ve bitiş tarihinin hepsini geçmeli. Bitiş tarihi zorunlu;
   dönemsel ve toplam limitten en az biri dolu olmalı (ikisi birlikte de olur: "günde 1, 30 günde toplam 10").
   **Doldurma başına üst sınır kontratta YOK** (karar 2026-11-22): saldırgan aynı dönemde art arda küçük doldurmalarla
   aynı parayı çekeceği için dönem başına en kötü kaybı değiştirmez. Bu sınır relay'de (bütçe hizmeti `maxTopUp`) ve
   istemcide (harcama cüzdanı `maxTopUp`) uygulanır; agent kodundaki bir hatanın dev doldurma istemesine karşı korur.
3. **Hiyerarşi:** alt iznin her limiti üst iznin limitinden küçük ya da eşit, bitişi üst iznin bitişinden önce olmalı.
   Alt izinden yapılan doldurma **tüm üst izinlerin** sayaçlarına da işlenir (alt agent, orkestratörün limitini
   aşarak harcayamaz). Derinlik en fazla 4 (gas sınırı).
4. **İptal:** sahibi ya da herhangi bir üst iznin agent'ı iptal edebilir. Doldurmada bütün zincir kontrol edilir; zincirde
   iptal edilmiş ya da süresi dolmuş bir halka varsa doldurma reddedilir.
5. **İmzalar:** EIP-712 (alan: ad, sürüm, chainId, kontrat adresi), agent başına nonce, son geçerlilik zamanı.
   Akıllı cüzdan sahipleri için ERC-1271 (OpenZeppelin `SignatureChecker`). Agent `msg.sender` olarak doğrudan da çağırabilir.
6. **Token güvenliği:** `SafeERC20.safeTransferFrom`, durum güncellemesi transferden önce (CEI) + `nonReentrant`.
7. **Değiştirilemez:** yönetici, duraklatma ya da yükseltme yok. Yeni sürüm = yeni adres.

## Kontratın YAPMADIKLARI

- Satıcılara ödeme (bu, harcama cüzdanından EIP-3009 ile yapılır).
- İade (agent'ın EIP-3009 imzasıyla relay `/refund` gönderir).
- Ücret alma (relay ücreti olacaksa kontrat dışında).

## Gas hedefi

Kök izinden doldurma ~70–100k gas (bugünkü delegasyon yolu ~400k). Her alt izin halkası 1 okuma + 1 sayaç yazımı ekler.
Gerçek değerler `forge test --gas-report` ile ölçülecek.

## Test planı

- Birim: her kural için olumlu/olumsuz durum (limit sınırında tam eşitlik, dönem dönümü, iptal, süre, imza yeniden kullanımı,
  yanlış zincir/kontrat imzası, ERC-1271 sahip).
- Fuzz: rastgele tutar/zaman dizilerinde hiçbir dönemde `spentInPeriod ≤ periodLimit`, her zaman `spent ≤ totalLimit`.
- Invariant: her izin için toplam doldurulan ≤ üst izinlerinin her birinin limitleri; kontratın token bakiyesi hep 0.
- Base Sepolia'da canlı deneme + bugünkü delegasyon yoluyla gas karşılaştırması.
- Gerçek paradan önce bağımsız denetim.
