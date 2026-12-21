<div align="center">

<img src="docs/session.png" width="76" height="76" alt="Session">

# Session · ChatGPT 自助订阅助手

### 自己订 Plus / Pro，省下代充费，也不用交出账号。

一屏对比菲律宾和美国的历史报价。核对邮箱后，自动带回这个账号保存过的账单。

**最后一步，你亲自在 ChatGPT 官网确认付款。**

### 下载 Session 1.3.2 · Mac 公开预览版

**[↓ Apple 芯片版（arm64）](https://github.com/fchangjun/session-personal/releases/download/v1.3.2/Session-1.3.2-macOS-arm64.dmg)　·　[↓ Intel 版（x86_64）](https://github.com/fchangjun/session-personal/releases/download/v1.3.2/Session-1.3.2-macOS-x86_64.dmg)**

**[▶ 观看完整视频教程（1 分 34 秒）](#视频教程)**　·　[下载 1080p 视频（MP4，16.3 MB）](https://github.com/fchangjun/session-personal/releases/download/v1.3.0/Session-1.3.0-Full-Tutorial-zh-CN.mp4)

[安装指南](docs/install.md)　·　**[低价订阅焚决](docs/ph-subscription-guide/)**　·　[版本说明与校验值](https://github.com/fchangjun/session-personal/releases/tag/v1.3.2)　·　[已发布版本](https://github.com/fchangjun/session-personal/releases)　·　[更新记录](CHANGELOG.md)　·　[从源码运行](docs/development.md)

macOS 14 及以上　·　在「苹果菜单 → 关于本机」查看芯片或处理器　·　[仅限非商业使用](LICENSE)

预览版使用临时签名，未经 Apple 公证，未通过本机 Gatekeeper 分发检查，macOS 可能阻止打开。[查看签名与校验说明](docs/install.md)

</div>

**首次使用时，先在「选择环境」检查内核。** 已安装匹配版本的 Camoufox 可以直接使用。若显示「Camoufox 未就绪」，点击「安装内核」并确认。下载约 1.3 GB，安装时需要 4.5 GB 可用空间。[内核安装与使用](docs/install.md#安装-camoufox)

## 同一档 Pro，两个参考价差了约 ¥390

在 2026 年 10 月 13 日的[历史快照](desktop/rust/ui/model.js)里，Pro 200 的菲律宾报价折合约 **¥944**，美国报价折合约 **¥1,334**。Plus、Go 和各档 Pro 放在同一屏，原币金额、人民币估算和当前账号一起看。

![Session 套餐页，显示已核对的邮箱、当前套餐、菲律宾与美国的历史报价](docs/screenshots/plans.png)

快照只供比较。可订地区、套餐、税费、实付金额和续费条件以本人账号在官网看到的内容为准。请遵守所在地要求和服务条款。

## 最怕付完款，才发现订到了另一个号

浏览器里登着工作邮箱，想升级的却是私人号。Session 会为这次订阅单独开一个浏览器窗口，不用先退出日常浏览器。

- **核对账号。** 登录后显示官网核实的邮箱。凭证中带的邮箱与官网不符时，流程会停下。预填前还会再核对一次。
- **选好套餐。** Session 帮你打开对应的官网结账流程。需要人机验证时，在原窗口完成后点「重新检查登录」。
- **付款自己来。** 可以让 Session 预填资料，也可以点「在官网手动填写」。两种方式都会先切到官网「银行卡」的新卡表单，不修改官网保存的旧卡。条款、银行验证和最终付款都由你确认。

## 上次这个账号，用的是哪张卡？

下次核对到同一个邮箱时，Session 会带回最近用过且未过期的已存卡和账单地址。想换一张卡，可以在「记录」中点击「带入资料」。请核对尾号并重新输入安全码。

使用新卡时，可以在卡号框直接粘贴单张卡的资料，逐项核对识别结果。点击眼睛可临时查看卡号或本次安全码，切换窗口或经过 15 秒会自动隐藏。

![使用模拟资料展示按邮箱匹配的上次预填套餐、卡片尾号及可逐项复制的账单地址](docs/screenshots/billing.png)

旧版截图使用模拟账号和账单。「曾预填」只表示表单填过，扣款结果请在官网查账单。

## 第一次使用

1. **选择环境。** 按[安装说明](docs/install.md)打开应用，默认使用「本机环境」。需要使用代理时选择「代理环境」，填写并测试获授权的节点。无需先指定国家或地区。
2. **验证本人账号。** 在可信设备上粘贴自己的 `sessionToken` 或包含它的完整会话 JSON，点击「验证并打开 Camoufox」。官网要求额外验证时，请在独立窗口完成。凭证明文显示，提交后输入框会清空。请先关闭录屏和共享。
3. **选择套餐。** 核对官网邮箱和当前套餐，选择要订阅的个人套餐。
4. **填写付款资料。** 选择手动填写或预填本人的卡片和账单地址。请按发卡行登记信息填写，使用参考地址时务必改成本人资料。付款前在官网核对邮箱、套餐、币种、总价和续费条款。完成后结束会话。

> [!IMPORTANT]
> 会话凭证可以用来访问账号，切勿发给他人。勾选保存后，节点密码、完整卡号、有效期和账单信息会按所选项目以明文写入本地 JSON。安全码每次重填。原来只存在钥匙串中的资料需要重新输入。[资料路径与清理方式](SECURITY.md)

## 视频教程

视频先对比 Plus 和 Pro 200 的历史月费，再用 **Session 1.3.0** 演示 Pro 200 的订阅流程。测试账单自动填好后，演示停在「已预填」，未提交付款。

https://github.com/user-attachments/assets/419ea4ce-f852-4cb1-b633-69e8a99caea3

点击播放器的音量按钮可听中文解说。也可以[单独打开视频](https://github.com/user-attachments/assets/419ea4ce-f852-4cb1-b633-69e8a99caea3)。

| 时间 | 演示内容 |
| --- | --- |
| 00:00 | 对比美区与菲律宾区的 Plus 和 Pro 200 历史月费 |
| 00:16 | 下载安装浏览器内核，连接菲律宾短期节点 |
| 00:37 | 用测试 Token 登录，核对账号并选择 Pro 200 |
| 00:55 | 填写测试卡资料，核对账单地址 |
| 01:15 | 自动打开结账页、切换到银行卡表单并预填资料 |

## 下次更新去哪找？

打开 Session 的「设置 → 在 GitHub 查看新版本」，或直接访问[全部版本](https://github.com/fchangjun/session-personal/releases)。只在点击时打开浏览器，更新由你手动安装。也可以在仓库右上角选择 [**Watch → Custom → Releases**](https://docs.github.com/en/subscriptions-and-notifications/get-started/configuring-notifications#about-custom-notifications) 订阅发布通知。

## 给想读源码的人

Rust 负责桌面宿主、网络、会话、预填和打包。系统 WebKit 显示内置界面，Rust 通过专用进程管道驱动 Camoufox。[开发与测试](docs/development.md) · [发布流程](docs/releasing.md) · [贡献指南](CONTRIBUTING.md) · [第三方声明](THIRD_PARTY_NOTICES.md)

Session 由社区独立开发，与 OpenAI 及网络服务商无隶属关系。源码及应用按 [PolyForm Noncommercial 1.0.0](LICENSE) 提供，欢迎非商业学习、修改与分享。商业使用需另行获得授权。
