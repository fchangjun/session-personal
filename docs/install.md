# 在 Mac 上安装 Session

**[下载 Session 1.0.0 · Mac 公开预览版 · Apple 芯片](https://github.com/fchangjun/session-personal/releases/download/v1.0.0/Session-1.0.0-macOS-arm64.dmg)**　·　[SHA-256 校验文件](https://github.com/fchangjun/session-personal/releases/download/v1.0.0/Session-1.0.0-macOS-arm64.dmg.sha256)　·　[历史版本](https://github.com/fchangjun/session-personal/releases)

普通临时签名，未经过 Apple 公证，macOS 可能阻止首次启动。安装前请查看下方的签名说明。也可以[从源码运行](development.md)。

## 这台 Mac 能用吗？

- 在苹果菜单里点「关于本机」，确认芯片为 Apple 系列，macOS 版本为 14 或更高。
- 需要 [Google Chrome](https://www.google.com/chrome/)，安装在「应用程序」文件夹。即使你平时使用 Safari，本工具也需要 Chrome。
- DMG 中的应用已包含 Node.js 和 Playwright。安装包用户无需安装编译工具。当前未提供 Intel Mac、Windows 或 Linux 安装包。

## 从发布页安装

1. 从[本项目发布页](https://github.com/fchangjun/session-personal/releases)打开所需版本，阅读签名说明，在 Assets 里选择文件名以 `macOS-arm64.dmg` 结尾的文件。`Source code` 是开发者使用的源代码压缩包。
2. 需要校验时，同时下载同名的 `.dmg.sha256`。在两个文件所在的文件夹打开终端，运行 `shasum -a 256 -c` 加空格，再将校验文件拖进终端，按回车。输出 `OK` 表示与发布的摘要一致。校验和不能验证开发者身份。
3. 退出旧版，打开 DMG，把「Session 个人订阅」拖到「应用程序」，推出镜像。从「应用程序」启动。

> [!WARNING]
> 1.0.0 公开预览版的应用和内置服务使用普通临时签名，未开启强化运行时，没有 Developer ID 签名，也未经过 Apple 公证。本机 Gatekeeper 分发检查未通过，下载后 macOS 可能阻止首次启动。检查工具报告缺少公证票据，并返回 `Internal Xprotect Error`，未能确认 XProtect 检查结果。请先查看 [Apple 关于安全打开 App 的说明](https://support.apple.com/zh-cn/102445)。来源无法确认、摘要不一致或系统提示应用有害时，请停止安装。无需修改全局安全设置。

## 核对本次下载

如果两个文件都保存在默认的「下载」目录，且文件名未变，可以在终端运行以下命令。

```sh
cd "$HOME/Downloads"
shasum -a 256 -c Session-1.0.0-macOS-arm64.dmg.sha256
```

本次 DMG 的 SHA-256 为 `6e2739c689826530bb10ccce001e8221a3b5d3df67a690c878b7206a45e64478`。

## 如何确认装对了版本？

打开 Session 的「设置」，第一行应显示 **Session · 个人订阅 1.0.0**。本次构建号为 `1`，对应的 [GitHub 标签为 `v1.0.0`](https://github.com/fchangjun/session-personal/releases/tag/v1.0.0)，发布页上的「Pre-release」表示当前仍为公开预览版。

如果你已安装首发当天带有内部版本号的包，请先结束会话、退出应用，再用本页的安装包替换。更正后显示的版本数字会变小，订阅功能保持不变。

## 更新与卸载

在「设置」或 Mac 菜单栏的 Session 菜单中选择「在 GitHub 查看新版本」，核对版本号和更新记录。先结束会话、退出应用，再将新版拖入「应用程序」替换旧版。应用不会在后台下载更新。

删除应用不会自动移除钥匙串资料和已导出的 JSON。需要清除时，请先按[隐私说明](../SECURITY.md)操作。
