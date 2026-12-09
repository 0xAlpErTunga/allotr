---
title: "Kullanım Koşulları"
description: "Allotr'un barındırılan hizmetlerini kullanma sözleşmesi."
---

Yürürlük tarihi: 9 Aralık 2026

Bu koşullar, app.allotr.xyz ve facilitator.allotr.xyz'deki barındırılan hizmetler ile bunların test ağı sürümleri ("Hizmet")
için seninle Allotr ("biz") arasındaki sözleşmedir. Açık kaynak kütüphaneler ve SpendController kontratı ayrıca
lisanslıdır (Apache-2.0); bu koşullar o lisansları sınırlamaz.

## 1. Allotr ne yapar

Allotr, yapay zekâ ajanlarının x402 üzerinden, senin koyduğun limitler içinde hizmetlere ödeme yapmasını sağlar. SpendController
akıllı kontratında kendi cüzdanından bir grant verirsin; grant ne kadar paranın ne hızla taşınabileceğini belirler. Hesabın için
işlettiğimiz bir orkestratör cüzdanı grant'tan küçük bir harcama cüzdanına para aktarır ve satıcılara oradan öder. Facilitator,
satıcılar için x402 ödemelerini zincire işler.

## 2. Hesabın

En az 18 yaşında ve sözleşme yapabilecek durumda olmalısın. E-posta hesabını, cüzdanlarını ve yapay zekâ aracı bağlantılarını
güvende tut: bunları kontrol eden biri, koyduğun limitler içinde hesabın adına işlem yapabilir. Hesabının ele geçirildiğini
düşünürsen security@allotr.xyz adresine yaz. Her kişi ya da kurum için bir hesap.

## 3. Para ve kontrol

- **Cüzdanın.** Bir grant bir kısmını taşıyana kadar paran cüzdanında kalır. Grant'larının izin verdiğinden fazlasını asla
  taşıyamayız; limitleri kontrat uygular ve bir grant'ı istediğin zaman iptal edebilirsin.
- **Harcama cüzdanı.** Ajanının harcama cüzdanına yüklenen para, hesabın için tuttuğumuz orkestratör anahtarının kontrolündedir
  ve yalnızca ajanlarının ödemeleri ve ücretler için kullanılır. İstediğinde, ajan ayarlanan süre boyunca boşta kaldığında ya da
  panelde anlatıldığı gibi geldiği cüzdana iade edilir.
- **Ajanlarının kararları.** Ne alınacağına yapay zekâ aracın karar verir. Limitlerin ve onayların içindeki ödemeler senin
  yetkilendirdiğin kabul edilir. Kaybetmeyi göze alabileceğin limitler ve onay eşikleri koy.
- **Blokzincir.** İşlemler onaylandığında kesindir. Bir ödemeyi geri alamayız, yanlış adrese gönderilen parayı kurtaramayız;
  ağ ücretleri, gecikmeleri, blokzincirin, token çıkaranın (örneğin Circle USDC'yi dondurabilir), cüzdanların ya da RPC
  sağlayıcılarının arızaları bizim kontrolümüzde değildir.
- **Satıcılar.** Satıcılar bağımsızdır. Satın aldığın şeyin tarafı değiliz; satıcıların sunduğunun teslimini, kalitesini ya da
  yasallığını garanti etmeyiz. Doğrulanmış satıcı dizini yalnızca alan adı ve adres sahipliğini doğrular; itibar verileri yanlış
  olabilir.

## 4. Ücretler

Güncel ücretler allotr.xyz/pricing'de listelenir ve sen imzalamadan önce hizmet tarafından bildirilir: ajanlarının harcamasının
yüzdesi olarak kullanım ücreti, grant oluşturma ücreti, yükleme/iade döngüsü başına en az ücret, satıcılar için facilitator
ücretleri (gerçek gas'a göre) ve isteğe bağlı Pro abonelik. Ücretler grant'larından ya da harcama cüzdanından USDC olarak ödenir,
imzalanan her mesajda yazar ve yasanın gerektirdiği durumlar dışında iade edilmez. Ücretleri en az 30 gün önceden bildirerek
değiştirebiliriz; bir ücret değişikliği önceden imzaladığın bir mesaja asla uygulanmaz. Ağ gas'ını relay ve facilitator'ımız
öder ve bu ücretlerle karşılar.

## 5. Test ağı

Test ağı sürümleri değeri olmayan test token'ları kullanır. Her an sıfırlanabilir, değiştirilebilir ya da kapatılabilir;
özellikleri ve fiyatları mainnet'ten farklı olabilir.

## 6. Kabul edilebilir kullanım

Hizmeti yasaları çiğnemek (yaptırımlar ve kara para aklamayla mücadele kuralları dahil), yasa dışı mal ya da hizmetlere ödeme
yapmak, Hizmete ya da başkalarına saldırmak, aşırı yük bindirmek ya da yoklamak, limitleri, hız sınırlarını ya da ücretleri
aşmaya çalışmak veya istenmeyen içerik göndermek için kullanma. Bunu yapan hesapları askıya alabilir ya da kapatabilir, gerektiği
yerde bildirebiliriz. Hesabını kapatırsak, yasa engellemedikçe senin için tuttuğumuzu iade ederiz.

## 7. Facilitator kullanan satıcılar

Sattığından ve API anahtarlarını gizli tutmaktan sen sorumlusun. Verdiğin ücret grant'ından facilitator ücretlerini tahsil
etmemize izin verirsin. Belgelerde anlatıldığı gibi ücret kredin yetersizken ödemeleri reddedebiliriz.

## 8. Erişilebilirlik ve değişiklikler

Hizmeti erişilebilir tutmaya çalışırız ama kesintisiz ya da hatasız olacağına söz vermeyiz. Özellikleri değiştirebilir ya da
kaldırabiliriz; önemli değişiklikleri önceden bildiririz. İstediğin zaman bırakabilirsin: grant'larını iptal et ve panelden
iade iste.

## 9. Sorumluluk reddi

Hizmet "olduğu gibi" ve "erişilebildiği kadarıyla" sunulur. Yasanın izin verdiği ölçüde ticari elverişlilik, belirli bir amaca
uygunluk ve hak ihlali olmaması dahil açık ya da örtülü hiçbir garanti vermeyiz. Allotr finansal, yatırım, vergi ya da hukuki
tavsiye vermez.

**Beta.** Hizmetin bazı bölümleri beta olarak sunulabilir; ana ağda gerçek parayla yapılan kapalı beta da buna dahildir. Beta
süresince SpendController sözleşmesi henüz bağımsız bir güvenlik denetiminden geçmemiş olabilir, özellikler değişebilir ve
tutarlara üst sınır koyabiliriz (örneğin her grant'ın toplam bütçesine). Yalnızca kaybetmeyi göze alabileceğin kadar grant ver.

## 10. Sorumluluk

Yasanın izin verdiği ölçüde dolaylı ya da sonuçsal kayıplardan, kâr kaybından ya da yapay zekâ araçlarının, satıcıların,
blokzincirlerin, token çıkaranların ya da cüzdanların yol açtığı kayıplardan sorumlu değiliz; toplam sorumluluğumuz talepten
önceki 12 ayda bize ödediğin ücretlerle sınırlıdır. Burada yazanlar, yasaya göre sınırlanamayan sorumluluğu sınırlamaz.

## 11. Sona erme

Grant'larını iptal edip tamponunu iade aldıktan sonra hello@allotr.xyz adresine yazarak hesabını kapatabilirsin. Bu koşullar
daha önce olanlar için geçerli olmaya devam eder.

## 12. Uygulanacak hukuk

Bu koşullara, kanunlar ihtilafı kuralları dikkate alınmadan ABD'nin Delaware eyaleti hukuku uygulanır; uyuşmazlıklar Delaware'deki
eyalet ya da federal mahkemelerde çözülür. Tüketiciysen, yaşadığın ülkenin emredici tüketici koruma hukuku ve mahkemeleri yine
geçerlidir.

## 13. Koşullardaki değişiklikler

Değişiklikleri burada yayınlarız; önemli olanları uygulanmadan en az 30 gün önce hesap sahiplerine e-postayla bildiririz.

## İletişim

Allotr · hello@allotr.xyz
