# 在 Mac 上安装 Session

[Session 1.3.2 公开预览版](https://github.com/fchangjun/session-personal/releases/tag/v1.3.2)（构建 6）适用于 **macOS 14 或更新版**。打开左上角苹果菜单，选择「关于本机」，根据「芯片」或「处理器」一栏下载。

| 「关于本机」显示 | 安装包 | 大小 | SHA-256 |
| --- | --- | ---: | --- |
| Apple M 系列 | [下载 Apple 芯片版（arm64）](https://github.com/fchangjun/session-personal/releases/download/v1.3.2/Session-1.3.2-macOS-arm64.dmg) | 4.93 MB | [下载校验文件](https://github.com/fchangjun/session-personal/releases/download/v1.3.2/Session-1.3.2-macOS-arm64.dmg.sha256) |
| Intel 处理器 | [下载 Intel 版（x86_64）](https://github.com/fchangjun/session-personal/releases/download/v1.3.2/Session-1.3.2-macOS-x86_64.dmg) | 4.80 MB | [下载校验文件](https://github.com/fchangjun/session-personal/releases/download/v1.3.2/Session-1.3.2-macOS-x86_64.dmg.sha256) |

Camoufox 由应用按需下载。无需预装其他浏览器或开发工具。

> [!WARNING]
> 应用使用临时签名，未经 Apple 公证，本机 Gatekeeper 分发检查未通过。macOS 可能阻止首次启动。请核对来源并参阅 [Apple 的说明](https://support.apple.com/zh-cn/102445)。来源不明、摘要不一致或系统提示有害时，请停止安装。

## 安装或升级应用

1. 将 DMG 和同名的 `.sha256` 校验文件放在同一目录。在该目录执行对应架构的命令，确认结果为 `OK`。摘要用于核对下载文件的完整性，不能验证开发者身份。
2. 完成正在进行的操作，结束会话并退出旧版。打开镜像，把「Session 个人订阅」拖入「应用程序」。如果已有旧版，选择替换。
3. 推出镜像，再从「应用程序」启动。可在「设置」第一行核对版本和架构。

```sh
# Apple 芯片版
shasum -a 256 -c Session-1.3.2-macOS-arm64.dmg.sha256

# Intel 版
shasum -a 256 -c Session-1.3.2-macOS-x86_64.dmg.sha256
```

<details>
<summary>手动核对两份 DMG 的 SHA-256</summary>

- Apple 芯片版（arm64） `a22c6ffab081a7a99647b2432f3518dcde7c1b72e2919766082be50c6c904778`
- Intel 版（x86_64） `1184551b8834bfde46d9ae37c5cc9f2ae111488e629a9fe8486c0e9355664c68`

</details>

## 安装 Camoufox

1. 打开「选择环境」。应用会检测与当前安装包架构匹配的 [Camoufox 156.0.1-beta.36](https://github.com/daijro/camoucat/releases/tag/v156.0.1-beta.36)。已就绪时可直接继续。
2. 若提示缺少内核，点击「安装内核」，再点「下载并安装」。应用通过系统网络从 GitHub 下载约 1.3 GB 的文件。安装时需 4.5 GB 可用空间，内核解压后约 2.5 GB。下载不使用应用内的节点设置，可在进度提示旁取消。
3. 应用校验下载文件和内核，安装完成后自动重新检测。下载失败时请确认系统网络能访问 GitHub 并检查可用空间，再重试。

<details>
<summary>查看内核缓存、校验值与修复方法</summary>

缓存根目录为 `~/Library/Caches/camoufox/browsers/official/`。两种架构分别保存，应用也能识别根目录下与当前架构匹配的 `156.0.1-beta.36/`。

- Apple 芯片版使用 `156.0.1-beta.36-0ad5663e/`，压缩包的 SHA-256 为 `0ad5663e40f4a2a836e28747256b79f39a5105905f1b244139a7a391f85fda32`。
- Intel 版使用 `156.0.1-beta.36-abe133d2/`，压缩包的 SHA-256 为 `abe133d2b1c7a8afe5a6af5f44adfd3169b16d4cc2268e99a81a41a6853f5782`。

若提示安装不完整，请先退出所有使用该内核的程序，仅将对应版本目录移到别处备份，再点「重新检测」并按提示安装。该缓存可能与其他程序共用，请勿直接清空整个缓存。

</details>

## 核对账号与填写付款资料

选用「代理环境」时，可点击「访问 NovProxy 官网」。默认浏览器会打开带作者邀请码的[第三方链接](https://m.novproxy.com/add/invite/quw91xw4k)。已有获授权的节点可以直接填写，无需注册 NovProxy。

1. 选择「本机环境」，或选择「代理环境」并测试获授权的节点。第二步在可信设备上粘贴本人的 `sessionToken` 或包含它的完整会话 JSON，点击「验证并打开 Camoufox」。凭证可用于访问账号，请勿分享。官网要求验证时，请在独立窗口完成，再回到应用重新检查。
2. 核对邮箱并选择个人套餐。可选择「在官网手动填写」或使用预填。两种方式都会先切到官网「银行卡」的新卡表单。若无法确认新卡号可输入，应用会暂停并提示核对，不更新官网保存的旧卡。
3. 在卡号框粘贴单张卡的资料，或在「记录」中带入当前账号的已存卡和账单。请逐项核对。重新预填时需再次输入安全码。使用「参考地址」后，请改为发卡行登记的本人地址。公共场所示例仅用于核对格式。
4. 在官网核对账号、套餐、金额、币种和续费条款，由本人确认付款。结束会话后，应用清理临时浏览资料，保留内核供下次使用。

## 资料、更新与卸载

从 1.1.0 起，应用不访问苹果钥匙串。只存在钥匙串里的资料需要重新填写。旧工作台的 `cards.json` 仍可只读匹配。选择保存后，完整卡号、账单、节点密码等资料会按选项以明文写入本机。详见[资料路径和清理说明](../SECURITY.md)。

「设置 → 在 GitHub 查看新版本」仅在点击后打开发布页。删除应用不会自动移除本地 JSON、浏览器内核、旧版钥匙串条目或导出文件。按需清理资料时，请确认其他应用是否也在使用内核缓存。
