# Allotr contracts

`SpendController`: kullanıcının cüzdanındaki paraya dokunmadan AI agent'lara limitli, iptal edilebilir, hiyerarşik
harcama izni veren kontrat. Tasarım: [`docs/design/spend-controller.md`](../docs/design/spend-controller.md).

```bash
git submodule update --init --recursive   # bağımlılıklar (forge-std, OpenZeppelin v5.7)
npm run contracts:test                    # birim + fuzz + invariant testleri
npm run contracts:gas                     # gerçekçi gas ölçümü (her çağrı ayrı işlem)
```

Durum: test ağı için. Gerçek paradan önce bağımsız denetim yapılacak.
