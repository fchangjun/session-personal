# 开发与验证

使用 Apple 芯片 Mac、macOS 14 或更新版、Xcode 命令行工具和 Rust 1.88 或更新的稳定版。将 Google Chrome 安装在 /Applications/Google Chrome.app。两个 Cargo 项目都提交了锁文件。首次编译会下载依赖。

## 从源码运行

在仓库根目录运行 `./启动预览.command`，也可直接双击。开发预览与安装版共用本机资料。测试时使用模拟流程，避免操作本人资料。

| 命令 | 检查范围 |
| --- | --- |
| `./启动预览.command --test` | Rust 流程、存储、地址数据、回环代理和离线 Chrome |
| `./启动预览.command --smoke` | 在系统 WebKit 里自动跑四步，使用模拟服务和内存存储 |
| `cargo test --locked --release --manifest-path scripts/package/Cargo.toml` | 打包与签名校验逻辑 |
| `./build.command` | 编译、临时签名、生成只读 DMG、验收安装副本和摘要 |

使用以下命令检查格式和编译器提示。

```sh
for manifest in desktop/rust/Cargo.toml scripts/package/Cargo.toml
do
  cargo fmt --manifest-path "$manifest" -- --check
  cargo clippy --manifest-path "$manifest" --locked --release --all-targets -- -D warnings
done
```

Chrome 用例使用临时目录、模拟页面和本机回环服务，缺少 Chrome 时会跳过对应测试。CI 会先检查 Chrome 是否存在。窗口测试需要已登录的桌面。测试不覆盖实际订阅、银行验证或官网未来的变化。

## 模块边界

- [main.rs](../desktop/rust/src/main.rs) 管理窗口、系统菜单、剪贴板和 WebKit 消息。内置 HTML、CSS 和浏览器端脚本随 Rust 可执行文件分发，界面无外部网络访问权限。
- [flow.rs](../desktop/rust/src/flow.rs) 核对操作顺序、账号和保存意愿。[worker.rs](../desktop/rust/src/worker.rs) 在进程内调度可取消的 Rust 任务。
- [proxy.rs](../desktop/rust/src/proxy.rs) 处理协议识别、节点认证、系统中继和域名解析。代理环境只为本次会话启动回环 CONNECT 转发，支持 HTTPS 网站的 443 端口。
- [browser.rs](../desktop/rust/src/browser.rs) 通过 Chrome DevTools Protocol 的进程管道驱动独立 Chrome，不开放调试端口。[checkout.rs](../desktop/rust/src/checkout.rs) 检查来源和套餐，在受信任页面的隔离上下文中读写表单，不勾选条款或提交付款。
- [vault.rs](../desktop/rust/src/vault.rs) 原子替换本地 JSON。[cards.rs](../desktop/rust/src/cards.rs) 校验卡片、读取旧档。[history.rs](../desktop/rust/src/history.rs) 和 [export.rs](../desktop/rust/src/export.rs) 只导出脱敏记录。

## 离线地址

[邮编目录](../public/us-billing-regions.json) 由现有 GeoNames 数据整理。[参考地址](../public/us-address-examples.json) 以州代码、邮政地名为键，记录场所、街道、邮编和来源。数据出处见[第三方声明](../THIRD_PARTY_NOTICES.md)。保留五位邮编的前导零。补充样本时应核对同一州、地名及邮编，限定公开场所，避免重复地址或私人住址。原有邮编更新脚本仅用于维护数据，更新后需重新跑测试。
