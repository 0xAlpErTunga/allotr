# Lisanslar

Allotr "open core" modeliyle lisanslanır: agent'ın içinde çalışan, para imzalayan ve herkesin inceleyebilmesi gereken
parçalar **açık kaynak**; bizim işlettiğimiz barındırılan servisler **kaynağı görünür** (okunabilir, kendi işin için
kullanılabilir, ama rakip bir ticari hizmet olarak sunulamaz; iki yıl sonra her sürüm Apache 2.0 olur).

| Klasör | Lisans | Neden |
|---|---|---|
| `packages/client` (`@allotr/client`) | [Apache-2.0](LICENSE) | Agent'ın cüzdanıyla imza atar: güven için açık olmalı |
| `packages/server` (`@allotr/server`) | Apache-2.0 | Satıcıların API'sine eklenir; yaygın kullanım |
| `packages/facilitator` | Apache-2.0 | Doğrulama/tahsilat çekirdeği; satıcı gömülü çalıştırabilir |
| `packages/spend-controller` | Apache-2.0 | Kontrat SDK'sı |
| `packages/delegation`, `packages/shared` | Apache-2.0 | Yardımcı kütüphaneler |
| `contracts/` (SpendController) | Apache-2.0 | Zincirdeki kod herkesçe doğrulanabilmeli |
| `apps/agent`, `apps/server` | Apache-2.0 | Örnek uygulamalar |
| `scripts/`, kökteki diğer dosyalar | Apache-2.0 | |
| `apps/mcp` | [FSL-1.1-ALv2](apps/mcp/LICENSE.md) | Barındırılan MCP hizmeti (gelir) |
| `apps/budget-service` | FSL-1.1-ALv2 | Relay hizmeti (gelir) |
| `apps/facilitator` | FSL-1.1-ALv2 | Barındırılan facilitator hizmeti (gelir) |
| `apps/web` | FSL-1.1-ALv2 | Web paneli (gelir) |

Her klasördeki `LICENSE` / `LICENSE.md` dosyası ve `package.json`'daki `license` alanı geçerlidir. Bir klasörde ayrı
lisans dosyası yoksa kökteki [LICENSE](LICENSE) (Apache 2.0) geçerlidir. Üçüncü taraf bağımlılıklar
(`contracts/lib` altındaki OpenZeppelin ve forge-std dahil) kendi lisanslarıyla gelir.

## Lisanslar ne izin veriyor?

- **Apache 2.0:** ticari dahil her kullanım, değiştirme ve dağıtım serbest; telif ve lisans bildirimi korunmalı,
  değiştirilen dosyalar belirtilmeli. Patent hakkı da verir (katkı verenler sonradan patent davası açamaz).
- **FSL-1.1-ALv2 (Functional Source License):** kod okunabilir, değiştirilebilir; kendi iç kullanımın, eğitim,
  araştırma ve müşteriye profesyonel hizmet için kullanılabilir. **Yasak olan tek şey "rakip kullanım":** bu yazılımı
  ya da aynı işi gören bir ürünü başkalarına ticari hizmet olarak sunmak. Her sürüm yayınlanmasından iki yıl sonra
  otomatik olarak Apache 2.0 olur.

## Not

"Licensor" şu an "Allotr" olarak yazılıdır; şirket kurulduğunda yasal unvanla değiştirilmelidir. Bu belge hukuki görüş
değildir; ürün yayınlanmadan önce bir uzmana gözden geçirtilmelidir.
