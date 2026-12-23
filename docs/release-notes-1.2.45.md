# 冲突条目标注、刷新结果提示与开关滑块对齐

1.2.45 把配置冲突与未保存状态直接标到受影响的 BPM 页面上，并修复新版 Obsidian 的开关滑块位置：

- 冲突条目在插件卡片、设置页和导航标签上用强调色底色与警告色下划线标出；在条目行内即可选择本机或远端来源，并直接预览该来源下正常控件的状态，最终仍在「解决冲突」对话框确认并保存。
- 未保存条目只在没有冲突时显示铅笔标记，冲突标记优先，避免两种状态互相覆盖。
- 「解决冲突」对话框移除「展开差异」按钮和逐项路径明细，冲突定位与预览改为在条目所在页面完成。
- 手动刷新按结果提示：已应用更新、没有更新、存在冲突、文件不完整、正在处理或有本地未保存修改，不再统一提示刷新完成。
- 修复 Obsidian 1.16+ 的开关滑块居中问题：插件卡片放大的 40px 开关同步设置 `--toggle-width`，标签编辑器自定义开关重置原生 `translate`，旧版本行为保持不变。

已通过 778 项自动测试、类型检查、Lint 和生产构建，并在独立 Obsidian 1.16.2 库核对开关几何位置。

## English

- Conflicts and unsaved items are now marked directly on affected BPM cards, setting rows and navigation tabs. Each marked row offers Local/Remote selection and previews the resulting control state inline; choices are still confirmed and saved in Resolve conflict.
- Unsaved marks only appear when no conflict is active, so the two states never overwrite each other.
- The Resolve conflict dialog no longer has a difference toggle or per-path detail list; locating and previewing differences happens on the affected page.
- Manual refresh now reports the actual outcome (applied, unchanged, conflict, incomplete, busy, or local unsaved changes).
- Fixed Obsidian 1.16+ toggle thumbs sitting in the middle of the track: the enlarged 40px plugin-card toggle now sets `--toggle-width`, and the custom tag-editor toggle resets the native `translate` property, keeping older versions unchanged.
- Validated with 778 automated tests, type checking, linting and a production build, plus toggle geometry checks in an isolated Obsidian 1.16.2 vault.
