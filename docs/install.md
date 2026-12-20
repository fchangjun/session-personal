# 在 Mac 上安装 Session

**[下载 Session 1.2.0 · Mac 公开预览版](https://github.com/fchangjun/session-personal/releases/download/v1.2.0/Session-1.2.0-macOS-arm64.dmg)**　·　[SHA-256 校验文件](https://github.com/fchangjun/session-personal/releases/download/v1.2.0/Session-1.2.0-macOS-arm64.dmg.sha256)　·　[发布说明](https://github.com/fchangjun/session-personal/releases/tag/v1.2.0)

本版为 **1.2.0（构建 3）**。应用使用临时签名，未经 Apple 公证。本机 Gatekeeper 分发检查未通过，macOS 可能阻止首次启动。无需修改系统安全设置。

1. 使用 Apple 芯片 Mac、macOS 14 或更新版，并将 [Google Chrome](https://www.google.com/chrome/) 安装在「应用程序」中。安装包不需要额外运行时。
2. 将 DMG 和同名的 .sha256 校验文件放在一个目录。在该目录运行下方命令，确认结果为 OK。摘要用于核对文件完整性，不能验证开发者身份。
3. 退出旧版，打开镜像，将「Session 个人订阅」拖入「应用程序」。推出镜像，再启动应用。在「设置」第一行核对版本。
4. macOS 可能阻止未公证应用首次启动。请核对来源并参阅 [Apple 的说明](https://support.apple.com/zh-cn/102445)。来源不明、摘要不一致或系统提示有害时，请停止安装。

```sh
shasum -a 256 -c Session-1.2.0-macOS-arm64.dmg.sha256
```

本版 DMG 的 SHA-256 为 `f35447640b8a05f121e4eb45cb140e06c04ae5e78fe3080d7e66f22ce0b71264`。

## 从旧版升级

从 1.1.0 起，应用不访问苹果钥匙串。只存在钥匙串里的资料需要重新填写。已有的旧工作台 cards.json 仍然可以只读匹配。选择保存后，完整卡号、节点密码等资料会按选项以明文写入本机。详见[资料路径和清理说明](../SECURITY.md)。

## 使用

默认使用「本机环境」，也可选择「代理环境」测试获授权的节点。验证本人账号并核对邮箱，选择套餐。

在付款页，直接在卡号框粘贴单张卡的资料，或在「记录」中带入当前账号的已存卡和账单。核对卡号、有效期和持卡人，重新预填时需再次输入安全码。

首次填写付款资料时可点「参考地址」，按州和城市选择公开场所的地址格式，随后改为自己在发卡行登记的地址。各项都能手动修改。公共场所地址不能代替本人地址，也不能据此确定税费。最后在官网核对账号、金额及续费条款，自行确认付款。

## 更新与卸载

「设置 → 在 GitHub 查看新版本」仅在点击后打开发布页。删除应用不会自动移除本地 JSON、旧版钥匙串条目或导出的文件。请根据[隐私说明](../SECURITY.md)按需清理。
