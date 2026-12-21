# 构建与分发

先在 [Cargo.toml](../desktop/rust/Cargo.toml)、Cargo.lock、[Info.plist](../desktop/rust/Info.plist) 和[安装说明](../desktop/rust/使用前请读.txt) 中对齐版本，递增 CFBundleVersion。按[开发说明](development.md)检查两套 Rust 工程、离线 Camoufox 和 WebKit 窗口。

## 本机试用

在仓库根目录运行 `./build.command`。脚本调用 [Rust 打包工具](../scripts/package.rs)，使用锁定依赖、预制图标、原生签名与磁盘工具。默认只在本机进行临时签名，不提交公证，不上传安装包。

成功后在 `outputs/v版本号/` 取得应用、DMG、同名 SHA-256 校验文件和安装说明。已有的版本目录会保留。如需再次构建相同版本，使用 `./build.command --output 另一个目录`。

打包时检查应用文件清单、版本、架构、签名、资源内容、许可和本机路径，拒绝旧服务文件。挂载只读镜像、复制应用并推出镜像后，在隔离的用户目录中执行安装副本的 `--check-install`。自检会载入 WebKit 并验证内核检测服务。新用户可以在第一步安装 Camoufox，允许使用空缓存启动。另行运行 `--check-install --camoufox` 时会核对已安装内核和核心文件摘要，校验失败会返回非零退出码。自检不打开用户资料、登录网站或下载组件。

## Developer ID 分发

仅在确认有权使用证书及向 Apple 送审时使用 `./build.command --release`。该命令要求明确设置 SESSION_DEVELOPER_ID 和 SESSION_NOTARY_PROFILE，调用系统签名工具和 Apple 公证服务，检查票据及分发状态。正式版的签名身份和公证配置仅供构建机使用，应用不使用它们保存个人资料。

将版本、摘要、签名与测试范围写入发布说明。源码中不要包含工具链、会话、代理、卡片、导出文件、安装包或签名材料。构建命令不会创建 Git 标签、发布 GitHub Release 或通知用户。
