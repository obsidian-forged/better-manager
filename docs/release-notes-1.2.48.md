# 立即加载白名单、诊断与按需加载增强、本地配置存储与项目插件管理

1.2.48 集中完成并修复了多个核心工作流与稳定性需求：

- **延迟启动「立即加载」白名单（#98）**：可在延迟选项中将指定插件设为「立即加载」，使其保留在 `community-plugins.json` 中绕过延迟启动并免于自检接管，同时附带启动性能提示。
- **插件诊断增强（#84）**：导入导出页支持「一键导出已启用」快速打包当前启用的插件与激活主题；冲突诊断支持勾选「保持开启的插件」，在二分排查期间始终保持其启用。
- **本地存储隔离模式（#56）**：新增「仅使用本地存储保存 BPM 配置（不同步）」开关，按库隔离写入本地存储而非 `data.json`，避免同步到其他辅助库或设备。
- **修复延迟启动侧边栏重复标签页（#53）**：延迟队列启动前后对左右侧边栏同类型视图去重，防止日历等功能标签页随每次重启不断重复累加。
- **按需加载增强（#85）**：支持按文件后缀（如 `.excalidraw`, `.base`）与视图类型自动触发加载，并新增手动卸载休眠与空闲自动卸载配置。
- **基于项目文件夹的插件管理（#65）**：支持将目录绑定到插件组，打开对应目录文件时运行时自动切换插件组，内置父子目录冲突检测（默认关闭）。
- **Discover 商店扩展能力（#90）**：补充作者目录聚合与筛选、命名筛选预设、按日下载量历史快照与时间窗口趋势分析模块。

已通过 783 项自动测试、类型检查、Lint 和生产构建。

## English

- **Load Instantly bypass for Delayed Startup (#98)**: Mark selected plugins as "Load Instantly" to keep them in `community-plugins.json`, bypassing delayed startup and self-check takeover (with a startup-performance warning).
- **Diagnostic workflow improvements (#84)**: Added one-click "Export Enabled" in Import/Export to package currently enabled plugins and the active theme; added "Keep Plugins Enabled" pinning in Conflict Troubleshooting so specific plugins remain active during binary search.
- **Local-only BPM settings storage (#56)**: Added a vault-scoped local storage toggle so BPM settings stay in local storage instead of `data.json` and do not sync to secondary vaults.
- **Prevent duplicate sidebar tabs on delayed startup (#53)**: Deduplicates newly spawned sidebar leaves that already existed before delayed startup ran, without touching main editor panes.
- **On-demand loading enhancements (#85)**: Added file-suffix triggers (e.g. `.excalidraw`, `.base`), view-type triggers, manual unload to sleep, and idle auto-unload timeout.
- **Project-based plugin management (#65)**: Optional folder-to-group bindings that automatically switch bound plugin groups at runtime when opening files in bound project folders, with subfolder conflict detection.
- **Discover catalog utilities (#90)**: Added author catalog aggregation/filtering, named filter presets, daily download-history snapshots, and windowed trend calculations.
- Validated with 783 automated tests, type checking, linting (`--max-warnings 0`), and production build.
