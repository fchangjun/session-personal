# 开发与验证

## 从源码运行

请使用 Apple 芯片 Mac 和 macOS 14 或更高版本。将 Google Chrome 安装在 `/Applications/Google Chrome.app`，准备 Xcode 命令行工具、Rust 1.88 或更新版及 Cargo、Node.js 22.15 或更新版和 npm。建议使用稳定版 Rust 和 Node.js 24。

在仓库根目录执行以下命令。首次运行需要下载依赖。

```sh
npm ci --ignore-scripts
npm start
```

看到「开发预览」即可开始使用。安装依赖后也可双击[启动预览.command](../启动预览.command)。想先看完整流程可运行 `npm run desktop:smoke`，模拟窗口自动操作后退出，无需登录或输入支付资料。

## 从窗口到 Chrome

桌面端使用 Rust、系统 WebKit 和本机 Node.js 子进程。开发预览从源码目录启动服务，应用包从自身的 `Contents/Helpers/node` 和 `Contents/Resources/launcher/` 启动服务。打包时使用根目录的 npm 锁文件。

1. [main.rs](../desktop/rust/src/main.rs) 在 WebKit 中载入内置页面资源，处理系统菜单、用户发起的剪贴板操作及保存面板。
2. [flow.rs](../desktop/rust/src/flow.rs) 校验网络选择、登录状态和套餐。界面发出的操作必须经过原生宿主。只允许在用户点击时打开预设的外部页面。
3. [worker.rs](../desktop/rust/src/worker.rs) 与 [personal-transport.js](../src/personal-transport.js) 通过标准输入输出传递逐行 JSON。没有供网页调用的 HTTP 控制接口。选择节点时使用的回环代理仅用于转接浏览器流量。
4. [personal-service.js](../src/personal-service.js) 调用 [session-manager.js](../src/session-manager.js) 与 Playwright 控制独立 Chrome。服务器暂未返回用户时会有限重试，持续为空则等待人工核对。已登录但缺少邮箱时，才尝试从当前浏览器的账户设置确认邮箱。预填前再次核对。
5. [vault.rs](../desktop/rust/src/vault.rs) 管理钥匙串资料。[history.rs](../desktop/rust/src/history.rs) 选取允许展示与导出的字段，[export.rs](../desktop/rust/src/export.rs) 通过系统保存面板写入 JSON。

## 本地验证

在仓库根目录安装依赖。完整检查需要已登录桌面会话的 Mac、Chrome 和命令行开发工具。工具链应能在终端中直接调用 `node`、`npm`、`cargo`、`swift` 和 `openssl`。

```sh
npm ci --ignore-scripts
cargo fmt --manifest-path desktop/rust/Cargo.toml -- --check
npm run desktop:check
```

| 命令 | 覆盖范围 |
| --- | --- |
| `npm run desktop:unit` | Rust 状态切换、资料脱敏、导出与保存 |
| `npm test` | Node.js 测试。部分 Chrome 用例依据环境跳过 |
| `npm run desktop:integration` | 开启完整 Chrome 结账测试，运行所有 JavaScript 测试 |
| `npm run desktop:smoke` | 运行源码预览窗口，用模拟服务自动完成流程 |
| `npm run desktop:test` | 构建临时应用，以独立目录、内存存储和模拟服务测试 WebKit |
| `npm run desktop:check` | 依次执行 unit、integration 和 test 三项桌面检查 |

测试使用临时资料目录、保留域名、模拟响应和回环服务。无需提供真实账号、代理或卡片。测试不覆盖真实官网变化、实际支付、银行验证或个人钥匙串授权。GitHub 工作流只运行格式、Rust 单元及 Chrome 集成检查，无需发布凭据。

## 打包

如只需生成应用可运行 `npm run desktop:build`。生成本机临时签名的只读镜像并验证安装副本时使用以下命令。

```sh
npm run desktop:dist
npm run desktop:verify
```

打包脚本使用 Swift 生成应用图标，按文件清单复制服务模块，并为内置 Node.js 和应用添加本机临时签名。如果当前 Node.js 安装缺少授权文件，请将 `NODE_LICENSE_PATH` 设为该版本的 LICENSE 文件路径。镜像验收会在临时目录中拷出应用、弹出镜像并检查安装副本。构建过程会替换主程序中的本机路径，并从锁定的 Cargo 依赖收集许可。生成的本机产物在 `outputs/`，不随源码提交。临时签名未经过 Apple 公证，macOS 可能会阻止启动。对外分发请先阅读[发布流程](releasing.md)。

- `desktop:preview` 生成公开预览版。主程序和内置服务使用普通临时签名，未开启强化运行时。安装副本验收会记录 macOS 的分发检查结果。使用 `desktop:verify:preview` 复验。
- `desktop:internal` 生成临时签名的测试镜像。它会关闭该构建的强化运行时，不能作为正式分发包。使用 `desktop:verify:internal` 复验。
- `desktop:release` 仅供有权签名和分发的维护者使用。此命令会将应用和镜像提交给 Apple 公证，需要本机 Developer ID 身份指纹 `SESSION_DEVELOPER_ID` 和钥匙串公证配置名 `SESSION_NOTARY_PROFILE`。使用 `desktop:verify:release` 复验。不要在仓库中保存签名材料。
- 更新版本时同步 `package.json`、`package-lock.json`、`desktop/rust/Cargo.toml`、`Cargo.lock`、`Info.plist` 和安装说明。构建编号取自 `package.json` 的 `macOSBuild`。界面从 Rust 读取版本。

## 地区数据

`python3 scripts/update-billing-regions.py` 会从 GeoNames 下载美国邮编数据并重建四州子集。正常运行或构建无需执行。更新后请核对文件中的来源、时间、摘要和许可信息。
