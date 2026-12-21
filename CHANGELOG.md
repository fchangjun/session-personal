# 更新记录

安装包和对应的源代码入口见 [GitHub Releases](https://github.com/fchangjun/session-personal/releases)。每次更新请先阅读该版本的系统要求和签名说明。

## 1.3.2 · 公开预览 · 2026 年 12 月 21 日

[下载 Apple 芯片版或 Intel 版](https://github.com/fchangjun/session-personal/releases/tag/v1.3.2)　·　[安装与升级说明](docs/install.md)

- 「代理环境」里的「访问 NovProxy 官网」现在使用与[教程](docs/ph-subscription-guide/)相同的邀请链接，按钮旁标明「邀请链接」。点击后由默认浏览器打开，应用不会附加节点资料或账号凭证。

## 1.3.1 · 公开预览 · 2026 年 12 月 21 日

[下载 Apple 芯片版或 Intel 版](https://github.com/fchangjun/session-personal/releases/tag/v1.3.1)　·　[安装与升级说明](https://github.com/fchangjun/session-personal/blob/v1.3.1/docs/install.md)

- 新增 Intel Mac 原生安装包，保留 Apple 芯片版。两版均适用于 macOS 14 及以上，在「设置」可查看当前版本和架构。
- 按应用架构安装对应的 Camoufox。两版分别校验压缩包和核心文件，保留已安装的匹配内核。
- 首页新增[低价订阅焚决](docs/ph-subscription-guide/)入口。教程增加章节导航，手机截图按步骤并排展示，点击可看原图。

## 1.3.0 · 公开预览 · 2026 年 12 月 21 日

[下载这个版本的 Mac 安装包](https://github.com/fchangjun/session-personal/releases/tag/v1.3.0)　·　[安装与升级说明](https://github.com/fchangjun/session-personal/blob/v1.3.0/docs/install.md)

- 手动填写和自动预填都会先切到官网「银行卡」的新卡表单。应用按控件标识、名称和选中状态定位入口，等到新卡号可输入才继续。已打开的新卡表单会保留，官网保存的旧卡不会被更新。
- 本机和代理环境统一使用 Camoufox。第二步粘贴本人的 sessionToken 或完整会话 JSON，即可打开独立窗口并核对账号。
- 优先请求简体中文页面，使用 macOS 系统字体。启用内核自带的指纹保护，结束会话后清理临时资料。
- 首屏可按需安装和重新检测指定版本的 Camoufox。安装前核对文件大小和 SHA-256，缺少组件时不会切换到其他浏览器。

## 1.2.0 · 公开预览 · 2026 年 12 月 20 日

[下载这个版本的 Mac 安装包](https://github.com/fchangjun/session-personal/releases/tag/v1.2.0)　·　[安装与升级说明](https://github.com/fchangjun/session-personal/blob/v1.2.0/docs/install.md)

- 可以在卡号框粘贴单张卡的资料，核对识别出的有效期、安全码和持卡人。换贴另一张卡时会清空上一张卡的这三项资料。
- 卡号和本次安全码可以分别查看，切换窗口或经过 15 秒后自动隐藏。
- 在同一账号的「记录」中可以带入仍有效的已存卡和账单。美国账单地址会自动匹配州、城市和邮编，未收录的地区可以手动填写。
- 改进套餐弹窗、网站验证后的重试和分步展开的付款表单。只恢复本次所选套餐对应的结账页，填写卡片时会检查输入框焦点。

## 1.1.0 · 公开预览 · 2026 年 12 月 18 日

[下载这个版本的 Mac 安装包](https://github.com/fchangjun/session-personal/releases/tag/v1.1.0)　·　[安装与升级说明](https://github.com/fchangjun/session-personal/blob/v1.1.0/docs/install.md)

- 首屏只保留「本机环境」「代理环境」，代理检测不限制出口地区。
- 勾选保存的资料写入个人目录下的明文 JSON，不访问旧钥匙串。继续只读匹配旧版 cards.json。
- 「付款资料」增加美国四州公开场所地址参考，选入后可修改全部地址字段。
- Rust 接管代理、Chrome 会话、账号核对、结账预填和安装包构建，移除 Node.js 与 Playwright。沿用系统 WebKit 界面和本人确认付款的流程。

## 1.0.0 · 首次公开发布 · 2026 年 12 月 17 日

[下载这个版本的 Mac 安装包](https://github.com/fchangjun/session-personal/releases/tag/v1.0.0)　·　[安装与更新说明](https://github.com/fchangjun/session-personal/blob/v1.0.0/docs/install.md)

Session 从 **1.0.0** 开始对外编号。首个公开预览版提供 Apple 芯片 Mac 的 DMG 安装包，内置运行时，无需安装开发工具。应用和内置服务使用普通临时签名，没有开启强化运行时，未经 Apple 公证，macOS 可能阻止首次启动。

- **先核对账号，再填账单。** 订阅使用单独的 Chrome 窗口，预填前再次核对邮箱。日常使用的浏览器无需退出。
- **同屏比较个人套餐。** 菲律宾和美国的历史报价、原币金额和人民币估算放在一起，报价日期为 2026 年 10 月 13 日。
- **记住这个账号上次用过的资料。** 可以按邮箱找回已保存的卡片和地址，安全码每次重填。保留官网手填入口。
- **支持本地网络。** 可选用已有且获授权的节点，在登录前检查连接。
- **手动查看更新。** 从「设置」或 Mac 菜单栏的 Session 菜单打开 GitHub 版本页，不在后台下载或安装。
- **打包改进。** 安装副本检查本机路径、第三方许可、应用签名和启动结果，生成对应的 SHA-256 校验文件。

Apple 芯片 Mac，macOS 14 及以上，需要已安装的 Google Chrome。引用历史价格不保证当前可订或到账金额，预填结果也不能证明付款成功。
