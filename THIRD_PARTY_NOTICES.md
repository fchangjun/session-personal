# 第三方组件与数据

项目许可证仅适用于本仓库的原创代码。第三方组件、数据和商标的权利归各自权利人，其使用条件以相应来源为准。

## 地区数据

[GeoNames](https://www.geonames.org/) 提供的[美国邮编数据](https://download.geonames.org/export/zip/US.zip)采用 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) 许可。本项目选取俄勒冈、特拉华、蒙大拿、新罕布什尔四州，按地名分组、合并邮编并移除坐标。原始来源、获取时间、摘要和改动说明见 `public/us-billing-regions.json` 的 `source` 字段。

参考地址取自公开场所名录。数据按州、城市和五位邮编匹配，整理门牌、街道和场所名称，去重后每个地名最多列三处，均可离线浏览。每条记录标有来源。

- USGS 为美国地质调查局 [The National Map](https://www.usgs.gov/ngp-standards-and-specifications/national-map-structures-content) 的[公共设施图层](https://carto.nationalmap.gov/arcgis/rest/services/structures/MapServer)，包括市政厅、邮局等。
- IMLS 为美国博物馆和图书馆服务研究所 [Public Libraries Survey](https://www.imls.gov/research-evaluation/surveys/public-libraries-survey-pls) 的 [2024 财年公共图书馆分馆数据](https://www.imls.gov/sites/default/files/2026-06/pls_fy2024_csv.zip)。
- USDA 为美国农业部 [SNAP Retailer Locator](https://www.fna.usda.gov/snap/retailer-locator) 的[商户名录](https://services1.arcgis.com/RLQu0rK7h4kbsBq5/arcgis/rest/services/snap_retailer_location_data/FeatureServer/0)。
- MDF 为 [IMLS 博物馆名录](https://www.imls.gov/sites/default/files/2018_csv_museum_data_files.zip)，补充两处展馆。
- AFDC 为美国能源部[公共充电站目录](https://developer.nlr.gov/docs/transportation/alt-fuel-stations-v1/all/)，补充四处公开站点。

场所信息可能变化，示例仅供核对地址格式。数据来源机构未参与本软件的开发或担保。

## 软件

- [Rust](https://www.rust-lang.org/) 依赖由 `desktop/rust/Cargo.lock` 锁定，包括 [Tao](https://github.com/tauri-apps/tao)、[Wry](https://github.com/tauri-apps/wry)、[Muda](https://github.com/tauri-apps/muda)、[Tokio](https://tokio.rs/) 和 [rustls](https://rustls.dev/)。应用内的 `Contents/Resources/Rust-Notices.txt` 汇总了对应平台的依赖版本、许可文本及原始源码下载地址，包括未经修改的 MPL-2.0 组件。Rust 工具链提供标准库声明时一并附上 `Rust-Standard-Library.html`。
- WebKit 随 macOS 提供。[Camoufox](https://github.com/daijro/camoucat) 由用户另行安装，未打入应用包。确认安装时会直接下载[上游 macOS arm64 或 x86_64 发行文件](https://github.com/daijro/camoucat/releases/tag/v156.0.1-beta.36)，其许可和源码见上游项目。

重新分发时请保留本文件、项目许可和随应用附带的第三方许可。更换工具链或依赖后，请按实际构建版本复核各项声明。
