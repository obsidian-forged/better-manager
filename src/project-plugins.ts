import { Platform } from 'obsidian';
import type Manager from './main';
import { BPM_IGNORE_TAG } from './data/types';
import type { ProjectPluginBinding } from './settings/data';

export function normalizeFolderPath(folder: string): string {
    return folder.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').trim();
}

export function findSubfolderConflict(
    bindings: ProjectPluginBinding[],
    folder: string,
    ignoreId?: string,
): ProjectPluginBinding | undefined {
    const target = normalizeFolderPath(folder).toLowerCase();
    if (!target) return undefined;
    for (const binding of bindings) {
        if (ignoreId && binding.id === ignoreId) continue;
        const existing = normalizeFolderPath(binding.folder).toLowerCase();
        if (!existing) continue;
        if (target === existing || target.startsWith(`${existing}/`) || existing.startsWith(`${target}/`)) {
            return binding;
        }
    }
    return undefined;
}

export function matchProjectBinding(
    bindings: ProjectPluginBinding[],
    filePath: string,
): ProjectPluginBinding | undefined {
    const normalizedFile = normalizeFolderPath(filePath).toLowerCase();
    if (!normalizedFile) return undefined;
    for (const binding of bindings) {
        const folder = normalizeFolderPath(binding.folder).toLowerCase();
        if (!folder) continue;
        if (normalizedFile === folder || normalizedFile.startsWith(`${folder}/`)) {
            return binding;
        }
    }
    return undefined;
}

/**
 * 基于项目文件夹的插件自动切换运行时（#65）。
 * 仅在运行时启用/停用绑定插件，不改写用户的持久化启动配置。
 */
export class ProjectPluginRuntime {
    private activeBindingId: string | null = null;
    private switching = false;

    constructor(private readonly manager: Manager) {}

    initialize(): void {
        this.manager.registerEvent(
            this.manager.app.workspace.on('file-open', (file) => {
                if (file) void this.handleFilePath(file.path);
            }),
        );
    }

    private resolvePluginIds(binding?: ProjectPluginBinding): Set<string> {
        const ids = new Set<string>();
        if (!binding) return ids;
        const manifests = this.manager.appPlugins.manifests;
        const bpmId = this.manager.manifest.id;
        const addIfAllowed = (id: string) => {
            if (!id || id === bpmId) return;
            const manifest = manifests[id];
            if (!manifest) return;
            if (Platform.isMobileApp && manifest.isDesktopOnly) return;
            const record = this.manager.settings.Plugins.find((p) => p.id === id);
            if (record?.tags?.includes(BPM_IGNORE_TAG)) return;
            ids.add(id);
        };
        if (binding.groupId) {
            for (const plugin of this.manager.settings.Plugins) {
                if (plugin.group === binding.groupId) addIfAllowed(plugin.id);
            }
        }
        for (const id of binding.pluginIds ?? []) {
            addIfAllowed(id);
        }
        return ids;
    }

    async handleFilePath(filePath: string): Promise<void> {
        const config = this.manager.settings.PROJECT_PLUGINS;
        if (!config?.enabled || !Array.isArray(config.bindings) || config.bindings.length === 0) return;
        if (this.switching) return;
        const nextBinding = matchProjectBinding(config.bindings, filePath);
        const nextId = nextBinding?.id ?? null;
        if (nextId === this.activeBindingId) return;

        this.switching = true;
        try {
            const prevBinding = this.activeBindingId
                ? config.bindings.find((b) => b.id === this.activeBindingId)
                : undefined;
            const prevPlugins = this.resolvePluginIds(prevBinding);
            const nextPlugins = this.resolvePluginIds(nextBinding);

            for (const id of prevPlugins) {
                if (!nextPlugins.has(id) && this.manager.appPlugins.plugins?.[id]) {
                    try {
                        await this.manager.appPlugins.disablePlugin(id);
                    } catch (error) {
                        if (this.manager.settings.DEBUG) console.error(`[BPM] Project switch disable failed: ${id}`, error);
                    }
                }
            }
            for (const id of nextPlugins) {
                if (!prevPlugins.has(id) && !this.manager.appPlugins.plugins?.[id]) {
                    try {
                        await this.manager.appPlugins.enablePlugin(id);
                    } catch (error) {
                        if (this.manager.settings.DEBUG) console.error(`[BPM] Project switch enable failed: ${id}`, error);
                    }
                }
            }
            this.activeBindingId = nextId;
        } finally {
            this.switching = false;
        }
    }
}
