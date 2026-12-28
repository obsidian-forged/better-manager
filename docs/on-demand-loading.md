# On-demand loading

Tracks [GitHub issue #85](https://github.com/obsidian-forged/better-manager/issues/85).

## Behaviour

- **On-demand** is chosen per plugin in **Settings → Better Manager → On-demand loading**. Other plugins keep following normal or delayed startup.
- Choosing on-demand runs the plugin once, remembers its commands and registered view types, then unloads it. The plugin is also removed from `.obsidian/community-plugins.json`, so Obsidian does not load it at the next startup.
- Running a remembered command loads the real plugin and forwards to the native command, including editor and context checks.
- **Load on view** works automatically for detected view types. Open a view, choose **Unload**, then click the same tab to wake the plugin. Even the already selected tab works. Obsidian may display a ghost icon and the view type while the plugin sleeps. An unrelated layout change leaves it asleep.
- **Additional view types** accepts comma-separated type IDs. **Load on file suffix** accepts suffixes such as `.base` and `.excalidraw.md`. The **Sidebar loading entry** switch only controls the Better Manager panel.
- **Auto-unload idle plugins** is off by default. When enabled, loading a plugin, activating a matching view or opening a matching file resets its timer.
- After a restart, on-demand plugins stay asleep if cached metadata matches the installed version. Missing, outdated and command-only caches from older releases require one load and unload to refresh.
- **Restore to normal / delayed settings** loads the plugin now and returns it to the native enabled list.
- Choosing a mode or a loading entry publishes the configuration immediately as an explicit user edit, even when **Save settings manually** is enabled; the BPM Save button is not needed.
- BPM-ignored plugins and desktop-only plugins on mobile are never loaded on demand.
- A placeholder whose cached manifest version no longer matches is withdrawn until the plugin is loaded again and its commands are recaptured.
- Device presets still decide whether a plugin is enabled. An on-demand plugin that the current preset disables is disarmed; enabling it again arms it without loading.
- Preview sessions and foreign preset projections unload without rewriting the native enabled list.

## Optional loading entries

All three are enabled by default and stored in shared configuration with the plugin choices:

- **Ribbon loading buttons** — one load button per sleeping plugin.
- **Sidebar loading entry** — a right-sidebar panel listing sleeping plugins, also reachable through the **Open on-demand plugins** command.
- **Right-click loading entry** — a **Load <name> now** item in file and editor context menus. A plugin's own context-menu items appear only after it has loaded; reopen the menu.

These are load entry points, not replayed copies of a sleeping plugin's own Ribbon or context-menu commands. Clicking a load entry loads the plugin; its native UI then appears normally.

## Storage and ownership

- Choices live under `ON_DEMAND` (`plugins`, `ribbon`, `views`, `menus`, `fileTriggers`, `viewTriggers`, `autoUnloadMinutes`).
- Command metadata and detected view type IDs live in `cache/on-demand-commands.json`. Better Manager keeps view contents and tab state out of the cache.
- The runtime polls the running state every 2.5 seconds so plugins enabled or disabled outside the manager, or updated by configuration sync, rearm or disarm without a restart.

## Limitations

- Plugins that need background hooks (`setInterval`, `vault.on`, global listeners) do not run those hooks while asleep; use delayed startup for them.
- Automatic detection uses Obsidian's internal view registry during unload. If unavailable, enter the view type manually. Plugins that close their own tabs on unload need a command or another loading entry to reopen them. Inline and embedded content does not create a workspace tab.
- Command names and icons are captured in the language active at capture time and refresh on the next load.
- Removing a plugin while it sleeps clears its placeholders and loading entries. Reinstalling it creates a fresh BPM record that starts disabled; enable it again before on-demand loading resumes.
- Desktop acceptance for tab activation covered Recent Files 1.7.10 and Abstract Folder 1.14.0 on Obsidian 1.16.2, including restart and upgrade from a command-only cache. Mobile was not separately tested.
