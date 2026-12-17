# 发布 Mac 版

每个版本都在 [GitHub Releases](https://github.com/fchangjun/session-personal/releases) 保留独立标签、说明、DMG 和同名的 SHA-256 校验文件。仓库只保存源代码、文档和测试素材。应用菜单固定打开版本列表，所以预览版、正式版和历史版本都能找到。

## 1. 准备版本

1. 首发版本为 `1.0.0`，内部构建号从 `1` 开始。同步 `package.json`、`package-lock.json`、`desktop/rust/` 下的 `Cargo.toml`、`Cargo.lock`、`Info.plist` 和 `使用前请读.txt`。后续发布时同步递增内部构建号 `macOSBuild` 与 `CFBundleVersion`。更新[安装说明](install.md)和[更新记录](../CHANGELOG.md)。
2. 在 Apple 芯片 Mac 上执行[完整检查](development.md)，确认至少有一次从干净源码开始的构建。检查镜像里的使用说明、隐私提示和第三方许可。
3. 记下提交哈希。发布后不要替换同一标签下的文件。需要重打包时，使用新版本号或新的预览序号。

## 2. 选择渠道

### 预览版

```sh
npm run desktop:preview
node scripts/prepare-assets.js preview
```

`desktop:preview` 依次执行单元测试、集成测试、WebKit 窗口测试、打包和安装副本验收。该渠道对主程序和内置服务使用普通临时签名，未开启强化运行时。安装副本的系统检查结果保存在 `outputs/preview-<版本>-arm64/` 的 `.assessment.json` 文件中，可用 `npm run desktop:verify:preview` 复验。

临时签名的完整性检查无法验证开发者身份。公开预览时请在下载链接旁标明未经 Apple 公证、系统可能阻止启动，附上 [Apple 的说明](https://support.apple.com/zh-cn/102445)。在 GitHub 勾选 Pre-release。内测命令 `desktop:internal` 生成的镜像用于受控测试，单独存放。

### 正式版

先按[开发说明](development.md)准备授权的 Developer ID Application 证书和 Apple 公证配置。正式构建会提交给 Apple，完成应用和磁盘镜像公证，再对安装副本执行系统分发检查。

```sh
npm run desktop:release
npm run desktop:verify:release
node scripts/prepare-assets.js stable
```

两种渠道的整理命令只从各自的验收目录复制安装包，校验字节并按新文件名写出摘要。已有的输出目录会保留。整理命令不会执行签名、公证或上传，不能替代上面的验收。

## 3. 草稿与发布

在 GitHub 新建 Release 草稿，将目标指向实际构建的提交。`preview` 保留应用版本号，例如 `v1.0.0` 对应 `Session-1.0.0-macOS-arm64.dmg`，同时在 GitHub 标为 Pre-release。

`stable` 也会使用不带后缀的标签，两种渠道不能共用同一标签。若某个版本计划先预览再正式发布，可在首次预览时使用 `node scripts/prepare-assets.js preview.1` 生成带序号的标签，为正式包保留不带后缀的标签。已公开的标签不得用于其他构建。

上传 `outputs/<标签>/` 里的 DMG 及校验文件，说明主要变化、兼容环境、签名状态、限制、安装和升级步骤，并注明[非商业许可](../LICENSE)。

在草稿中核对标签、目标提交、文件大小和摘要。正式公开后，在未登录的浏览器里验证下载和校验。将首页按钮指向本次的完整下载地址，保留版本列表入口。预览版使用明确的标签链接，详情见 [GitHub 版本链接说明](https://docs.github.com/zh/repositories/releasing-projects-on-github/linking-to-releases)。

下载两个文件到同一目录后，可在该目录运行以下命令，把文件名换成实际下载的版本。

```sh
shasum -a 256 -c Session-1.0.0-macOS-arm64.dmg.sha256
```

输出 `OK` 表示文件与该摘要一致。如果来源不明、校验失败或系统提示有害，请停止安装。
