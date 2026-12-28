# 1.2.50 休眠后点击原标签页即可加载插件

修复了 [#85](https://github.com/obsidian-forged/better-manager/issues/85) 反馈的侧栏标签页无法唤醒插件的问题。

- 切换到按需加载或手动休眠时，Better Manager 会保留插件的原有标签页，并自动记住插件注册的视图类型。即使标签页已经选中，再点一次也能唤醒插件。
- 恢复上次工作区或调整其他标签页时，休眠插件不会因原标签页仍在布局中而被唤醒。
- 修复了重启或修改其他按需选项后丢失视图类型、文件后缀和空闲自动卸载设置的问题。

从仅缓存命令的旧版升级时，已启用的按需插件会运行一次以补采视图类型，随后重新休眠。若插件在卸载时自行关闭标签页，可用其命令重新打开。

## English

- Selecting a sleeping tab now loads its plugin, even if the tab is already selected. Better Manager remembers registered view types automatically and preserves existing tabs when switching to on-demand loading or unloading a plugin.
- Restoring a workspace or changing an unrelated tab leaves sleeping plugins asleep.
- Additional view types, file suffixes and the idle timeout now survive restarts and changes to other on-demand settings.

When upgrading from a command-only cache, enabled on-demand plugins run once to refresh their view types and then go back to sleep. If a plugin closes its own tabs on unload, use its command to reopen them.
