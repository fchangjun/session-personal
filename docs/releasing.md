# 构建与分发

先在 [Cargo.toml](../desktop/rust/Cargo.toml)、Cargo.lock、[Info.plist](../desktop/rust/Info.plist) 和[安装说明](../desktop/rust/使用前请读.txt) 中对齐版本，递增 CFBundleVersion。按[开发说明](development.md)检查两套 Rust 工程、离线 Camoufox 和 WebKit 窗口。

## 本机试用

在仓库根目录运行 `./build.command`。脚本调用 [Rust 打包工具](../scripts/package.rs)，使用锁定依赖、预制图标、原生签名与磁盘工具。默认只在本机进行临时签名，不提交公证，不上传安装包。

默认使用当前 Rust 工具链的架构。Apple 芯片 Mac 可在原生终端分别生成两份安装包。交叉编译 Intel 版前需安装对应 Rust 目标，验收 Intel 安装副本时需要 Rosetta。Intel Mac 可以直接运行 `./build.command --arch x86_64`。

```sh
./build.command --arch arm64
rustup target add x86_64-apple-darwin
./build.command --arch x86_64
```

在 `outputs/v版本号/arm64/` 和 `outputs/v版本号/x86_64/` 取得各自的应用、DMG、同名 SHA-256 校验文件和安装说明。打包工具拒绝覆盖同版本同架构的现有目录。需重复构建时可用 `--output` 指定另一个输出父目录。

打包时检查应用文件清单、版本、架构、签名、资源内容、许可和本机路径，拒绝旧服务文件。挂载只读镜像、复制应用并推出镜像后，在隔离的用户目录中执行安装副本的 `--check-install`。自检会载入 WebKit 并验证内核检测服务。新用户可以在第一步安装 Camoufox，允许使用空缓存启动。另行运行 `--check-install --camoufox` 时会核对已安装内核和核心文件摘要，校验失败会返回非零退出码。自检不打开用户资料、登录网站或下载组件。

## 验证内核

发布前用独立缓存验证当前架构的真实下载、校验、解压和浏览器启动。首次运行需要约 1.3 GB 下载流量和 4.5 GB 可用空间。测试完成后浏览器退出，临时资料清除，不访问订阅网站。下面的命令会打印本次测试缓存的位置，复核后可单独移走该目录。

```sh
check_root="$(mktemp -d)" || exit 1
echo "$check_root"
SESSION_TEST_CAMOUFOX_ROOT="$check_root/official" \
  cargo test --locked --release --manifest-path desktop/rust/Cargo.toml \
  browser::tests::release_camoufox_install_and_launch -- --exact --ignored --test-threads=1
```

在 [GitHub Actions](../.github/workflows/check.yml) 分别检查两种 Mac 的原生测试结果。发布时将两份 DMG 和各自的 `.sha256` 上传到同一个版本，核对下载文件与本地摘要。

## Developer ID 分发

仅在确认有权使用证书及向 Apple 送审时使用 `./build.command --release`。该命令要求明确设置 SESSION_DEVELOPER_ID 和 SESSION_NOTARY_PROFILE，调用系统签名工具和 Apple 公证服务，检查票据及分发状态。正式版的签名身份和公证配置仅供构建机使用，应用不使用它们保存个人资料。

## GitHub Release

发布标题只写 `Session <版本号>`。例如，标签 `v1.3.2` 对应的标题是 `Session 1.3.2`。功能变更、适用芯片、下载链接、校验值、签名和测试范围都写在更新说明正文中。

源码中不要包含工具链、会话、代理、卡片、导出文件、安装包或签名材料。构建命令不会创建 Git 标签、发布 GitHub Release 或通知用户。
