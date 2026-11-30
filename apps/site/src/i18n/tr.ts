// Türkçe sözlük. Yapı `en.ts` ile birebir aynı olmalı (Dict tipi eksik/fazla anahtarı derlemede yakalar).

import type { Dict } from "./en.ts";

export const tr: Dict = {
  meta: {
    siteName: "Allotr",
    title: "Allotr: AI agent'lar için harcama kontrolü ve ödeme",
    description:
      "AI agent'larına kendi cüzdanından, zincirde uygulanan bir bütçe ver; API'lere x402 ile ödesinler. Satıcılar kripto altyapısı kurmadan agent'lardan ödeme alır.",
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
  banner: "Sadece test ağı (Base Sepolia, test USDC). Ana ağ, bağımsız güvenlik denetiminden sonra.",

  home: {
    hero: {
      eyebrow: "x402 ödemeleri · zincirde limitler",
      title: "Agent'ların ödeme yapabilir. Senin koyduğun sınırlar içinde.",
      lead:
        "Allotr, AI agent'larına kendi cüzdanından bir bütçe verir; sınırları akıllı kontrat uygular. Agent'lar API'lere açık x402 standardıyla öder. Satıcılar da kripto altyapısıyla uğraşmadan her agent'tan ödeme alır.",
      ctaAgents: "Agent çalıştırıyorum",
      ctaSellers: "API satıyorum",
    },
    flow: {
      eyebrow: "Ücretli bir istek nasıl işler",
      title: "Tek istek. Beş adım. Yaklaşık iki saniye.",
      lead: "HTTP'de ödeme için zaten bir durum kodu var. x402 onu kullanır; Allotr da agent'ın imzalamaması gereken hiçbir şeyi imzalamamasını sağlar.",
      nodes: { agent: "Agent", policy: "Allotr limitleri", server: "Ücretli API", chain: "Base", wallet: "Satıcı cüzdanı" },
      steps: [
        { title: "Agent ister", body: "Ücretli bir uca sıradan bir HTTP isteği; diğer API çağrılarından farksız." },
        { title: "402 Payment Required", body: "Sunucu fiyatını, token'ı ve ödenecek adresi bildirir." },
        { title: "Önce limitler kontrol edilir", body: "Fiyat sınırı, görev bütçesi, kara liste ve satıcı kuralları, bir şey imzalanmadan <strong>önce</strong> çalışır." },
        { title: "İmzalı USDC ödemesi", body: "Agent tam o tutar için, tek seferlik bir EIP-3009 transferi imzalar. Açık hesap ya da genel izin yok." },
        { title: "Veri ve makbuz", body: "Sunucu işi yapar, zincirde tahsil eder ve cevabı makbuzla birlikte döner." },
      ],
    },
    doors: {
      eyebrow: "İki ürün, ikisi de isteğe bağlı",
      title: "Ödemenin hangi tarafındasın?",
      agents: {
        kicker: "Agent geliştirenler için",
        title: "Agent bütçeleri",
        body: "Agent'larına cüzdanından günlük bir harçlık ver. Alt agent'lara böl. Tek imzayla geri al.",
        points: ["MCP ile Claude, ChatGPT ve Gemini'den çalışır", "Agent'lar ETH tutmaz: gas'sız doldurma", "Büyük ödemelerde onay"],
        cta: "Agent bütçelerini incele",
      },
      sellers: {
        kicker: "API satanlar için",
        title: "Facilitator",
        body: "Zaten kullandığın x402 paketiyle agent ödemelerini kabul et. Doğrulamayı, tahsilatı ve gas'ı biz üstleniriz.",
        points: ["Ödemeler doğrudan senin cüzdanına", "Gerçek gas × 1.25, 0.001 USDC'den başlayarak", "Web kancaları ve kapsamlı API anahtarları"],
        cta: "Facilitator'ı incele",
      },
    },
    principles: {
      eyebrow: "Tasarım ilkeleri",
      title: "Paran için bize güvenmek zorunda kalmayasın diye.",
      items: [
        { title: "Paran sende kalır", body: "Para cüzdanında durur. Agent'lar mevduat değil, sınırlı bir izin alır. Müşteri parasını hiçbir zaman tutmayız." },
        { title: "Limitler zincirde", body: "Günlük ve toplam limitleri ve bitiş tarihini sunucularımız değil SpendController kontratı uygular." },
        { title: "Açık standartlar", body: "x402 v2, EIP-3009, EIP-712. Agent'lar her x402 satıcısına öder; satıcılar her x402 istemcisini kabul eder." },
        { title: "Her parça isteğe bağlı", body: "İşlemleri kendin gönder, bizim relay'imizi ya da başkasını kullan. İstediğin an ayrıl." },
      ],
    },
    numbers: {
      items: [
        { value: "~1 sn", label: "relay ile gas'sız doldurma" },
        { value: "0 ETH", label: "agent'lar ve kullanıcılar için gereken" },
        { value: "1 imza", label: "bir izni iptal etmek için" },
        { value: "%0", label: "satıcı ödemelerinden kesinti" },
      ],
    },
    cta: {
      title: "Test ağında bugün başla.",
      body: "Ücretsiz test USDC, gerçek kontratlar, gerçek x402. Cüzdanını bağla, birkaç dakikada ilk agent'ına bütçe ver.",
      primary: "Uygulamayı aç",
      secondary: "Belgeleri oku",
    },
  },

  sellers: {
    meta: { title: "Allotr facilitator: AI agent'lardan ödeme al", description: "API satıcıları için x402 facilitator'ı. Agent ödemeleri doğrudan senin cüzdanına gider; doğrulama, tahsilat ve gas bizden." },
    hero: {
      eyebrow: "Allotr facilitator",
      title: "AI agent'lardan ödeme al. Kripto altyapısını atla.",
      lead: "x402 ara katmanın aynı kalır, tek bir adres değişir. Ödemeleri biz doğrular, zincirde tahsil eder ve gas'ı öderiz. Senin tarafında RPC, gas cüzdanı ya da nonce yönetimi yok.",
      cta: "Panelde kur",
      secondary: "Entegrasyon kılavuzu",
    },
    flow: {
      eyebrow: "Doğrula, işi yap, tahsil et",
      title: "İşi sen yaparsın. Zinciri biz hallederiz.",
      lead: "Varsayılan x402 sırası hem agent'ı hem seni korur: başarısız istek asla ücretlendirilmez.",
      steps: [
        { title: "Doğrula", body: "Sunucun imzalı ödemeyi <code>/verify</code>'a iletir: imza, tutar, bakiye ve nonce kontrol edilir. Ücretsiz." },
        { title: "İşi yap", body: "Handler'ına sadece geçerli ödeme ulaşır. Kodun ve fiyatların olduğu gibi kalır." },
        { title: "Tahsil et", body: "Başarılıysa API anahtarınla <code>/settle</code> transferi zincire gönderir. Gas'ı biz öderiz." },
        { title: "Para doğrudan sana", body: "USDC agent'tan senin <code>payTo</code> adresine geçer. Allotr onu hiç tutmaz, içinden bir şey almaz." },
      ],
      nodes: { you: "Senin API'n", fac: "Allotr facilitator", chain: "Base", wallet: "Senin cüzdanın", agent: "Agent" },
    },
    pricing: {
      eyebrow: "Fiyat",
      title: "Gas'ı öde, üstüne çeyreği.",
      lead: "Abonelik yok, ücretsiz kota oyunları yok. Sadece başarılı tahsilat için ödersin.",
      main: "gerçek gas × 1.25",
      mainNote: "başarılı tahsilat başına, en az 0.001 USDC",
      items: [
        { title: "Doğrulama", value: "Ücretsiz" },
        { title: "Başarısız ya da reddedilen tahsilat", value: "Ücretsiz" },
        { title: "Ödeme tutarın", value: "%100 senin" },
      ],
      note: "Ücretler küçük bir borç olarak birikir ve verdiğin sınırlı, zincir üstü ücret izninden toplu çekilir. Kart yok, fatura yok.",
    },
    setup: {
      eyebrow: "Kurulum",
      title: "Dört adımda yayında.",
      steps: [
        { title: "Giriş yap", body: "app.allotr.xyz'de e-posta kodu, Google ya da cüzdanla." },
        { title: "Cüzdanını bağla", body: "Ödemeleri alan cüzdan. Her anahtar ya da adres değişikliği onun imzasını ister." },
        { title: "Ücret izni ver", body: "İki imza, ETH yok. Sadece ücret çekebilir, günlük ve toplam sınırlı, iptal edilebilir." },
        { title: "API anahtarı oluştur", body: "<code>/settle</code> isteklerine ekle. Sadece izinli adreslerine tahsilat yapabilir." },
      ],
    },
    code: {
      eyebrow: "Entegrasyon",
      title: "Bir adresi değiştir. Bir başlık ekle.",
      lead: "Resmi <code>@x402/hono</code> paketleriyle doğrulandı. Diğer diller aynı standart HTTP arayüzünü kullanır.",
    },
    features: {
      eyebrow: "Dahil",
      title: "Satıcının ihtiyacı olan her şey, fazlası değil.",
      items: [
        { title: "Kapsamlı API anahtarları", body: "Sızan anahtar sadece senin izinli adreslerine tahsilat yapabilir. Tek tıkla iptal et." },
        { title: "İmzalı web kancaları", body: "Tahsilatlar, hatalar ve ücret çekimleri; HMAC ile imzalı, bir gün boyunca yeniden denenir." },
        { title: "Doğrulanmış satıcı dizini", body: "Alan adını ve payTo'nu kanıtla; doğrulanmış moddaki agent'lar sana ödeyebilsin. Ücretsiz." },
        { title: "Standart x402 v2", body: "Agent'ların bizi bilmesi gerekmez. Facilitator değiştirmek bir adres değiştirmektir." },
      ],
    },
    cta: { title: "Agent ödemelerini kabul etmeye hazır mısın?", body: "Test ağında dakikalar içinde kur. Ana ağ güvenlik denetiminden sonra.", primary: "Paneli aç", secondary: "Kılavuzu oku" },
  },

  agents: {
    meta: { title: "Agent'lar için Allotr: cüzdanından, zincirde uygulanan bütçeler", description: "AI agent'larına kendi cüzdanından harcama limiti ver, alt agent'lara böl ve Claude, ChatGPT ya da Gemini'den x402 API'lerine öde." },
    hero: {
      eyebrow: "Agent bütçeleri",
      title: "Her agent'a bir bütçe ver. Anahtarlarını değil.",
      lead: "Cüzdanından günlük bir harçlık ver, AI aracın onu alt agent'lara bölsün, her ödemeyi izle. Limitleri akıllı kontrat uygular; ele geçirilmiş bir agent bile onları aşamaz.",
      cta: "Bütçe ver",
      secondary: "Kurulum kılavuzu",
    },
    tree: {
      eyebrow: "Hiyerarşik bütçeler",
      title: "Cüzdanından her alt agent'a, her adımda daha dar.",
      lead: "Bir izin bölünebilir, asla genişletilemez. Kontrat her doldurmada zincirin her halkasını kontrol eder.",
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
        { title: "İzni sen verirsin", body: "Herhangi bir cüzdanda iki imza: USDC permit ve izin. Günlük limit, toplam limit, bitiş tarihi. ETH gerekmez." },
        { title: "AI aracın yönetir", body: "Claude, ChatGPT ya da Gemini, Allotr MCP sunucusu üzerinden görevi başlatır ve alt agent'lara pay ayırır." },
        { title: "Agent'lar satıcılara öder", body: "Küçük bir harcama cüzdanı gas'sız doldurulur ve her x402 satıcısına standart imzalı transferle öder." },
        { title: "Kontrol sende kalır", body: "Büyük ödemeler cüzdan imzanı bekler. Her şeyi tek imzayla iptal et; kalan para sana döner." },
      ],
    },
    clients: {
      eyebrow: "Zaten çalıştığın yerde",
      title: "Tek MCP adresi. Sevdiğin AI aracı.",
      lead: "OAuth'lu standart bir uzak MCP sunucusu. Bağlayıcı olarak ekle, giriş yap, cüzdanınla onayla.",
      urlLabel: "MCP sunucusu",
      tested: "gerçek ödemeyle denendi",
      items: ["Claude (web, masaüstü, Claude Code)", "ChatGPT masaüstü · Codex", "Gemini uygulaması"],
    },
    guards: {
      eyebrow: "Korumalar",
      title: "Katmanlı savunma; son hat kontrat.",
      items: [
        { title: "Büyük ödemelerde onay", body: "Eşiğin üstündeki ödeme (varsayılan: görev bütçesinin %25'i) cüzdan imzanı bekler. Cevap yoksa ödeme yok." },
        { title: "Olağandışı davranış uyarısı", body: "Tekrarlanan satın almalar, payını aşan alt agent'lar, riskli satıcılar: işaretlenir, gerekirse duraklatılır." },
        { title: "Doğrulanmış satıcı modu", body: "İstersen sadece alan adını ve ödeme adresini Allotr dizininde kanıtlamış satıcılara öde." },
        { title: "Ortak itibar", body: "Ödemeyi alıp teslim etmeyen satıcılar, zincirdeki kanıtla hesaplar arasında işaretlenir." },
        { title: "Prompt injection'a karşı", body: "Satıcıdan gelen liste ve hata metinleri temizlenir. Ödeme limitleri modelin kararına bağlı değildir." },
        { title: "Zincirde limitler", body: "Yukarıda ne olursa olsun, kontrat cüzdanından verdiğin izinden fazlasının çıkmasına izin vermez." },
      ],
    },
    fees: {
      eyebrow: "Ücretler",
      title: "Kolaylık için öde, limitler için değil.",
      rows: [
        ["Relay ile gas'sız doldurma", "tutarın %0.25'i, en az 0.003 USDC"],
        ["İzin ya da alt izin oluşturma", "0.02 USDC"],
        ["İadeler ve iptaller", "Ücretsiz"],
        ["Kendi gönderdiğin işlemler", "Ücretsiz (sadece gas)"],
      ],
      note: "Ücret imzaladığın mesajın parçasıdır, imzadan önce gösterilir ve istemcide sınırlanır. Relay imzalanandan fazlasını alamaz.",
    },
    cta: { title: "İlk agent'ına bütçe ver.", body: "Test USDC ücretsiz. Cüzdanını bağla, küçük bir günlük limit ver, bağlayıcıyı ekle.", primary: "Uygulamayı aç", secondary: "Kılavuzu oku" },
  },

  docs: {
    title: "Belgeler",
    lead: "Agent geliştirenler ve API satıcıları için kılavuzlar.",
    read: "Kılavuzu oku",
    fallback: "Bu kılavuz henüz çevrilmedi. İngilizcesi gösteriliyor.",
    onThisPage: "Bu sayfada",
    all: "Tüm kılavuzlar",
  },

  footer: {
    tagline: "AI agent'lar için harcama kontrolü ve ödeme.",
    product: "Ürün",
    resources: "Kaynaklar",
    status: "Durum",
    statusText: "Test ağı · Base Sepolia",
    license: "Kütüphaneler ve kontrat: Apache-2.0. Barındırılan servisler: FSL-1.1-ALv2.",
    rights: "Allotr",
  },

  notFound: { title: "Sayfa bulunamadı", body: "Bu sayfa yok ya da taşındı.", home: "Ana sayfaya dön" },
};
