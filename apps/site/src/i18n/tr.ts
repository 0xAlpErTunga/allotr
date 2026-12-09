// Türkçe sözlük. Yapı `en.ts` ile birebir aynı olmalı (Dict tipi eksik/fazla anahtarı derlemede yakalar).
// Çeviri ilkesi: kelimesi kelimesine değil, Türkçenin akışıyla. "X ver, Y değil" gibi İngilizce kalıpları taşıma;
// "gas'sız" yerine "gas ücreti ödemeden" gibi açık ifadeler kullan. Teknik terimler (x402, USDC, MCP, agent) olduğu gibi kalır.

import type { Dict } from "./en.ts";

export const tr: Dict = {
  meta: {
    siteName: "Allotr",
    title: "Allotr: AI agent'lar için harcama kontrolü ve ödeme",
    description:
      "AI agent'larına kendi kripto cüzdanından bir bütçe ayır; sınırları akıllı kontrat korusun, agent'lar API'lere x402 ile ödesin. Satıcılar da kripto altyapısı kurmadan agent'lardan ödeme alsın.",
    // Alt text of the link preview image (public/og.png) and the Open Graph locale.
    ogAlt: "Allotr: AI agent'lar için harcama kontrolü ve ödeme",
    ogLocale: "tr_TR",
  },
  nav: {
    agents: "Agent'lar",
    sellers: "Satıcılar",
    pricing: "Fiyatlar",
    docs: "Belgeler",
    app: "Uygulamayı aç",
    language: "Dil",
    menu: "Menü",
    copy: "Kopyala",
    copied: "Kopyalandı",
    skip: "İçeriğe geç",
  },
  banner: "Şu an sadece test ağında çalışıyor (Base Sepolia, test USDC). Ana ağa bağımsız güvenlik denetiminden sonra geçilecek.",

  // Görsellerdeki kısa etiketler (bento mini arayüzleri, grafikler, şerit, katmanlı pencereler, kurulum zaman çizelgesi)
  viz: {
    layers: { panel: "Bütçeler · Allotr paneli", grant: "İzin #5", today: "Bugün", receipt: "Makbuz · Base", transfer: "USDC aktarımı", status: "onaylandı", block: "blok" , active: "etkin", revoked: "iptal", perDay: "günde 1 USDC", keys: "API anahtarları · Allotr paneli" },
    names: { r1: "arastirmaci-1", r2: "arastirmaci-2", w: "yazar" },
    principles: {
      wallet: "Cüzdanın", permission: "harcama izni", cap: "günde en fazla 1 USDC", stays: "para burada kalır",
      daily: "Günlük", total: "Toplam", expiry: "30 gün sonra biter",
      relay: "Allotr relay", self: "Kendin gönder", other: "Başka relay",
    },
    guards: {
      approve: "Onayla", reject: "Reddet", over: "görev bütçesinin %25'inden fazla", repeat: "aynı adres 5 kez alındı", paused: "duraklatıldı", share: "payın %80'i harcandı", info: "bilgi", warn: "uyarı",
      verified: "doğrulanmış", unverified: "dizinde yok", reports: "hesap bu satıcıyı bildirdi", cleaned: "temizlendi", limit: "günlük limit", reverted: "zincirde reddedildi",
    },
    features: { scope: "şuraya tahsil edebilir", denied: "izin yok", webhook: "teslim edildi", signed: "imzalı", verified: "doğrulanmış", swap: "tek adresi değiştir" },
    agentFee: { title: "Agent'ların her 10 USDC harcadığında", spent: "satıcılara", fee: "kullanım ücreti" },
    sellerChart: {
      title: "0.01 $'lık 1.000 ödemeyi almanın maliyeti",
      card: "Tipik kart ücreti", cardNote: "ödeme başına %2.9 + 0.30 $",
      allotr: "Allotr facilitator", allotrNote: "gas × 1.25, ölçülmüş",
      split: "1.60 USDC neyden oluşuyor", gas: "Ağa ödenen gas", cut: "Allotr'un %25'i",
      note: "Kart rakamı yaygın %2.9 + 0.30 $ çevrim içi tarifesiyle hesaplandı. Allotr rakamı ölçülmüş bir tahsilata dayanıyor; gas fiyatı değişir.",
    },
    setup: { email: "sen@example.com", code: "Kod gönder", wallet: "bağlandı", grant: "günde 1 · toplam 5", sigs: "2 imza · 0 ETH", key: "API anahtarı", created: "oluşturuldu" },
    pricing: {
      calcEyebrow: "Ücret hesaplayıcı", calcTitle: "Bir ayda ne ödersin?",
      calcLead: "Kaydırıcıyı agent'larının aylık harcamasına getir. Pro asıl olarak özellikler için; sadece ücretlere bakınca ayda 6 bin USDC'nin üstünde kendini çıkarır.",
      spend: "Aylık agent harcaması", payg: "Kullandıkça öde", pro: "Pro", topup: "kullanım ücreti", sub: "abonelik",
      cheaper: "daha ucuz", even: "yaklaşık aynı", note: "Ana ağ fiyatları. İzin ücreti (izin başına 0.01 USDC) ve iade alt sınırı dahil değil; iptal ve kendi gönderdiğin işlemler ücretsiz.",
      planFree: "harcananın %0.25'i", planPro: "orkestratör", agent: "alt agent",
    },
    facts: { sig: "imzalandı" },
  },
  home: {
    hero: {
      eyebrow: "Agent ödemeleri için harcama katmanı",
      title: "Agent'ların ödeme yapsın, sınırı sen belirle.",
      lead:
        "AI agent'larına kendi kripto cüzdanından bir bütçe ayır, her ödeme bu bütçenin içinde kalsın. AI aracın orkestratör olarak bu bütçeyi alt agent'ları arasında paylaştırabilir. Sınırları blokzincirdeki bir kontrat uygular: agent hata yapsa da, sunucularımız kapansa da aşılamaz.",
      ctaAgents: "Agent çalıştırıyorum",
      ctaSellers: "Ücretli API sunuyorum",
    },
    chat: {
      title: "Yeni sohbet · Claude",
      user: "Bu üç şirketi ücretli veri kaynaklarıyla karşılaştır. Bütçe 0.10 USDC, en fazla üç alt agent.",
      steps: [
        { tool: "start_task", text: "bütçe 0.10 USDC → görev #12", kind: "" },
        { tool: "allocate_budget", text: "3 alt agent: 0.05 / 0.03 / 0.02 USDC", kind: "" },
        { tool: "paid_fetch", text: "402 → 0.001 USDC ödendi · makbuz ✓", kind: "ok" },
        { tool: "paid_fetch", text: "0.04 USDC bütçenin %25'ini aşıyor → onayını bekliyor", kind: "warn" },
        { tool: "paid_fetch", text: "cüzdanınla onaylandı → 0.04 USDC ödendi ✓", kind: "ok" },
      ],
      reply: "Bitti, karşılaştırma aşağıda. 0.10 USDC'nin 0.046'sı harcandı; kalanı bütçende duruyor.",
      budget: "Görev #12 bütçesi",
      spent: "0.046 / 0.10 USDC",
    },
    why: {
      eyebrow: "Temel bilgiler",
      title: "AI agent'ları çok küçük tutarlarla ödeme yapar.",
      lead: "Bu konuda yeniysen kısaca şöyle:",
      items: [
        { title: "Kart yerine tek bir istek", body: "Kartla ödemek için agent'ın her sitede hesap açması, kart bilgisi girmesi ve çoğu zaman bir insanın onayını beklemesi gerekir. x402'de ise API fiyatını cevabında bildirir; agent ödemeyi imzalar ve aynı isteği ödemeyle birlikte tekrar gönderir. Kayıt, API anahtarı ya da kart gerekmez, ödeme o tek istekte biter ve birkaç saniyede tamamlanır." },
        { title: "Bir sentin bile altında ödemeler", body: "Bir agent tek bir API çağrısı için bir sentin onda biri kadar ödeyebilir. Kart ücretleri tek başına bundan büyük olduğu için bu ödemelerin başka bir parayla yapılması gerekir." },
        { title: "Blokzincirde dijital dolar", body: "Bu para USDC: blokzincir üzerinde dolaşan dijital bir dolar (1 USDC = 1 dolar). Allotr, transferin bir sentten çok daha ucuza mal olduğu Base ağını kullanır. Base, Ethereum'un üzerinde çalışan bir ağdır: işlemleri Ethereum'a yazılır ve güvencesini oradan alır. Şimdilik her şey bu ağın test sürümünde, ücretsiz test USDC'siyle çalışıyor.", more: "Base ve Ethereum güvenliği" },
      ],
      point: "İşin zor kısmı şu: ne zaman ödeneceğine agent karar veriyor. Allotr bu kararları senin koyduğun sınırların içinde tutar; sınırlar da modelin erişemeyeceği bir yerde, blokzincirde uygulanır.",
    },
    flow: {
      eyebrow: "Ücretli bir istek nasıl işler",
      title: "Tek istek, beş adım, yaklaşık iki saniye.",
      lead: "HTTP'de ödeme için ayrılmış bir durum kodu zaten var. x402 bu kodu kullanır; Allotr da agent'ın sadece izin verilen ödemeleri imzalamasını sağlar.",
      nodes: { agent: "Agent", policy: "Allotr limitleri", server: "Ücretli API", chain: "Base", wallet: "Satıcı cüzdanı" },
      steps: [
        { title: "Agent istek gönderir", body: "Ücretli bir uca normal bir HTTP isteği gider; diğer API çağrılarından hiçbir farkı yoktur." },
        { title: "402 Payment Required", body: "Sunucu fiyatı, hangi token'la ödeneceğini ve ödemenin gideceği adresi bildirir." },
        { title: "Önce limitler kontrol edilir", body: "Fiyat sınırı, görev bütçesi, kara liste ve satıcı kuralları, imza atılmadan <strong>önce</strong> kontrol edilir." },
        { title: "USDC ödemesi imzalanır", body: "Agent sadece o tutar için, bir kerelik bir EIP-3009 transferi imzalar. Açık hesap ya da süresiz izin oluşmaz." },
        { title: "Veri ve makbuz gelir", body: "Sunucu işi yapar, ödemeyi zincirde tahsil eder ve cevabı makbuzla birlikte gönderir." },
      ],
    },
    doors: {
      eyebrow: "İki ürün, ikisi de isteğe bağlı",
      title: "Agent bütçeleriyle başla. API'ni ücretli sunuyorsan onun için de bir ürünümüz var.",
      agents: {
        kicker: "Agent geliştirenler için",
        title: "Agent bütçeleri",
        body: "Agent'larına kripto cüzdanından günlük bir harcama hakkı tanı. Claude, ChatGPT ya da Gemini orkestratör olur: görevi başlatır, her alt agent'a pay ayırır ve harcamalarını takip eder. Hepsini istediğin an tek imzayla geri alabilirsin.",
        cta: "Agent bütçelerine göz at",
      },
      sellers: {
        kicker: "API sağlayıcıları için",
        title: "Facilitator",
        body: "Kullandığın x402 paketiyle agent ödemelerini kabul et. Ödemeyi doğrulamak, zincirde tahsil etmek ve gas ücretini ödemek bizden.",
        cta: "Facilitator'a göz at",
      },
    },
    compare: {
      eyebrow: "Sınır nerede uygulanır",
      title: "Bir agent'ın harcama limiti iki yerde tutulabilir.",
      lead: "İkisi de ekranda günlük bir limit gösterir. Fark, o limiti kimin değiştirebildiğinde ve sunucu çökerse ne olduğunda.",
      server: {
        kicker: "Sağlayıcının sunucusunda",
        rows: [
          "Para çoğunlukla agent için açılan ayrı bir cüzdana yatırılır.",
          "Limit, sağlayıcının veritabanındaki bir ayardır.",
          "Sunucu ele geçirilirse ya da hata yaparsa limit değişebilir.",
          "Güvencen, sağlayıcıya duyduğun güvendir.",
        ],
      },
      chain: {
        kicker: "Allotr: senin cüzdanın ve bir kontrat",
        rows: [
          "Para senin cüzdanında kalır; agent'ın cüzdanında sadece küçük bir tampon durur.",
          "Limit, sahibi olmayan ve değiştirilemeyen bir kontratta durur.",
          "Limiti biz de yükseltemeyiz; bunu sadece senin imzaladığın yeni bir izin yapabilir.",
          "Güvencen, kendin kontrol edebileceğin koddur.",
        ],
      },
      proof: "Kendin kontrol et",
      contract: "Kontratı blok gezgininde gör",
      doc: "Güvenlik modelini oku",
    },
    offline: {
      eyebrow: "Biz ortadan kalksak",
      title: "Sunucularımız kapansa da limitlerin yerinde kalır.",
      lead: "Allotr'un sunucuları işini kolaylaştırır: bütçeyi dağıtır, onay ister, işlemleri gönderir. Paranın güvenliği onlara bağlı değil.",
      items: [
        { title: "Limitler çalışmaya devam eder", body: "Günlük limit, toplam limit ve bitiş tarihi kontratta. Sunucu olmadan da kimse bunların üstünde harcayamaz." },
        { title: "İptal sende", body: "İzinlerini bir blok gezgininden kendin iptal edebilirsin; bunun için biraz ETH yeter." },
        { title: "En kötü durum sınırlı", body: "Bir anahtar çalınsa bile kayıp, verdiğin iznin günlük ve toplam limitini aşamaz." },
      ],
      viz: { servers: "Allotr sunucuları", up: "çevrimiçi", down: "çevrimdışı", wallet: "Senin cüzdanın", daily: "günlük limit", attempt: "1.50 USDC çekme denemesi", rejected: "kontrat reddetti: limit aşılıyor", revoke: "iptal · tek imza" },
    },
    principles: {
      eyebrow: "Tasarım ilkeleri",
      title: "Açık standartlar, isteğe bağlı parçalar.",
      items: [
        { title: "Açık standartlar", body: "x402 v2, EIP-3009 ve EIP-712 kullanılır. Agent'lar her x402 satıcısına ödeyebilir, satıcılar her x402 istemcisinden ödeme alabilir." },
        { title: "Her parça isteğe bağlı", body: "İşlemleri kendin gönderebilir, bizim relay'imizi ya da başka birini kullanabilirsin. İstediğin zaman bırakabilirsin." },
      ],
    },
    numbers: {
      eyebrow: "Rakamlarla",
      title: "Kripto tarafı arka planda kalır.",
      lead: "Gas, anahtarlar ve zincir işlemleri Allotr'da ve kontratta. Fark edeceğin birkaç sayı şunlar.",
      items: [
        { value: "~1 sn", label: "Relay ile bakiye doldurma" },
        { value: "0 ETH", label: "Senin ve agent'larının ihtiyacı" },
        { value: "1 imza", label: "Bir izni iptal etmek için" },
        { value: "%0", label: "Satıcı ödemelerinden kesinti" },
      ],
    },
    cta: {
      title: "Test ağında hemen dene.",
      body: "Test USDC ücretsiz; kontratlar ve x402 akışı gerçek. Kripto cüzdanını bağla, birkaç dakikada ilk agent'ına bütçe ayır.",
      primary: "Uygulamayı aç",
      secondary: "Belgeleri oku",
    },
  },

  sellers: {
    meta: { title: "Allotr facilitator: AI agent'lardan ödeme al", description: "API sağlayıcıları için x402 facilitator'ı. Agent ödemeleri doğrudan senin cüzdanına gelir; doğrulama, tahsilat ve gas ücreti bizden." },
    hero: {
      eyebrow: "Allotr facilitator",
      title: "AI agent'lardan ödeme al, kripto altyapısıyla uğraşma.",
      lead: "x402 ara katmanını değiştirmen gerekmez, sadece facilitator adresini değiştirirsin. Ödemeleri biz doğrular, zincirde tahsil eder ve gas ücretini öderiz. Senin tarafında RPC, gas cüzdanı ya da nonce yönetimi gerekmez.",
      cta: "Panelde kur",
      secondary: "Entegrasyon kılavuzu",
    },
    log: { title: "facilitator.allotr.xyz · tahsilatlar", valid: "geçerli", settled: "tahsil edildi", fee: "ücret", required: "ödeme gerekli", live: "canlı" },
    flow: {
      eyebrow: "Doğrula, işi yap, tahsil et",
      title: "Sen işini yap, zincir tarafı bizde.",
      lead: "Varsayılan x402 sırası hem agent'ı hem seni korur: başarısız bir istek için para alınmaz.",
      steps: [
        { title: "Doğrulama", body: "Sunucun imzalı ödemeyi <code>/verify</code>'a gönderir; imza, tutar, bakiye ve nonce kontrol edilir. Doğrulama ücretsizdir." },
        { title: "İşin yapılması", body: "Handler'ına sadece geçerli ödemeler ulaşır. Kodun ve fiyatların aynen kalır." },
        { title: "Tahsilat", body: "İş başarılıysa sunucun API anahtarıyla <code>/settle</code>'ı çağırır ve transfer zincire gönderilir. Gas ücretini biz öderiz." },
        { title: "Para doğrudan sana gelir", body: "USDC agent'tan senin <code>payTo</code> adresine geçer. Allotr parayı tutmaz ve ödemeden kesinti yapmaz." },
      ],
      nodes: { you: "Senin API'n", fac: "Allotr facilitator", chain: "Base", wallet: "Senin cüzdanın", agent: "Agent" },
    },
    pricing: {
      eyebrow: "Fiyat",
      title: "Gerçek gas maliyeti, üstüne %25.",
      lead: "Kart, ön ödeme ya da abonelik yok. Sadece başarılı tahsilatlar için ödersin; ücret sonradan, senin koyduğun limitli bir izinden toplu çekilir.",
      main: "gerçek gas × 1.25",
      mainNote: "başarılı tahsilat başına, en az 0.001 USDC",
      items: [
        { title: "Doğrulama", value: "Ücretsiz" },
        { title: "Başarısız ya da reddedilen tahsilat", value: "Ücretsiz" },
        { title: "Kart ya da ön ödeme", value: "Gerekmez" },
        { title: "Ödeme tutarı", value: "Tamamı senin" },
      ],
      example: {
        title: "Örnek: 1.000 tahsilat",
        rows: [
          ["Ağa ödenen gas (tanesi yaklaşık 0.00128 USDC)", "1.28 USDC"],
          ["Allotr'un %25 payı", "0.32 USDC"],
          ["Senin ödediğin toplam (tahsilat başına yaklaşık 0.0016 USDC)", "1.60 USDC"],
        ],
        note: "Ölçülmüş bir tahsilata dayanır (Base'de yaklaşık 86 bin gas). Gas fiyatı değiştikçe rakamlar da değişir. Gas maliyeti 0.0008 USDC'nin altına inerse en az 0.001 kuralı geçerli olur ve 1.000 tahsilat 1 USDC tutar.",
      },
      note: "Ücretler küçük bir borç olarak birikir ve limitlerini senin seçtiğin, zincirdeki bir ücret izninden toplu olarak çekilir. İzin tükenir ya da süresi dolarsa, yenisini verene kadar yeni tahsilatlar durur. Kart ya da fatura gerekmez.",
    },
    setup: {
      eyebrow: "Kurulum",
      title: "Dört adımda yayında.",
      steps: [
        { title: "Giriş yap", body: "app.allotr.xyz'de e-posta kodu, Google ya da cüzdanınla giriş yap." },
        { title: "Cüzdanını bağla", body: "Ödemelerin geleceği kripto cüzdanını bağla. Anahtar ya da adres değişikliklerinin hepsi bu cüzdanın imzasını ister." },
        { title: "Ücret izni ver", body: "İki imza yeter, ETH gerekmez. Günlük ve toplam limiti sen belirlersin (panel 1 ve 5 USDC önerir). İzin sadece ücret çekmeye yarar ve istediğin an iptal edebilirsin." },
        { title: "API anahtarı oluştur", body: "Anahtarı <code>/settle</code> isteklerine ekle. Bu anahtarla sadece izin verdiğin adreslere tahsilat yapılabilir." },
      ],
    },
    code: {
      eyebrow: "Entegrasyon",
      title: "Adresi değiştir, başlığı ekle.",
      lead: "Resmi <code>@x402/hono</code> paketleriyle denendi. Başka dillerde de aynı standart HTTP arayüzü kullanılır.",
    },
    features: {
      eyebrow: "Neler dahil",
      title: "Tahsilatın ötesinde.",
      items: [
        { title: "Yetkisi sınırlı API anahtarları", body: "Anahtar sızsa bile sadece senin izin verdiğin adreslere tahsilat yapılabilir. Tek tıkla iptal edebilirsin." },
        { title: "İmzalı web kancaları", body: "Tahsilat, hata ve ücret çekimi bildirimleri HMAC ile imzalanır; ulaşmazsa bir gün boyunca yeniden denenir." },
        { title: "Doğrulanmış satıcı dizini", body: "Alan adının ve ödeme adresinin sana ait olduğunu kanıtla, sadece doğrulanmış satıcılara ödeyen agent'lar da sana ödeyebilsin. Ücretsiz." },
        { title: "Standart x402 v2", body: "Agent'ların bizi tanıması gerekmez. Facilitator değiştirmek istersen tek yapman gereken adresi değiştirmek." },
      ],
    },
    cta: { title: "Agent ödemelerini kabul etmeye hazır mısın?", body: "Test ağında birkaç dakikada kurabilirsin. Ana ağ güvenlik denetiminden sonra açılacak.", primary: "Paneli aç", secondary: "Kılavuzu oku" },
  },

  agents: {
    meta: { title: "Agent'lar için Allotr: cüzdanından ayrılan, zincirde korunan bütçeler", description: "AI agent'larına kendi cüzdanından harcama limiti tanı, alt agent'lara paylaştır ve Claude, ChatGPT ya da Gemini üzerinden x402 API'lerine öde." },
    hero: {
      eyebrow: "Agent bütçeleri ve orkestrasyon",
      title: "Her agent'a kendi bütçesi, cüzdanın sende.",
      lead: "Kripto cüzdanından günlük bir harcama limiti tanı, işi AI aracın orkestratör olarak yürütsün: bütçeyi alt agent'lara böler, işi biten agent'ın kalan payını ihtiyacı olana aktarır; sen de her ödemeyi izlersin. Limiti akıllı kontrat koruduğu için ele geçirilmiş bir agent bile onu aşamaz.",
      cta: "Bütçe ayır",
      secondary: "Kurulum kılavuzu",
    },
    demo: {
      title: "Bütçeler · Allotr paneli",
      grant: "İzin #5",
      grantNote: "günde 1 USDC · 30 gün",
      today: "Bugün harcanan",
      task: "Görev #12",
      orchestrator: "orkestratör: Claude",
      agents: [["arastirmaci-1", "0.030", "0.021"], ["arastirmaci-2", "0.030", "0.012"], ["yazar", "0.020", "0.004"]],
      payments: [["arastirmaci-1", "weather.example", "0.001"], ["arastirmaci-2", "prices.example", "0.002"], ["yazar", "translate.example", "0.001"]],
    },
    tree: {
      eyebrow: "Katmanlı bütçeler",
      title: "Cüzdanından alt agent'lara, her adımda daha dar.",
      lead: "Bir izin alt izinlere bölünebilir ama hiçbir zaman genişletilemez. Kontrat her doldurmada zincirin tüm halkalarını kontrol eder.",
      nodes: {
        wallet: "Cüzdanın",
        walletNote: "para burada kalır",
        grant: "İzin",
        grantNote: "günde 1 USDC · 30 gün",
        orchestrator: "Orkestratör",
        orchestratorNote: "AI aracın",
        sub: "Alt agent",
        share: "pay",
        seller: "→ x402 satıcı",
        refund: "↩ iade",
        revoke: "iptal · 1 imza",
        approve: "onay · cüzdan",
      },
      steps: [
        { title: "İzni sen verirsin", body: "Hangi kripto cüzdanını kullanırsan kullan, iki imza yeter: USDC permit ve izin. Günlük limiti, toplam limiti ve bitiş tarihini sen seçersin. ETH gerekmez." },
        { title: "AI aracın yönetir", body: "Claude, ChatGPT ya da Gemini, Allotr MCP sunucusu üzerinden görevi başlatır ve alt agent'lara pay ayırır." },
        { title: "Agent'lar satıcılara öder", body: "Küçük bir harcama cüzdanını relay doldurur ve gas'ını öder; cüzdan her x402 satıcısına standart imzalı transferle ödeme yapar." },
        { title: "Son söz sende", body: "Büyük ödemeler cüzdan imzanı bekler. Tek imzayla her şeyi iptal edebilirsin; kalan para sana geri döner." },
      ],
    },
    clients: {
      eyebrow: "Zaten kullandığın araçlarla",
      title: "Tek MCP adresi, sevdiğin AI aracı.",
      lead: "Allotr, OAuth destekli standart bir uzak MCP sunucusudur. Bağlayıcı olarak ekle, giriş yap ve kripto cüzdanınla onayla.",
      urlLabel: "MCP sunucusu",
      tested: "gerçek ödemeyle denendi",
      items: ["Claude (web, masaüstü, Claude Code)", "ChatGPT masaüstü · Codex", "Gemini uygulaması"],
    },
    guards: {
      eyebrow: "Korumalar",
      title: "Katman katman koruma, en sonda kontrat.",
      proof: "Son katmanı kendin kontrol et",
      contract: "Kontratı blok gezgininde gör",
      items: [
        { title: "Büyük ödemelerde onay", body: "Görev bütçesinin %25'ini aşan tek ödeme cüzdan imzanı bekler. Varsayılan açık; oranı değiştirebilir ya da panelden kapatabilirsin. Onaylamazsan ödeme yapılmaz." },
        { title: "Olağandışı davranış uyarısı", body: "Aynı şeyi tekrar tekrar satın alan, payını aşan ya da riskli satıcılara ödemeye çalışan alt agent'lar işaretlenir, gerekirse durdurulur." },
        { title: "Doğrulanmış satıcı modu", body: "İstersen sadece alan adını ve ödeme adresini Allotr dizininde kanıtlamış satıcılara ödeme yapılır." },
        { title: "Ortak itibar", body: "Parayı alıp hizmeti vermeyen satıcılar, zincirdeki kanıta dayanarak tüm hesaplar için işaretlenir." },
        { title: "Prompt injection'a karşı", body: "Satıcılardan gelen liste ve hata metinleri temizlenir. Ödeme limitleri modelin kararına bağlı değildir." },
        { title: "Zincirde limitler", body: "Önceki katmanlarda ne olursa olsun, kontrat cüzdanından verdiğin izinden fazla para çıkmasına izin vermez." },
      ],
    },
    fees: {
      eyebrow: "Ücretler",
      title: "Az sayıda, imzadan önce belli ücretler.",
      rows: [
        ["Kullanım ücreti (izninden agent'ın cüzdanına doldurmaları Allotr gönderir, gas'ı Allotr öder)", "Agent'larının harcadığının %0.25'i, en az ücret yok: her 10 USDC için 0.025 USDC. Cüzdanda bekleyen ya da sana iade edilen paraya ücret düşmez. Ücret bir sonraki doldurmada, durdurursan iadeden alınır."],
        ["Harcama izni verme", "İzin başına bir kez 0.01 USDC (zincirde alt izin de aynı). Görev bütçesi vermek ve alt agent'lara pay ayırmak ücretsiz."],
        ["İptaller", "Ücretsiz"],
        ["İadeler", "Son iadeden beri ödenen ücretler 0.01 USDC'ye ulaştıysa ücretsiz (4 USDC harcama, Pro'da 10). Altındaysa aradaki fark iadeden düşülür: doldurmanın ve iadenin gas'ını Allotr öder. Geçmiş harcamanın ödenmemiş ücreti varsa o da düşülür."],
        ["Kendi gönderdiğin işlemler", "Ücretsiz (sadece gas)"],
      ],
      note: "Ücret, imzaladığın mesajın içinde yer alır; imzalamadan önce görürsün ve istemci belirli bir sınırın üstündeki ücreti imzalamaz. Relay imzaladığından fazlasını alamaz.",
    },
    cta: { title: "İlk agent'ına bütçe ayır.", body: "Test USDC ücretsiz. Kripto cüzdanını bağla, küçük bir günlük limit belirle ve bağlayıcıyı ekle.", primary: "Uygulamayı aç", secondary: "Kılavuzu oku" },
  },

  pricing: {
    meta: { title: "Allotr fiyatlandırma: agent bütçeleri ve facilitator", description: "Agent bütçeleri abonelik olmadan ve işlem sınırı olmadan çalışır. Pro, ayda 9 USDC'ye orkestratör, harcama geçmişi ve ortak itibar ağını ekler. Facilitator: gerçek gas × 1.25." },
    hero: {
      eyebrow: "Fiyatlandırma",
      title: "Kullandığın kadar öde, daha fazlası gerekince abone ol.",
      lead: "Agent bütçeleri abonelik olmadan ve işlem sınırı olmadan çalışır; süregelen tek ücret agent'larının harcadığının %0.25'i (bir sonraki doldurmada ya da iadede alınır, en az ücret yok). Pro; orkestratörü, harcama geçmişini ve ortak itibar ağını ekler.",
    },
    testnet: "Allotr test ağındayken her şey ücretsiz ve test USDC ile ödenir. Bu fiyatlar ana ağa geçince geçerli olacak.",
    plans: {
      free: { name: "Kullandıkça öde", price: "0", unit: "USDC / ay", note: "Abonelik ve işlem sınırı yok. Sadece aşağıdaki ücretleri ödersin.", cta: "Başla" },
      pro: { name: "Pro", price: "9", unit: "USDC / ay", note: "Her ay kripto cüzdanından, istediğin an iptal edebileceğin bir izinle ödenir. Kart gerekmez.", cta: "Pro ile başla", badge: "Orkestrasyon için" },
    },
    compare: {
      title: "Paketlerde neler var",
      groups: [
        {
          name: "Ücretler",
          rows: [
            ["Kullanım ücreti (doldurmaları relay gönderir, gas'ı o öder)", "harcananın %0.25'i", "harcananın %0.10'u"],
            ["Harcama izni verme (izin başına bir kez)", "0.01 USDC", "0.01 USDC"],
            ["İade alt sınırı (her doldurma → iade döngüsü en az 0.01 USDC ücret öder)", "4 USDC harcamadan sonra ek ücret yok", "10 USDC harcamadan sonra ek ücret yok"],
            ["İptaller ve kendi gönderdiğin işlemler", "Ücretsiz", "Ücretsiz"],
            ["İşlem sayısı", "Sınırsız", "Sınırsız"],
          ],
        },
        {
          name: "Her pakette",
          rows: [
            ["Zincirde limitler: günlük, toplam ve bitiş tarihi", "yes", "yes"],
            ["Claude, ChatGPT ve Gemini için barındırılan MCP sunucusu", "yes", "yes"],
            ["Büyük ödemelerde onay", "yes", "yes"],
            ["Kendi kara listen ve güvenli istek", "yes", "yes"],
          ],
        },
        {
          name: "Pro",
          rows: [
            ["Orkestratör: kendi payı olan alt agent'lar", "no", "yes"],
            ["Aynı anda birden çok görev", "no", "yes"],
            ["Alt agent'larda olağandışı davranış uyarıları", "no", "yes"],
            ["Panelde harcama geçmişi", "no", "yes"],
            ["Ortak itibar ağı ve doğrulanmış satıcı modu", "no", "yes"],
          ],
        },
      ],
    },
    facilitator: {
      eyebrow: "API sağlayıcıları için",
      title: "Facilitator: abonelik yok, tahsilat başına ücret.",
      lead: "Sadece başarılı tahsilatlar için ödersin. Ücretler, limitlerini senin seçtiğin bir ücret izninden toplu olarak çekilir.",
      main: "gerçek gas × 1.25",
      mainNote: "başarılı tahsilat başına, en az 0.001 USDC",
      items: [["Doğrulama", "Ücretsiz"], ["Başarısız ya da reddedilen tahsilat", "Ücretsiz"], ["Abonelik", "Yok"], ["Ödeme tutarı", "Tamamı senin"]],
      cta: "Facilitator'a göz at",
    },
    faq: {
      title: "Sorular",
      items: [
        { q: "Kullanım ücreti ne için?", a: "Doldurmaları relay gönderir ve gas'ını öder; böylece ne senin ne de agent'larının ETH tutması gerekir. Ücret sadece agent'larının gerçekten harcadığı paradan alınır; cüzdanda bekleyen ya da sana dönen paradan alınmaz. Doldurmaları kendin gönderirsen ücret yoktur." },
        { q: "Pro nasıl ödenir?", a: "Kripto cüzdanından Allotr'a ayda 9 USDC'lik bir izin verirsin, ücret ayda bir çekilir. İstediğin zaman panelden iptal edebilirsin: Pro ödenmiş ayın sonuna kadar sürer, başka ödeme çekilmez." },
        { q: "Pro'yu bırakırsam agent'larıma ne olur?", a: "Kullandıkça öde paketiyle çalışmaya devam ederler. Alt agent payları, geçmiş ve itibar özellikleri kapanır; izinlerin, limitlerin ve iadeler değişmez." },
        { q: "Harcamayı her zaman ücretsiz durdurabilir miyim?", a: "Evet. İptal her pakette ücretsiz; agent'larının harcamasını istediğin an durdurabilirsin. Agent'ın cüzdanında kalan parayı geri almak da son iadeden beri ödenen ücretler 0.01 USDC'ye ulaştıysa ücretsiz; altındaysa aradaki fark iadeden düşülür." },
      ],
    },
  },

  docs: {
    title: "Belgeler",
    lead: "Agent geliştirenler ve API sağlayıcıları için kılavuzlar.",
    read: "Kılavuzu oku",
    fallback: "Bu kılavuz henüz Türkçeye çevrilmedi; İngilizcesi gösteriliyor.",
    onThisPage: "Bu sayfada",
    all: "Tüm kılavuzlar",
    groups: { agents: "Agent bütçeleri", sellers: "API sağlayıcıları", reference: "Teknik başvuru" },
  },

  footer: {
    tagline: "AI agent'lar için harcama kontrolü ve ödeme altyapısı.",
    product: "Ürün",
    resources: "Kaynaklar",
    agentGuide: "Agent kılavuzu",
    sellerGuide: "Satıcı kılavuzu",
    security: "Güvenlik",
    status: "Durum",
    statusText: "Test ağı · Base Sepolia",
    license: "Kütüphaneler ve kontrat: Apache-2.0. Barındırılan servisler: FSL-1.1-ALv2.",
    rights: "Allotr",
    legal: "Yasal",
    privacy: "Gizlilik",
    terms: "Kullanım koşulları",
  },

  notFound: { title: "Sayfa bulunamadı", body: "Aradığın sayfa yok ya da başka bir yere taşınmış.", home: "Ana sayfaya dön" },
};
