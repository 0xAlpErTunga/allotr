// Texts about selling without code: the two ways to sell under the seller page's headline and the section of its own
// (NoCode.astro). Plain spoken sentences, no slogans; each language is written on its own, not word for word from English.
import type { Locale } from "./index.ts";

const en = {
  ways: [
    { title: "Sell without code", body: "Enter your API's address and key, and set a price. You don't have to change anything on your server." },
    { title: "Add it to your own code", body: "If you'd rather take payments on your own server, connect it to our facilitator using the x402 packages." },
  ],
  eyebrow: "Sell without code",
  title: "You can sell your API without writing code.",
  sub: "If your API uses a key, agents can call it at an address we give you. We check the payment, call your API with your key and pass the response on to the agent.",
  steps: [
    { title: "Add your API", body: "Enter its address and key. To show that the address is yours, you put a small file or a DNS record on your domain." },
    { title: "Set your price", body: "Say what your API returns and how much USDC you want per call. Agents read this before they decide to buy." },
    { title: "Send it to us", body: "We review every new API. Once we approve yours, agents can buy from it at <code>your-name.allotrapis.com</code>." },
  ],
  before: "Before you start, you link your wallet in the panel and give a fee grant. You don't need ETH.",
  cta: "Add your API",
  docs: "Read how it works",
  scene: {
    agent: "agent", api: "Your API", wallet: "Your wallet", side: "your side", host: "your-name.allotrapis.com", key: "your key",
    lines: [
      "The agent calls your API and signs the payment along with the request.",
      "We check the payment and call your API with your key.",
      "Your API responds the way it always does.",
      "The money goes from the agent straight to your wallet.",
      "The agent gets the response, together with a receipt.",
    ],
  },
  cost: {
    title: "What you keep from a 0.05 USDC sale",
    rows: [["The agent pays", "0.05 USDC"], ["Allotr's share (2%)", "0.001 USDC"], ["Settlement fee, about", "0.0016 USDC"], ["You keep, about", "0.0474 USDC"]],
    note: "The full price arrives in your wallet first. We collect both fees later from your fee grant. If you don't sell anything, you don't pay anything.",
  },
  facts: [
    { title: "We don't hold your money", body: "What the agent pays goes directly to your wallet." },
    { title: "If your API fails, the agent doesn't pay", body: "The same goes if it takes too long or returns something that isn't JSON." },
    { title: "Your key is stored encrypted", body: "We only send it to the address you've proved is yours. If you delete your API from Allotr, the key is deleted too." },
  ],
};
export type NoCode = typeof en;

const tr: NoCode = {
  ways: [
    { title: "Kod yazmadan sat", body: "API'nin adresini ve anahtarını gir, fiyatını koy. Sunucunda hiçbir şeyi değiştirmen gerekmez." },
    { title: "Kendi koduna ekle", body: "Ödemeyi kendi sunucunda almak istersen facilitator'ımızı x402 paketleriyle bağlayabilirsin." },
  ],
  eyebrow: "Kodsuz satış",
  title: "Kod yazmadan da API'ni satışa sunabilirsin.",
  sub: "API'n anahtarla çalışıyorsa agent'lar onu bizim verdiğimiz bir adresten çağırabilir. Biz ödemeyi kontrol eder, API'ni senin anahtarınla çağırır, gelen cevabı da agent'a iletiriz.",
  steps: [
    { title: "API'ni ekle", body: "Adresini ve anahtarını gir. Adresin sana ait olduğunu göstermek için API'nin alan adına küçük bir dosya ya da DNS kaydı eklersin." },
    { title: "Fiyatını koy", body: "API'nin ne verdiğini anlat, çağrı başına kaç USDC istediğini yaz. Agent'lar satın almadan önce bu açıklamayı okur." },
    { title: "Bize gönder", body: "Her yeni API'yi önce inceliyoruz. Onayladığımızda agent'lar <code>senin-adin.allotrapis.com</code> adresinden satın almaya başlayabilir." },
  ],
  before: "Başlamadan önce panelde cüzdanını bağlayıp bir ücret izni vermen gerekiyor. ETH'ye ihtiyacın yok.",
  cta: "API'ni ekle",
  docs: "Nasıl çalıştığını oku",
  scene: {
    agent: "agent", api: "API'n", wallet: "Cüzdanın", side: "senin tarafın", host: "senin-adin.allotrapis.com", key: "anahtarın",
    lines: [
      "Agent API'ni çağırırken ödemeyi de imzalayıp gönderir.",
      "Biz ödemeyi kontrol edip API'ni senin anahtarınla çağırırız.",
      "API'n her zamanki gibi cevap verir.",
      "Para agent'tan doğrudan senin cüzdanına geçer.",
      "Cevap, makbuzuyla birlikte agent'a ulaşır.",
    ],
  },
  cost: {
    title: "0.05 USDC'lik bir satıştan sana ne kadar kalır",
    rows: [["Agent'ın ödediği", "0.05 USDC"], ["Allotr'un payı (%2)", "0.001 USDC"], ["Tahsilat ücreti, yaklaşık", "0.0016 USDC"], ["Sana kalan, yaklaşık", "0.0474 USDC"]],
    note: "Önce fiyatın tamamı cüzdanına gelir. İki ücreti de sonradan, verdiğin ücret izninden çekeriz. Satış yapmadığın sürece bir şey ödemezsin.",
  },
  facts: [
    { title: "Paran bizde beklemez", body: "Agent'ın ödediği tutar doğrudan senin cüzdanına gider." },
    { title: "API'n hata verirse agent ödeme yapmaz", body: "Cevap çok geç gelirse ya da JSON değilse de para alınmaz." },
    { title: "Anahtarın şifreli saklanır", body: "Onu yalnızca sana ait olduğunu gösterdiğin adrese göndeririz. API'ni Allotr'dan silersen anahtarın da silinir." },
  ],
};

const de: NoCode = {
  ways: [
    { title: "Ohne Code verkaufen", body: "Du gibst Adresse und Schlüssel deiner API ein und legst einen Preis fest. An deinem Server musst du nichts ändern." },
    { title: "In deinen Code einbauen", body: "Wenn du Zahlungen lieber auf deinem eigenen Server annimmst, bindest du unseren Facilitator mit den x402-Paketen ein." },
  ],
  eyebrow: "Ohne Code verkaufen",
  title: "Du kannst deine API auch verkaufen, ohne Code zu schreiben.",
  sub: "Wenn deine API mit einem Schlüssel funktioniert, können Agenten sie über eine Adresse aufrufen, die du von uns bekommst. Wir prüfen die Zahlung, rufen deine API mit deinem Schlüssel auf und geben die Antwort an den Agenten weiter.",
  steps: [
    { title: "API hinzufügen", body: "Gib Adresse und Schlüssel ein. Damit klar ist, dass die Adresse dir gehört, legst du eine kleine Datei oder einen DNS-Eintrag auf deiner Domain an." },
    { title: "Preis festlegen", body: "Beschreib, was deine API liefert, und leg fest, wie viel USDC ein Aufruf kostet. Agenten lesen das, bevor sie kaufen." },
    { title: "Zur Prüfung schicken", body: "Wir sehen uns jede neue API an. Sobald wir deine freigegeben haben, können Agenten unter <code>your-name.allotrapis.com</code> bei dir kaufen." },
  ],
  before: "Bevor du anfängst, verknüpfst du im Panel deine Wallet und gibst eine Gebührenfreigabe. ETH brauchst du nicht.",
  cta: "API hinzufügen",
  docs: "So funktioniert es",
  scene: {
    agent: "Agent", api: "Deine API", wallet: "Deine Wallet", side: "deine Seite", host: "your-name.allotrapis.com", key: "dein Schlüssel",
    lines: [
      "Der Agent ruft deine API auf und schickt die signierte Zahlung gleich mit.",
      "Wir prüfen die Zahlung und rufen deine API mit deinem Schlüssel auf.",
      "Deine API antwortet wie immer.",
      "Das Geld geht vom Agenten direkt in deine Wallet.",
      "Der Agent bekommt die Antwort und einen Beleg dazu.",
    ],
  },
  cost: {
    title: "Was dir von einem Verkauf für 0.05 USDC bleibt",
    rows: [["Der Agent zahlt", "0.05 USDC"], ["Anteil von Allotr (2 %)", "0.001 USDC"], ["Abrechnungsgebühr, etwa", "0.0016 USDC"], ["Dir bleiben etwa", "0.0474 USDC"]],
    note: "Zuerst kommt der volle Preis in deiner Wallet an. Beide Gebühren ziehen wir später aus deiner Gebührenfreigabe ein. Solange du nichts verkaufst, zahlst du auch nichts.",
  },
  facts: [
    { title: "Dein Geld liegt nicht bei uns", body: "Was der Agent zahlt, geht direkt in deine Wallet." },
    { title: "Wenn deine API einen Fehler liefert, zahlt der Agent nicht", body: "Das gilt auch, wenn die Antwort zu lange dauert oder kein JSON ist." },
    { title: "Dein Schlüssel wird verschlüsselt gespeichert", body: "Wir schicken ihn nur an die Adresse, die nachweislich dir gehört. Löschst du deine API bei Allotr, wird auch der Schlüssel gelöscht." },
  ],
};

const es: NoCode = {
  ways: [
    { title: "Vender sin código", body: "Pones la dirección y la clave de tu API y fijas un precio. No tienes que cambiar nada en tu servidor." },
    { title: "Añadirlo a tu código", body: "Si prefieres cobrar en tu propio servidor, conecta nuestro facilitador con los paquetes x402." },
  ],
  eyebrow: "Vender sin código",
  title: "También puedes vender tu API sin escribir código.",
  sub: "Si tu API funciona con una clave, los agentes pueden llamarla en una dirección que te damos nosotros. Comprobamos el pago, llamamos a tu API con tu clave y le pasamos la respuesta al agente.",
  steps: [
    { title: "Añade tu API", body: "Escribe su dirección y su clave. Para demostrar que la dirección es tuya, pones un archivo pequeño o un registro DNS en tu dominio." },
    { title: "Ponle precio", body: "Explica qué devuelve tu API y cuántos USDC quieres cobrar por llamada. Los agentes lo leen antes de decidir si compran." },
    { title: "Envíanosla", body: "Revisamos cada API nueva. Cuando aprobemos la tuya, los agentes podrán comprar en <code>your-name.allotrapis.com</code>." },
  ],
  before: "Antes de empezar, tienes que vincular tu billetera en el panel y dar un permiso de tarifas. No necesitas ETH.",
  cta: "Añadir tu API",
  docs: "Ver cómo funciona",
  scene: {
    agent: "agente", api: "Tu API", wallet: "Tu billetera", side: "tu lado", host: "your-name.allotrapis.com", key: "tu clave",
    lines: [
      "El agente llama a tu API y envía el pago firmado con la solicitud.",
      "Comprobamos el pago y llamamos a tu API con tu clave.",
      "Tu API responde como siempre.",
      "El dinero pasa del agente directamente a tu billetera.",
      "El agente recibe la respuesta junto con un recibo.",
    ],
  },
  cost: {
    title: "Lo que te queda de una venta de 0.05 USDC",
    rows: [["El agente paga", "0.05 USDC"], ["Parte de Allotr (2 %)", "0.001 USDC"], ["Tarifa de liquidación, aprox.", "0.0016 USDC"], ["Te quedan, aprox.", "0.0474 USDC"]],
    note: "Primero llega el precio completo a tu billetera. Las dos tarifas las cobramos después desde tu permiso de tarifas. Si no vendes nada, no pagas nada.",
  },
  facts: [
    { title: "No guardamos tu dinero", body: "Lo que paga el agente va directo a tu billetera." },
    { title: "Si tu API falla, el agente no paga", body: "Tampoco paga si la respuesta tarda demasiado o no es JSON." },
    { title: "Tu clave se guarda cifrada", body: "Solo la enviamos a la dirección que demostraste que es tuya. Si borras tu API de Allotr, la clave también se borra." },
  ],
};

const ru: NoCode = {
  ways: [
    { title: "Продавать без кода", body: "Укажите адрес и ключ своего API и назначьте цену. На сервере ничего менять не нужно." },
    { title: "Добавить в свой код", body: "Если хотите принимать платежи на своём сервере, подключите наш фасилитатор через пакеты x402." },
  ],
  eyebrow: "Продажа без кода",
  title: "Продавать свой API можно и без кода.",
  sub: "Если ваш API работает по ключу, агенты смогут вызывать его по адресу, который мы вам дадим. Мы проверяем платёж, вызываем ваш API с вашим ключом и передаём ответ агенту.",
  steps: [
    { title: "Добавьте свой API", body: "Укажите адрес и ключ. Чтобы показать, что адрес ваш, разместите на своём домене небольшой файл или добавьте DNS-запись." },
    { title: "Назначьте цену", body: "Опишите, что возвращает ваш API, и укажите, сколько USDC стоит один вызов. Агенты читают это перед покупкой." },
    { title: "Отправьте нам", body: "Мы проверяем каждый новый API. Когда мы одобрим ваш, агенты смогут покупать у вас по адресу <code>your-name.allotrapis.com</code>." },
  ],
  before: "Сначала привяжите в панели кошелёк и дайте разрешение на комиссии. ETH не нужен.",
  cta: "Добавить API",
  docs: "Как это работает",
  scene: {
    agent: "агент", api: "Ваш API", wallet: "Ваш кошелёк", side: "ваша сторона", host: "your-name.allotrapis.com", key: "ваш ключ",
    lines: [
      "Агент вызывает ваш API и вместе с запросом отправляет подписанный платёж.",
      "Мы проверяем платёж и вызываем ваш API с вашим ключом.",
      "Ваш API отвечает как обычно.",
      "Деньги идут от агента прямо на ваш кошелёк.",
      "Агент получает ответ вместе с квитанцией.",
    ],
  },
  cost: {
    title: "Сколько вам останется с продажи за 0.05 USDC",
    rows: [["Агент платит", "0.05 USDC"], ["Доля Allotr (2 %)", "0.001 USDC"], ["Комиссия за проведение, около", "0.0016 USDC"], ["Вам остаётся около", "0.0474 USDC"]],
    note: "Сначала на ваш кошелёк приходит вся сумма. Обе комиссии мы списываем позже из вашего разрешения на комиссии. Пока вы ничего не продали, платить не нужно.",
  },
  facts: [
    { title: "Мы не храним ваши деньги", body: "То, что платит агент, идёт сразу на ваш кошелёк." },
    { title: "Если ваш API вернул ошибку, агент не платит", body: "Деньги не списываются и тогда, когда ответ идёт слишком долго или приходит не в JSON." },
    { title: "Ваш ключ хранится в зашифрованном виде", body: "Мы отправляем его только на тот адрес, который вы подтвердили. Если удалить API из Allotr, удалится и ключ." },
  ],
};

const ja: NoCode = {
  ways: [
    { title: "コードを書かずに売る", body: "APIのアドレスとキーを入力して、価格を決めます。サーバーを変更する必要はありません。" },
    { title: "自分のコードに組み込む", body: "自分のサーバーで支払いを受け取りたい場合は、x402パッケージでファシリテーターにつなぎます。" },
  ],
  eyebrow: "コードなしで販売",
  title: "コードを書かなくても、APIを販売できます。",
  sub: "APIキーで使うAPIなら、エージェントは Allotr が用意するアドレスを通して呼び出せます。Allotr が支払いを確認し、あなたのキーでAPIを呼び出して、応答をエージェントに渡します。",
  steps: [
    { title: "APIを追加する", body: "アドレスとキーを入力します。アドレスが自分のものだと示すために、ドメインに小さなファイルかDNSレコードを置いてください。" },
    { title: "価格を決める", body: "APIが何を返すかと、1回の呼び出しをいくらにするか（USDC）を書きます。エージェントは買う前にこの説明を読みます。" },
    { title: "Allotr に送る", body: "新しいAPIはすべて審査しています。承認されると、エージェントが <code>your-name.allotrapis.com</code> から購入できるようになります。" },
  ],
  before: "始める前に、パネルでウォレットを連携し、手数料用の許可を出してください。ETHは要りません。",
  cta: "APIを追加する",
  docs: "仕組みを読む",
  scene: {
    agent: "エージェント", api: "あなたのAPI", wallet: "あなたのウォレット", side: "あなたの側", host: "your-name.allotrapis.com", key: "あなたのキー",
    lines: [
      "エージェントがAPIを呼び出し、署名した支払いも一緒に送ります。",
      "Allotr が支払いを確認し、あなたのキーでAPIを呼び出します。",
      "APIはいつもどおり応答します。",
      "代金はエージェントからあなたのウォレットに直接届きます。",
      "エージェントが応答とレシートを受け取ります。",
    ],
  },
  cost: {
    title: "0.05 USDCで売れたときに手元に残る額",
    rows: [["エージェントが払う額", "0.05 USDC"], ["Allotr の手数料（2%）", "0.001 USDC"], ["精算の手数料（約）", "0.0016 USDC"], ["手元に残る額（約）", "0.0474 USDC"]],
    note: "まず代金の全額がウォレットに届きます。2つの手数料は、あとで手数料用の許可から回収します。売れなければ、何も払う必要はありません。",
  },
  facts: [
    { title: "お金を預かることはありません", body: "エージェントが払った代金は、あなたのウォレットに直接届きます。" },
    { title: "APIがエラーを返したら、エージェントは払いません", body: "応答に時間がかかりすぎたときや、JSON以外が返ってきたときも同じです。" },
    { title: "キーは暗号化して保存します", body: "送る先は、あなたのものだと確認できたアドレスだけです。Allotr からAPIを削除すると、キーも削除されます。" },
  ],
};

const ko: NoCode = {
  ways: [
    { title: "코드 없이 팔기", body: "API 주소와 키를 넣고 가격을 정하면 돼요. 서버는 고칠 필요가 없어요." },
    { title: "내 코드에 붙이기", body: "내 서버에서 직접 결제를 받고 싶다면 x402 패키지로 저희 퍼실리테이터를 연결하세요." },
  ],
  eyebrow: "코드 없이 판매",
  title: "코드를 쓰지 않고도 API를 팔 수 있어요.",
  sub: "키로 호출하는 API라면, 에이전트는 저희가 만들어 드리는 주소로 그 API를 호출할 수 있어요. 저희는 결제를 확인하고 내 키로 API를 호출한 다음, 응답을 에이전트에게 전해요.",
  steps: [
    { title: "API 추가하기", body: "주소와 키를 넣으세요. 주소가 내 것임을 증명하려면 도메인에 작은 파일을 올리거나 DNS 레코드를 추가하면 돼요." },
    { title: "가격 정하기", body: "API가 무엇을 돌려주는지 적고, 호출 한 번에 몇 USDC를 받을지 정하세요. 에이전트는 사기 전에 이 설명을 읽어요." },
    { title: "검토 요청하기", body: "새 API는 모두 저희가 먼저 검토해요. 승인되면 에이전트가 <code>your-name.allotrapis.com</code>에서 API를 구매할 수 있어요." },
  ],
  before: "시작하기 전에 패널에서 지갑을 연결하고 수수료 권한을 주세요. ETH는 필요 없어요.",
  cta: "API 추가하기",
  docs: "작동 방식 보기",
  scene: {
    agent: "에이전트", api: "내 API", wallet: "내 지갑", side: "내 쪽", host: "your-name.allotrapis.com", key: "내 키",
    lines: [
      "에이전트가 API를 호출하면서 서명한 결제도 함께 보내요.",
      "저희가 결제를 확인하고 내 키로 API를 호출해요.",
      "API는 평소처럼 응답해요.",
      "돈은 에이전트에게서 내 지갑으로 바로 들어와요.",
      "에이전트가 응답과 영수증을 받아요.",
    ],
  },
  cost: {
    title: "0.05 USDC에 팔면 내게 남는 금액",
    rows: [["에이전트가 내는 금액", "0.05 USDC"], ["Allotr 몫(2%)", "0.001 USDC"], ["정산 수수료, 약", "0.0016 USDC"], ["내게 남는 금액, 약", "0.0474 USDC"]],
    note: "먼저 가격 전액이 내 지갑으로 들어와요. 두 수수료는 나중에 수수료 권한에서 빠져나가요. 판매가 없으면 내는 돈도 없어요.",
  },
  facts: [
    { title: "저희는 돈을 보관하지 않아요", body: "에이전트가 낸 돈은 내 지갑으로 바로 들어와요." },
    { title: "API에서 오류가 나면 에이전트는 돈을 내지 않아요", body: "응답이 너무 늦거나 JSON이 아닐 때도 마찬가지예요." },
    { title: "키는 암호화해서 보관해요", body: "내 것이라고 확인된 주소로만 보내요. Allotr에서 API를 삭제하면 키도 함께 삭제돼요." },
  ],
};

const zh: NoCode = {
  ways: [
    { title: "不写代码直接出售", body: "填上 API 的地址和密钥，再定个价格就行，服务器不用改。" },
    { title: "接到自己的代码里", body: "如果你想在自己的服务器上收款，可以用 x402 包接入我们的结算服务。" },
  ],
  eyebrow: "无代码销售",
  title: "不写代码也可以出售你的 API。",
  sub: "如果你的 API 用密钥访问，智能体可以通过我们提供的地址来调用它。我们检查付款，用你的密钥调用你的 API，再把结果交给智能体。",
  steps: [
    { title: "添加你的 API", body: "填写地址和密钥。为了证明地址是你的，需要在你的域名下放一个小文件，或者加一条 DNS 记录。" },
    { title: "定价", body: "写清楚你的 API 返回什么、每次调用收多少 USDC。智能体在购买前会读这段说明。" },
    { title: "提交给我们", body: "每个新 API 我们都会先审核。通过后，智能体就可以在 <code>your-name.allotrapis.com</code> 购买了。" },
  ],
  before: "开始之前，你需要在面板中关联钱包，并给出手续费授权。不需要 ETH。",
  cta: "添加你的 API",
  docs: "了解它怎么运作",
  scene: {
    agent: "智能体", api: "你的 API", wallet: "你的钱包", side: "你这边", host: "your-name.allotrapis.com", key: "你的密钥",
    lines: [
      "智能体调用你的 API，同时附上签好名的付款。",
      "我们检查付款，用你的密钥调用你的 API。",
      "你的 API 照常返回结果。",
      "钱从智能体直接进入你的钱包。",
      "智能体收到结果和收据。",
    ],
  },
  cost: {
    title: "卖出一笔 0.05 USDC，你能拿到多少",
    rows: [["智能体支付", "0.05 USDC"], ["Allotr 分成（2%）", "0.001 USDC"], ["结算手续费，约", "0.0016 USDC"], ["你实得，约", "0.0474 USDC"]],
    note: "买家付的全款会先到你的钱包，两项费用之后再从你的手续费授权中收取。没有卖出，就不用付费。",
  },
  facts: [
    { title: "我们不保管你的钱", body: "智能体付的钱直接进入你的钱包。" },
    { title: "你的 API 出错时，智能体不用付款", body: "响应太慢，或者返回的不是 JSON 时，也一样不用付。" },
    { title: "你的密钥会加密保存", body: "我们只把它发送到你证明过属于你的地址。从 Allotr 删除 API 时，密钥也会一并删除。" },
  ],
};

const texts: Record<Locale, NoCode> = { en, tr, de, es, ru, ja, ko, zh };
export const noCode = (locale: Locale): NoCode => texts[locale];
