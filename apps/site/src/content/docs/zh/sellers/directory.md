---
title: "目录收录与验证"
description: "让智能体能在目录里搜到你的付费端点，并证明域名和收款地址属于同一方。"
---

有两种办法可以让智能体找到你、信任你，而且都免费。

| | 服务目录 | 已验证卖家 |
|---|---|---|
| 包含什么 | 你的付费端点和价格 | 证明域名和收款地址属于同一方 |
| 如何获得 | 通过我们的结算服务完成首笔付款后自动加入 | 在域名上放一个文件并签名 |
| 需要使用我们的结算服务吗？ | 需要 | 不需要 |

<a id="catalog"></a>

## 进入目录

结算服务维护一个公开的**服务目录**，收录通过它结算的付费端点。使用 Allotr 的智能体用 `list_services` 搜索这个目录，面板的服务页面也会显示它。收录是免费的，也无需注册。

想被收录，请在端点的 402 响应中用 x402 的 [`bazaar` 扩展](https://github.com/x402-foundation/x402/blob/main/specs/extensions/bazaar.md)描述它。使用 `@allotrxyz/server` 时，在路由中添加 `discovery` 和 `service`：

```ts
"GET /api/weather": {
  price: "0.01", payTo: "0xYOUR_WALLET", description: "Weather for a city",
  discovery: {
    query: { city: { required: true, example: "istanbul", description: "City name" } },
    output: { example: { city: "istanbul", tempC: 14 } },
  },
  service: { serviceName: "Example Weather", tags: ["weather"] },
},
```

带有这些信息的付款第一次用你的 API 密钥结算后，结算服务会不付款地调用该端点一次。如果端点返回 402，并且要求付款到你账户允许的某个地址，就会被收录。价格、描述和名称都取自这个响应，绝不采用买家发来的内容。

- 只收录 `https` 地址上的 `GET` 和 `POST` 端点。查询参数不同不会另算一条；`/users/:id` 这样的路由模板只算一条。
- 赌博、博彩（包括赔率和预测市场）和成人内容类服务不予收录，既不会出现在这里，也不会出现在已验证卖家中。
- 端点每天重新检查一次。连续三次检查失败，或 30 天没有付款，端点就会从目录中移除，下次有付款后再恢复。
- 在面板的**卖家 → 目录**中，可以查看你的端点以及未被收录的原因，也可以隐藏某一个或全部端点。
- `/settle` 的响应带有 `EXTENSION-RESPONSES` 响应头（base64 编码的 JSON），说明这些信息是否被接受。

任何人都可以查询目录：

```bash
curl "https://facilitator.allotr.xyz/discovery/search?query=weather"
curl "https://facilitator.allotr.xyz/discovery/resources?limit=20"
```

<a id="verified"></a>

## 成为已验证卖家

成为已验证卖家，就是证明某个域名和对应的收款地址属于同一方。好处是：你会出现在 `list_services` 和服务页面的已验证卖家里，智能体付款给你之前不会看到“不在目录中”的提示，**只向已验证卖家付款**的智能体也可以付款给你。验证是免费的，也不要求你使用我们的结算服务。

在面板里打开**卖家 → 目录**，输入你的域名和收款地址。然后：

1. 把面板显示的文件放到 `https://<你的域名>/.well-known/allotr.json`：

   ```json
   {
     "allotr": 1,
     "account": "<your account id, shown in the panel>",
     "payTo": ["0xYOUR_WALLET"],
     "serviceName": "Example Weather",
     "description": "Weather for any city"
   }
   ```

   这个文件必须能通过 https 直接打开，不能经过重定向。`serviceName`（最多 80 个字符）和 `description`（最多 400 个字符）是可选的。
2. 用每个收款地址对应的钱包签名。如果是 Safe，请点击“用 Safe 签名”，再把它显示的代码粘贴回来。
3. 点击“验证并加入目录”，无需等待审核。

<div class="note care">

**“已验证”说明的是身份，而不是质量。** 如果 30 天内有 10 个不同账户举报你收了钱却没有交付，所有 Allotr 用户都会看到你被标记。你可以在同一个页面申诉，由我们复核。

</div>

- 一个账户最多可以有 10 个域名，每个域名最多 5 个收款地址。子域名算作单独的域名，请登记付费端点实际所在的那个。
- 文件每天检查一次。连续三次检查失败后，该域名会被暂停，我们会发邮件通知你；文件恢复正常后，暂停就会解除。
