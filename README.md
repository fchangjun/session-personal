<div align="center">

<img src="docs/session.png" width="76" height="76" alt="Session">

# Session · ChatGPT 自助订阅助手

### 自己订 Plus / Pro，省下代充费，也不用交出账号。

一屏对比菲律宾和美国的历史报价。核对邮箱后，自动带回这个账号保存过的账单。

**最后一步，你亲自在 ChatGPT 官网确认付款。**

### [↓ 下载 Mac 预览版 2.0.5 · 无需编译](https://github.com/fchangjun/session-personal/releases/download/v2.0.5-preview.1/Session-2.0.5-preview.1-macOS-arm64.dmg)

[安装指南](docs/install.md)　·　[版本说明与校验值](https://github.com/fchangjun/session-personal/releases/tag/v2.0.5-preview.1)　·　[所有版本](https://github.com/fchangjun/session-personal/releases)　·　[更新记录](CHANGELOG.md)　·　[从源码运行](docs/development.md)

Apple 芯片 Mac　·　macOS 14 及以上　·　需安装 Google Chrome　·　[仅限非商业使用](LICENSE)

预览版使用普通临时签名，未经 Apple 公证，macOS 可能阻止打开。[查看签名与校验说明](docs/install.md)

</div>

## 同一档 Pro，两个参考价差了约 ¥390

在 2026 年 10 月 13 日的[历史快照](desktop/rust/ui/model.js)里，Pro 200 的菲律宾报价折合约 **¥944**，美国报价折合约 **¥1,334**。Plus、Go 和各档 Pro 放在同一屏，原币金额、人民币估算和当前账号一起看。

![Session 套餐页，显示已核对的邮箱、当前套餐、菲律宾与美国的历史报价](docs/screenshots/plans.png)

快照只供比较。可订地区、套餐、税费、实付金额和续费条件以本人账号在官网看到的内容为准。请遵守所在地要求和服务条款。

## 最怕付完款，才发现订到了另一个号

浏览器里登着工作邮箱，想升级的却是私人号。Session 会为这次订阅单独开一个 Chrome 窗口，不用先退出日常浏览器。

- **核对账号。** 登录后显示官网核实的邮箱。凭证中带的邮箱与官网不符时，流程会停下。预填前还会再核对一次。
- **选好套餐。** Session 帮你打开对应的官网结账流程。需要人机验证时，在原窗口完成后点「重新检查登录」。
- **付款自己来。** 可以让 Session 预填资料，也可以点「在官网手动填写」，只在官网输入卡号。条款、银行验证和最终付款都由你确认。

## 上次这个账号，用的是哪张卡？

选择保存后，下次核对到同一个邮箱，Session 会带回关联的卡片和账单地址。看一眼尾号，补上本次安全码，省掉再找一遍街道、城市和邮编的工夫。遇到需要手填的字段，也可以逐项复制。

![使用模拟资料展示按邮箱匹配的上次预填套餐、卡片尾号及可逐项复制的账单地址](docs/screenshots/billing.png)

截图使用模拟账号和账单。「曾预填」只表示表单填过，扣款结果请在官网查账单。

## 第一次使用

1. **运行应用。** 打开 [DMG](https://github.com/fchangjun/session-personal/releases/download/v2.0.5-preview.1/Session-2.0.5-preview.1-macOS-arm64.dmg)，按[安装说明](docs/install.md)把 Session 拖入「应用程序」。默认选[本地网络](docs/screenshots/network.png)，无需额外购买节点。
2. **验证本人账号。** 点击「获取 Token」，确认浏览器中登录的账号。只在自己信任的设备上把本人的会话凭证粘贴到应用。输入框明文显示，操作前请关闭录屏和共享。
3. **去官网核对。** 选套餐，使用本人卡片及发卡行登记地址。付款前看清邮箱、币种、总价和续费条款。完成后结束会话，关闭本次独立窗口。

> [!IMPORTANT]
> 会话凭证可以用来访问账号，切勿发给任何人。勾选保存后，完整卡号、有效期及账单地址会写入本机钥匙串。安全码每次重填。导出的 JSON 含邮箱和明文账单地址。[了解哪些数据会保留、如何清理](SECURITY.md)

## 下次更新去哪找？

打开 Session 的「设置 → 在 GitHub 查看新版本」，或直接访问[全部版本](https://github.com/fchangjun/session-personal/releases)。只在点击时打开浏览器，更新由你手动安装。也可以在仓库右上角选择 [**Watch → Custom → Releases**](https://docs.github.com/en/subscriptions-and-notifications/get-started/configuring-notifications#about-custom-notifications) 订阅发布通知。

## 给想读源码的人

Rust 和系统 WebKit 负责桌面界面、流程校验和钥匙串。打包应用自带 Node.js，Playwright 驱动本机 Chrome。[开发与测试](docs/development.md) · [发布流程](docs/releasing.md) · [贡献指南](CONTRIBUTING.md) · [第三方声明](THIRD_PARTY_NOTICES.md)

Session 由社区独立开发，与 OpenAI 及网络服务商无隶属关系。源码及应用按 [PolyForm Noncommercial 1.0.0](LICENSE) 提供，欢迎非商业学习、修改与分享。商业使用需另行获得授权。
