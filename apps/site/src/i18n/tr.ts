// Türkçe sözlük. Yapı `en.ts` ile birebir aynı olmalı (Dict tipi eksik/fazla anahtarı derlemede yakalar).
// Çeviri ilkesi: kelimesi kelimesine değil, Türkçenin akışıyla. "X ver, Y değil" gibi İngilizce kalıpları taşıma;
// "gas'sız" yerine "gas ücreti ödemeden" gibi açık ifadeler kullan. Teknik terimler (x402, USDC, MCP, agent) olduğu gibi kalır.

import type { Dict } from "./en.ts";

export const tr: Dict = {
  meta: {
    siteName: "Allotr",
    title: "Allotr: AI agent'lar için harcama kontrolü ve ödeme",
    description:
      "AI agent'larına kendi cüzdanından bir bütçe ayır; sınırları akıllı kontrat korusun, agent'lar API'lere x402 ile ödesin. Satıcılar da kripto altyapısı kurmadan agent'lardan ödeme alsın.",
  },
  nav: {
    agents: "Agent'lar",
    sellers: "Satıcılar",
    docs: "Belgeler",
    app: "Uygulamayı aç",
    language: "Dil",
    menu: "Menü",
    copy: "Kopyala",
    copied: "Kopyalandı",
    skip: "İçeriğe geç",
  },
  banner: "Şu an sadece test ağında çalışıyor (Base Sepolia, test USDC). Ana ağa bağımsız güvenlik denetiminden sonra geçilecek.",

  home: {
    hero: {
      eyebrow: "x402 ödemeleri · zincirde limitler",
      title: "Agent'ların ödeme yapsın, sınırı sen belirle.",
      lead:
        "Allotr ile AI agent'larına kendi cüzdanından bir bütçe ayırırsın; bu bütçenin aşılmasını akıllı kontrat engeller. Agent'lar API'lere açık x402 standardıyla öder. API satanlar da kripto altyapısıyla uğraşmadan her agent'tan ödeme alır.",
      ctaAgents: "Agent çalıştırıyorum",
      ctaSellers: "API satıyorum",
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
      eyebrow: "İki ayrı ürün, ikisi de isteğe bağlı",
      title: "Ödemenin hangi tarafındasın?",
      agents: {
        kicker: "Agent geliştirenler için",
        title: "Agent bütçeleri",
        body: "Agent'larına cüzdanından günlük bir harcama hakkı tanı, bunu alt agent'lar arasında paylaştır ve istediğin an tek imzayla geri al.",
        points: ["Claude, ChatGPT ve Gemini'den MCP ile kullanılır", "Agent'ların ETH tutmasına gerek yok, gas ücretini relay öder", "Büyük ödemeler senin onayını bekler"],
        cta: "Agent bütçelerine göz at",
      },
      sellers: {
        kicker: "API satanlar için",
        title: "Facilitator",
        body: "Kullandığın x402 paketiyle agent ödemelerini kabul et. Ödemeyi doğrulamak, zincirde tahsil etmek ve gas ücretini ödemek bizden.",
        points: ["Ödemeler doğrudan senin cüzdanına gelir", "Ücret: gerçek gas maliyeti × 1.25, en az 0.001 USDC", "Web kancaları ve yetkisi sınırlı API anahtarları"],
        cta: "Facilitator'a göz at",
      },
    },
    principles: {
      eyebrow: "Tasarım ilkeleri",
      title: "Paran için bize güvenmen gerekmesin diye tasarlandı.",
      items: [
        { title: "Paran cüzdanında kalır", body: "Agent'lara para yatırmazsın, sınırlı bir harcama izni verirsin. Müşteri parasını hiçbir zaman biz tutmayız." },
        { title: "Limitler zincirde", body: "Günlük ve toplam limitleri ve iznin bitiş tarihini sunucularımız değil, SpendController kontratı uygular." },
        { title: "Açık standartlar", body: "x402 v2, EIP-3009 ve EIP-712 kullanılır. Agent'lar her x402 satıcısına ödeyebilir, satıcılar her x402 istemcisinden ödeme alabilir." },
        { title: "Her parça isteğe bağlı", body: "İşlemleri kendin gönderebilir, bizim relay'imizi ya da başka birini kullanabilirsin. İstediğin zaman bırakabilirsin." },
      ],
    },
    numbers: {
      items: [
        { value: "~1 sn", label: "relay ile bakiye doldurma süresi" },
        { value: "0 ETH", label: "agent'ın ve kullanıcının ihtiyacı" },
        { value: "1 imza", label: "bir izni iptal etmek için yeterli" },
        { value: "%0", label: "satıcı ödemelerinden kesinti" },
      ],
    },
    cta: {
      title: "Test ağında hemen dene.",
      body: "Test USDC ücretsiz; kontratlar ve x402 akışı gerçek. Cüzdanını bağla, birkaç dakikada ilk agent'ına bütçe ayır.",
      primary: "Uygulamayı aç",
      secondary: "Belgeleri oku",
    },
  },

  sellers: {
    meta: { title: "Allotr facilitator: AI agent'lardan ödeme al", description: "API satıcıları için x402 facilitator'ı. Agent ödemeleri doğrudan senin cüzdanına gelir; doğrulama, tahsilat ve gas ücreti bizden." },
    hero: {
      eyebrow: "Allotr facilitator",
      title: "AI agent'lardan ödeme al, kripto altyapısıyla uğraşma.",
      lead: "x402 ara katmanını değiştirmen gerekmez, sadece facilitator adresini değiştirirsin. Ödemeleri biz doğrular, zincirde tahsil eder ve gas ücretini öderiz. Senin tarafında RPC, gas cüzdanı ya da nonce yönetimi gerekmez.",
      cta: "Panelde kur",
      secondary: "Entegrasyon kılavuzu",
    },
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
      lead: "Abonelik ya da ücretsiz kota yok. Sadece başarılı tahsilatlar için ödersin.",
      main: "gerçek gas × 1.25",
      mainNote: "başarılı tahsilat başına, en az 0.001 USDC",
      items: [
        { title: "Doğrulama", value: "Ücretsiz" },
        { title: "Başarısız ya da reddedilen tahsilat", value: "Ücretsiz" },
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
        { title: "Cüzdanını bağla", body: "Ödemelerin geleceği cüzdanı bağla. Anahtar ya da adres değişikliklerinin hepsi bu cüzdanın imzasını ister." },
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
      title: "Bir satıcının ihtiyacı olan her şey.",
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
      eyebrow: "Agent bütçeleri",
      title: "Her agent'a kendi bütçesi, cüzdanın sende.",
      lead: "Cüzdanından günlük bir harcama limiti tanı; AI aracın bu bütçeyi alt agent'lar arasında paylaştırsın, sen de her ödemeyi izle. Limiti akıllı kontrat koruduğu için ele geçirilmiş bir agent bile onu aşamaz.",
      cta: "Bütçe ayır",
      secondary: "Kurulum kılavuzu",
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
        { title: "İzni sen verirsin", body: "Hangi cüzdanı kullanırsan kullan, iki imza yeter: USDC permit ve izin. Günlük limiti, toplam limiti ve bitiş tarihini sen seçersin. ETH gerekmez." },
        { title: "AI aracın yönetir", body: "Claude, ChatGPT ya da Gemini, Allotr MCP sunucusu üzerinden görevi başlatır ve alt agent'lara pay ayırır." },
        { title: "Agent'lar satıcılara öder", body: "Küçük bir harcama cüzdanı, gas ücreti ödemeden doldurulur ve her x402 satıcısına standart imzalı transferle ödeme yapar." },
        { title: "Son söz sende", body: "Büyük ödemeler cüzdan imzanı bekler. Tek imzayla her şeyi iptal edebilirsin; kalan para sana geri döner." },
      ],
    },
    clients: {
      eyebrow: "Zaten kullandığın araçlarla",
      title: "Tek MCP adresi, sevdiğin AI aracı.",
      lead: "Allotr, OAuth destekli standart bir uzak MCP sunucusudur. Bağlayıcı olarak ekle, giriş yap ve cüzdanınla onayla.",
      urlLabel: "MCP sunucusu",
      tested: "gerçek ödemeyle denendi",
      items: ["Claude (web, masaüstü, Claude Code)", "ChatGPT masaüstü · Codex", "Gemini uygulaması"],
    },
    guards: {
      eyebrow: "Korumalar",
      title: "Katman katman koruma, en sonda kontrat.",
      items: [
        { title: "Büyük ödemelerde onay", body: "Görev bütçesinin %25'ini aşan tek ödeme cüzdan imzanı bekler; bu oranı panelden değiştirebilirsin. Onaylamazsan ödeme yapılmaz." },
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
        ["Relay ile bakiye doldurma (gas ücretini relay öder)", "tutarın %0.25'i, en az 0.003 USDC"],
        ["İzin ya da alt izin oluşturma", "0.02 USDC"],
        ["İadeler ve iptaller", "Ücretsiz"],
        ["Kendi gönderdiğin işlemler", "Ücretsiz (sadece gas)"],
      ],
      note: "Ücret, imzaladığın mesajın içinde yer alır; imzalamadan önce görürsün ve istemci belirli bir sınırın üstündeki ücreti imzalamaz. Relay imzaladığından fazlasını alamaz.",
    },
    cta: { title: "İlk agent'ına bütçe ayır.", body: "Test USDC ücretsiz. Cüzdanını bağla, küçük bir günlük limit belirle ve bağlayıcıyı ekle.", primary: "Uygulamayı aç", secondary: "Kılavuzu oku" },
  },

  docs: {
    title: "Belgeler",
    lead: "Agent geliştirenler ve API satıcıları için kılavuzlar.",
    read: "Kılavuzu oku",
    fallback: "Bu kılavuz henüz Türkçeye çevrilmedi; İngilizcesi gösteriliyor.",
    onThisPage: "Bu sayfada",
    all: "Tüm kılavuzlar",
  },

  footer: {
    tagline: "AI agent'lar için harcama kontrolü ve ödeme altyapısı.",
    product: "Ürün",
    resources: "Kaynaklar",
    status: "Durum",
    statusText: "Test ağı · Base Sepolia",
    license: "Kütüphaneler ve kontrat: Apache-2.0. Barındırılan servisler: FSL-1.1-ALv2.",
    rights: "Allotr",
  },

  notFound: { title: "Sayfa bulunamadı", body: "Aradığın sayfa yok ya da başka bir yere taşınmış.", home: "Ana sayfaya dön" },
};
