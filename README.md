# Session 个人订阅

在 Mac 上核对本人的 ChatGPT 账号、查看个人套餐，并在独立的 Chrome 窗口中预填结账资料。你也可以直接在官网填写。**付款、条款确认和银行验证始终由本人在官网完成。**

本项目由社区独立开发，与 OpenAI 和各网络服务商没有隶属关系。源码基于 2.0.5，按 [PolyForm Noncommercial 1.0.0](LICENSE) 公开，供非商业学习、研究和实践使用。商业使用需另行获得授权。

![默认选择本地网络的桌面界面](docs/screenshots/network.png)

## 从源码运行

使用 Apple 芯片 Mac 和 macOS 14 或更高版本。请准备以下环境。

- Google Chrome 安装在 `/Applications/Google Chrome.app`。
- Xcode 命令行工具、Rust 1.88 或更新版及 Cargo。建议使用稳定版工具链。
- Node.js 22.15 或更新版和 npm。推荐 Node.js 24。

在仓库根目录执行以下命令。第一次安装和编译需要下载锁定的 npm 包和 Rust 依赖。

```sh
npm ci --ignore-scripts
npm start
```

看到「开发预览」后即可使用。安装依赖后也可双击 [启动预览.command](启动预览.command)。只想用模拟数据体验流程，可运行 `npm run desktop:smoke`，测试窗口会自动操作并退出。

## 使用流程

1. **配置网络**。默认沿用 Mac 的网络设置，无需节点。选择自有节点时需先通过连接测试。请遵守服务条款和所在地的使用限制。
2. **验证账号**。只使用本人的会话凭证。凭证会在输入框内明文显示，请避开录屏和屏幕共享。应用在独立的 Chrome 窗口里核对登录结果。如需人工验证，请在该窗口完成，再点击「重新检查登录」。
3. **选择套餐**。核对邮箱后再选择。界面中的套餐和价格来自历史快照，实际可用性、金额和续费条件以官网为准。[查看模拟套餐界面](docs/screenshots/plans.png)
4. **填写资料**。使用本人的卡片与登记地址，或选择「在官网手动填写」。提交前请自行核对官网信息。完成操作后结束会话。

**隐私提醒**　勾选保存后，应用可能在本机钥匙串中保存完整卡号、有效期和账单地址。导出的 JSON 含邮箱与账单地址。请勿把凭证、卡片、节点或导出文件发给任何人。详见[数据存储与清理](SECURITY.md)。

## 构建和测试

| 命令 | 用途 |
| --- | --- |
| `npm run desktop:build` | 构建本机应用，输出到 `outputs/Session 个人订阅.app` |
| `npm run desktop:check` | 运行 Rust 测试、Chrome 集成测试和打包后的 WebKit 窗口测试 |
| `npm run desktop:dist` | 构建本机应用与只读 DMG |
| `npm run desktop:verify` | 核对 DMG、安装副本、签名、启动和模拟流程，通过后生成或校验 SHA-256 |

本机构建使用临时签名，未经 Apple 公证。遇到系统安全警告请停止安装。打包应用自带 Node.js，运行时还需要系统 WebKit 和已安装的 Chrome。

## 代码导览

| 目录 | 内容 |
| --- | --- |
| [desktop/rust/src](desktop/rust/src) | Rust 窗口、步骤校验、钥匙串、导出与子进程通信 |
| [desktop/rust/ui](desktop/rust/ui) | 打包进 Rust 可执行文件的 WebKit 界面 |
| [src](src) | Node.js 子进程、Playwright 浏览器操作、网络与账号核对 |
| [public](public) | 共享解析逻辑、个人套餐信息和本地邮编数据 |
| [scripts](scripts) | 开发预览、macOS 图标、打包与验收脚本 |
| [test](test) | 模拟网站、网络、账号、界面、结账与打包测试 |

继续阅读[开发与验证](docs/development.md)、[贡献指南](CONTRIBUTING.md)和[第三方许可](THIRD_PARTY_NOTICES.md)。截图来自隔离的界面测试，使用模拟资料。
