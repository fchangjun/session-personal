# 第三方组件与数据

项目许可证仅适用于本仓库的原创代码。第三方组件、数据和商标的权利归各自权利人，其使用条件以相应来源为准。

## 地区数据

[GeoNames](https://www.geonames.org/) 提供的[美国邮编数据](https://download.geonames.org/export/zip/US.zip)采用 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) 许可。本项目选取俄勒冈、特拉华、蒙大拿、新罕布什尔四州，按地名分组、合并邮编并移除坐标。原始来源、获取时间、摘要和改动说明见 `public/us-billing-regions.json` 的 `source` 字段。

## 软件

- [Rust](https://www.rust-lang.org/) 依赖由 `desktop/rust/Cargo.lock` 锁定，包括 [Tao](https://github.com/tauri-apps/tao)、[Wry](https://github.com/tauri-apps/wry)、[Muda](https://github.com/tauri-apps/muda) 和 [security-framework](https://github.com/kornelski/rust-security-framework)。应用内的 `Contents/Resources/Rust-Notices.txt` 汇总了对应平台的依赖版本、许可文本及原始源码下载地址，包括未经修改的 MPL-2.0 组件。Rust 工具链提供标准库声明时一并附上 `Rust-Standard-Library.html`。
- [Node.js](https://nodejs.org/) 的许可与内置组件声明随构建时使用的运行时复制到应用内的 `Contents/Resources/Node-LICENSE.txt`。
- [Playwright](https://github.com/microsoft/playwright) 和 [proxy-chain](https://github.com/apify/proxy-chain) 及其依赖由 `package-lock.json` 锁定。安装时保留各 npm 包自带的许可文件。
- WebKit 随 macOS 提供。Google Chrome 由用户另行安装。本项目未分发 Chrome。

重新分发时请保留本文件、项目许可和随应用附带的第三方许可。更换工具链或依赖后，请按实际构建版本复核各项声明。
