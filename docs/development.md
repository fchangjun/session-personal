# 开发与验证

使用 Apple 芯片或 Intel Mac、macOS 14 或更新版、Xcode 命令行工具和 Rust 1.88 或更新的稳定版。在预览第一步可安装[匹配的 Camoufox](install.md#安装-camoufox)。两个 Cargo 项目都提交了锁文件。首次编译会下载依赖。

## 从源码运行

在仓库根目录运行 `./启动预览.command`，也可直接双击。开发预览与安装版共用本机资料。测试时使用模拟流程，避免操作本人资料。

| 命令 | 检查范围 |
| --- | --- |
| `./启动预览.command --camoufox` | 兼容已有快捷入口，与默认预览使用相同的 Camoufox 内核 |
| `./启动预览.command --test` | Rust 流程、安装逻辑、存储、地址数据和回环代理，不依赖浏览器缓存 |
| `./启动预览.command --test-camoufox` | 使用已安装的真实内核和模拟页面检查登录、出口检测、代理、切换新卡和表单。缺少内核时明确报错 |
| `./启动预览.command --smoke` | 在系统 WebKit 里自动跑四步，使用模拟服务和内存存储 |
| `SESSION_TEST_COMPACT=1 ./启动预览.command --smoke` | 在 800 × 610 窗口模拟安装、Token 校验、本机与代理环境切换以及后续步骤 |
| `cargo test --locked --release --manifest-path scripts/package/Cargo.toml` | 打包与签名校验逻辑 |
| `./build.command` | 为当前架构编译、临时签名、生成只读 DMG、验收安装副本和摘要。[指定其他架构](releasing.md#本机试用) |

使用以下命令检查格式和编译器提示。

```sh
for manifest in desktop/rust/Cargo.toml scripts/package/Cargo.toml
do
  cargo fmt --manifest-path "$manifest" -- --check
  cargo clippy --manifest-path "$manifest" --locked --release --all-targets -- -D warnings
done
```

`--test-camoufox` 使用临时目录、模拟页面和本机回环服务。窗口测试需要已登录的桌面。模拟测试不覆盖实际订阅、银行验证或官网未来的变化。

常规 CI 在 Apple 芯片和 Intel Mac 上分别运行离线测试，核对可执行文件架构，并用空缓存检查 WebKit 启动。发布时另做[真实内核安装和启动检查](releasing.md#验证内核)，无需登录账号。

## 模块边界

- [main.rs](../desktop/rust/src/main.rs) 管理窗口、系统菜单、剪贴板和 WebKit 消息。内置 HTML、CSS 和浏览器端脚本随 Rust 可执行文件分发，界面无外部网络访问权限。
- [flow.rs](../desktop/rust/src/flow.rs) 核对操作顺序、账号和保存意愿。[worker.rs](../desktop/rust/src/worker.rs) 在进程内调度可取消的 Rust 任务。
- [proxy.rs](../desktop/rust/src/proxy.rs) 处理协议识别、节点认证、系统中继和域名解析。代理环境只为本次会话启动回环 CONNECT 转发，支持 HTTPS 网站的 443 端口。
- [browser.rs](../desktop/rust/src/browser.rs) 通过 [Juggler](../desktop/rust/src/browser/juggler.rs) 的进程管道驱动 Camoufox，不开放调试端口。[checkout.rs](../desktop/rust/src/checkout.rs) 检查来源和套餐，在受信任页面的隔离上下文中读写表单，不勾选条款或提交付款。
- [camoufox.rs](../desktop/rust/src/browser/camoufox.rs) 按编译目标选择内核，配置临时资料目录、macOS 系统字体、中文优先语言、Gecko 原生指纹保护和 WebRTC 限制。[install.rs](../desktop/rust/src/browser/install.rs) 经用户确认后下载对应构建，校验长度与 SHA-256 后解压，再原子移入缓存。无需 Node、Playwright、fpgen 模型或 GeoIP 数据库。
- 每次启动前按架构核对 [arm64 清单](../desktop/rust/src/browser/camoufox-mac-arm64.manifest)或 [x86_64 清单](../desktop/rust/src/browser/camoufox-mac-x86_64.manifest)。每行依次为 SHA-256、字节数和相对 `Contents` 的路径。更新内核时需分别核对两种架构的版本、下载地址、大小、摘要、文件清单及协议兼容性。
- [vault.rs](../desktop/rust/src/vault.rs) 原子替换本地 JSON。[cards.rs](../desktop/rust/src/cards.rs) 校验卡片、读取旧档。[history.rs](../desktop/rust/src/history.rs) 和 [export.rs](../desktop/rust/src/export.rs) 只导出脱敏记录。

## 离线地址

[邮编目录](../public/us-billing-regions.json) 由现有 GeoNames 数据整理。[参考地址](../public/us-address-examples.json) 以州代码、邮政地名为键，记录场所、街道、邮编和来源。数据出处见[第三方声明](../THIRD_PARTY_NOTICES.md)。保留五位邮编的前导零。补充样本时应核对同一州、地名及邮编，限定公开场所，避免重复地址或私人住址。原有邮编更新脚本仅用于维护数据，更新后需重新跑测试。
