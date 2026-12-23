import { ConfigRecord } from './config-revision';
import type { ConfigDifference } from './conflict-model';
import { configurationContent, configurationDifferences, ConflictSection, ConflictSide, conflictSections, resolveConfiguration } from './conflict-model';
import { settingsFingerprint } from './session-store';

export type ConflictItem =
    | { kind: 'plugin' | 'preset' | 'field'; id: string; presetId?: string }
    | { kind: 'path'; id: string; path: readonly string[] };
interface ItemBinding { section: string; presetId?: string; pluginId?: string; field?: string; path?: readonly string[]; }
const record = (value: unknown): value is ConfigRecord => value !== null && typeof value === 'object' && !Array.isArray(value);
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const same = (a: unknown, b: unknown): boolean => settingsFingerprint(a) === settingsFingerprint(b);
const pluginFields = ['enabled', 'delay', 'group', 'tags', 'note'];
const presetTypes = ['computer', 'tablet', 'phone'] as const;
const pluginList = (value: ConfigRecord): ConfigRecord[] => Array.isArray(value.Plugins) ? value.Plugins.filter(record) : [];
function presetsFor(value: ConfigRecord, type: string): ConfigRecord[] {
    const data = value.DEVICE_MANAGEMENT;
    if (!record(data) || !record(data.presets)) return [];
    const raw = data.presets[type];
    return (Array.isArray(raw) ? raw : record(raw) ? [raw] : []).filter(record);
}
function findPreset(value: ConfigRecord, id: string): { type: string; value: ConfigRecord } | undefined {
    for (const type of presetTypes) {
        const found = presetsFor(value, type).find(item => item.id === id);
        if (found) return { type, value: found };
    }
}
function presetPlugin(value: ConfigRecord, presetId: string, id: string): unknown {
    const preset = findPreset(value, presetId)?.value;
    return preset && record(preset.plugins) ? preset.plugins[id] : undefined;
}
function userPluginFields(plugin: ConfigRecord | undefined): ConfigRecord | undefined {
    return plugin ? Object.fromEntries(pluginFields.filter(key => key in plugin).map(key => [key, plugin[key]])) : undefined;
}
function userPlugin(value: ConfigRecord, id: string): ConfigRecord | undefined {
    return userPluginFields(pluginList(value).find(item => item.id === id));
}
function presetContent(value: ConfigRecord | undefined): ConfigRecord | undefined {
    if (!value) return;
    const copy = { ...value };
    delete copy.updatedAt;
    return copy;
}
const presetPluginKey = (presetId: string, pluginId: string): string => `${presetId}\u0000${pluginId}`;
export interface ConfigItemChangeIndex {
    fields: Set<string>;
    plugins: Set<string>;
    presets: Set<string>;
    presetPlugins: Set<string>;
}
/** 一次性算出相对已保存基线发生变化的条目，供管理器给每个 item 打“未保存”标记。
 * Index the items whose effective value differs from the saved baseline, for per-item unsaved marks. */
export function configItemChangeIndex(current: ConfigRecord, base: ConfigRecord): ConfigItemChangeIndex {
    const fields = new Set<string>(), plugins = new Set<string>(), presets = new Set<string>(), presetPlugins = new Set<string>();
    const left = configurationContent(current), right = configurationContent(base);
    if (record(left) && record(right)) for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
        if (!same(left[key], right[key])) fields.add(key);
    }
    const pluginMap = (value: ConfigRecord): Map<string, ConfigRecord> => new Map(pluginList(value)
        .flatMap(item => typeof item.id === 'string' ? [[item.id, item] as const] : []));
    const currentPlugins = pluginMap(current), basePlugins = pluginMap(base);
    for (const id of new Set([...currentPlugins.keys(), ...basePlugins.keys()])) {
        if (!same(userPluginFields(currentPlugins.get(id)), userPluginFields(basePlugins.get(id)))) plugins.add(id);
    }
    for (const type of presetTypes) {
        const a = presetsFor(current, type), b = presetsFor(base, type);
        const ids = new Set([...a, ...b].map(item => typeof item.id === 'string' ? item.id : '').filter(Boolean));
        for (const id of ids) {
            const leftPreset = a.find(item => item.id === id), rightPreset = b.find(item => item.id === id);
            if (!same(presetContent(leftPreset), presetContent(rightPreset))) presets.add(id);
            const leftPlugins = record(leftPreset?.plugins) ? leftPreset.plugins : {};
            const rightPlugins = record(rightPreset?.plugins) ? rightPreset.plugins : {};
            for (const pluginId of new Set([...Object.keys(leftPlugins), ...Object.keys(rightPlugins)])) {
                if (!same(leftPlugins[pluginId], rightPlugins[pluginId])) presetPlugins.add(presetPluginKey(id, pluginId));
            }
        }
    }
    return { fields, plugins, presets, presetPlugins };
}
export function configItemChanged(index: ConfigItemChangeIndex, target: ConflictItem): boolean {
    if (target.kind === 'path') return target.id === 'settings' && target.path.length === 1 && index.fields.has(target.path[0]);
    if (target.kind === 'preset') return index.presets.has(target.id);
    if (target.kind === 'field') return index.fields.has(target.id);
    return index.plugins.has(target.id)
        || Boolean(target.presetId && index.presetPlugins.has(presetPluginKey(target.presetId, target.id)));
}
// Array rows use stable identities: a reorder must never attach a choice to another row.
function arrayRow(list: unknown[], segment: string): number {
    if (!segment.startsWith('@')) return -1;
    const id = segment.slice(1);
    return list.findIndex(value => record(value) && (value.bpmUniqueId ?? value.id) === id);
}
function pathMember(value: unknown, segment: string): unknown {
    if (Array.isArray(value)) return value[arrayRow(value, segment)];
    return record(value) && Object.prototype.hasOwnProperty.call(value, segment) ? value[segment] : undefined;
}
function readPath(value: unknown, path: readonly string[]): unknown {
    return path.reduce<unknown>(pathMember, value);
}
function copyPath(target: unknown, source: unknown, [key, ...rest]: readonly string[]): unknown {
    if (key === undefined) return source === undefined ? undefined : clone(source);
    const selected = copyPath(pathMember(target, key), pathMember(source, key), rest);
    if (Array.isArray(target) || Array.isArray(source)) {
        if (!key.startsWith('@')) return target;
        const list = Array.isArray(target) ? target : [];
        const index = arrayRow(list, key);
        if (index >= 0) {
            if (selected === undefined) list.splice(index, 1);
            else list[index] = selected;
        } else if (selected !== undefined) list.push(selected);
        return list;
    }
    if (target === undefined && selected === undefined) return undefined;
    const result = record(target) ? target : {};
    if (selected === undefined) delete result[key];
    else Object.defineProperty(result, key, { value: selected, enumerable: true, writable: true, configurable: true });
    return result;
}
function hasPathPrefix(path: readonly string[], prefix: readonly string[]): boolean {
    return prefix.length <= path.length && prefix.every((key, index) => key === path[index]);
}
function bindingPath(binding: ItemBinding): readonly string[] {
    if (binding.path) return binding.path;
    if (binding.field) return [binding.field];
    if (binding.pluginId) return binding.presetId ? ['plugins', binding.pluginId] : ['Plugins', `@${binding.pluginId}`];
    return [];
}
const keyOf = (binding: ItemBinding): string => settingsFingerprint(binding);

/** One shared selection draft for the floating buttons and the controls beside individual items. */
export class ConfigConflictChoices {
    private readonly choices = new Map<string, ConflictSide>();
    private readonly overrides = new Map<string, { binding: ItemBinding; side: ConflictSide }>();
    private readonly bindings = new Map<string, ItemBinding[]>();
    private localFiles: Record<string, string | null> = {};
    private incomingFiles: Record<string, string | null> = {};
    private cached?: { value: ConfigRecord; files: Record<string, string | null> };
    private filesReady = false;
    readonly local: ConfigRecord;
    readonly incoming: ConfigRecord;
    sections: ConflictSection[];
    get ready(): boolean { return this.filesReady; }

    constructor(readonly id: string, local: ConfigRecord, incoming: ConfigRecord) {
        this.local = clone(local); this.incoming = clone(incoming);
        this.sections = conflictSections(this.local, this.incoming, {}, {});
        for (const section of this.sections) this.choices.set(section.id, 'local');
    }
    setFiles(local: Record<string, string | null>, incoming: Record<string, string | null>): void {
        this.localFiles = { ...local }; this.incomingFiles = { ...incoming };
        this.sections = conflictSections(this.local, this.incoming, local, incoming);
        for (const section of this.sections) if (!this.choices.has(section.id)) this.choices.set(section.id, 'local');
        this.filesReady = true; this.cached = undefined;
    }
    sectionSide(id: string): ConflictSide | 'mixed' {
        const side = this.choices.get(id) ?? 'local';
        return [...this.overrides.values()].some(item => item.binding.section === id && item.side !== side) ? 'mixed' : side;
    }
    /** All-source actions include files and discard every finer-grained exception. */
    selectAll(side: ConflictSide): void {
        if (!this.filesReady) throw new Error('The configuration copies are not ready');
        this.choices.clear();
        for (const section of this.sections) this.choices.set(section.id, side);
        // Preserve the complete source's ordering/unknown structure even when every visible
        // difference belongs to a preset and there is no separate settings section.
        this.choices.set('settings', side);
        this.overrides.clear();
        this.cached = undefined;
    }
    allSide(): ConflictSide | 'mixed' | undefined {
        if (!this.filesReady || !this.sections.length) return undefined;
        const sides = new Set(this.sections.map(section => this.sectionSide(section.id)));
        return sides.size > 1 || sides.has('mixed') ? 'mixed' : sides.values().next().value;
    }
    selectSection(id: string, side: ConflictSide): void {
        if (!this.sections.some(item => item.id === id)) throw new Error('The configuration section is no longer available');
        this.choices.set(id, side);
        for (const [key, item] of this.overrides) if (item.binding.section === id) this.overrides.delete(key);
        this.cached = undefined;
    }
    private itemBindings(target: ConflictItem): ItemBinding[] {
        const key = settingsFingerprint(target), cached = this.bindings.get(key);
        if (cached) return cached;
        const found: ItemBinding[] = [];
        if (target.kind === 'path') {
            const section = this.sections.find(item => item.id === target.id);
            if (section && section.kind !== 'file' && target.path.length
                && section.differences.some(diff => diff.path.length && (hasPathPrefix(diff.path, target.path) || hasPathPrefix(target.path, diff.path)))
                && this.itemDifferences(target).length) found.push({ section: target.id, path: target.path });
        } else if (target.kind === 'preset') {
            const section = this.sections.find(item => item.kind === 'preset' && item.presetId === target.id);
            if (section) found.push({ section: section.id });
        } else if (target.kind === 'field') {
            const left = configurationContent(this.local), right = configurationContent(this.incoming);
            if (this.sections.some(section => section.id === 'settings') && record(left) && record(right)
                && !same(left[target.id], right[target.id])) found.push({ section: 'settings', field: target.id });
        } else {
            if (target.presetId && !same(presetPlugin(this.local, target.presetId, target.id), presetPlugin(this.incoming, target.presetId, target.id))) {
                const preset = findPreset(this.local, target.presetId) ?? findPreset(this.incoming, target.presetId);
                const section = preset ? `preset:${preset.type}:${target.presetId}` : undefined;
                if (section && this.sections.some(item => item.id === section)) found.push({ section, presetId: target.presetId, pluginId: target.id });
            }
            if (!same(userPlugin(this.local, target.id), userPlugin(this.incoming, target.id))) found.push({ section: 'settings', pluginId: target.id });
        }
        this.bindings.set(key, found);
        return found;
    }
    itemSide(target: ConflictItem): ConflictSide | 'mixed' | undefined {
        const bindings = this.itemBindings(target);
        const sides = new Set(bindings.flatMap(binding => this.bindingSides(binding)));
        return sides.size > 1 ? 'mixed' : sides.values().next().value;
    }
    private bindingSides(binding: ItemBinding): ConflictSide[] {
        const path = bindingPath(binding);
        const direct = this.overrides.get(keyOf(binding))?.side;
        const base = this.choices.get(binding.section) ?? 'local';
        let parent: { side: ConflictSide; depth: number } | undefined;
        const children: ConflictSide[] = [];
        for (const item of this.overrides.values()) {
            if (item.binding.section !== binding.section) continue;
            const other = bindingPath(item.binding);
            if (hasPathPrefix(path, other) && other.length >= (parent?.depth ?? 0)) {
                parent = { side: item.side, depth: other.length };
            } else if (hasPathPrefix(other, path)) children.push(item.side);
        }
        return [direct ?? parent?.side ?? base, ...children];
    }
    /** 直接选择某个条目的来源；Directly choose a source for one item (field, plugin or preset). */
    selectItem(target: ConflictItem, side: ConflictSide): void {
        const bindings = this.itemBindings(target);
        if (!bindings.length) throw new Error('This item has no configuration conflict');
        if (target.kind === 'preset') { this.selectSection(bindings[0].section, side); return; }
        for (const binding of bindings) {
            for (const [key, item] of this.overrides) {
                // 选择父级时清掉更细的子项；选择子项时保留父级，让同级条目继续沿用父级选择。
                // A parent choice clears finer overrides; a finer choice keeps its parent for siblings.
                if (item.binding.section === binding.section
                    && hasPathPrefix(bindingPath(item.binding), bindingPath(binding))) {
                    this.overrides.delete(key);
                }
            }
            this.overrides.set(keyOf(binding), { binding, side });
        }
        this.cached = undefined;
    }
    toggleItem(target: ConflictItem): void {
        this.selectItem(target, this.itemSide(target) === 'incoming' ? 'local' : 'incoming');
    }
    listSide(ids: readonly string[], presetId?: string): ConflictSide | 'mixed' | undefined {
        const sides = new Set(ids.map(id => this.itemSide({ kind: 'plugin', id, presetId })).filter(side => side !== undefined));
        return sides.size > 1 || sides.has('mixed') ? 'mixed' : sides.values().next().value;
    }
    toggleList(ids: readonly string[], presetId?: string): void {
        const side = this.listSide(ids, presetId) === 'incoming' ? 'local' : 'incoming';
        for (const id of ids) {
            const target: ConflictItem = { kind: 'plugin', id, presetId };
            if (this.itemBindings(target).length) this.selectItem(target, side);
        }
        this.cached = undefined;
    }
    private resolved(): { value: ConfigRecord; files: Record<string, string | null> } {
        if (this.cached) return this.cached;
        const result = resolveConfiguration(this.local, this.incoming, this.sections, this.choices, this.localFiles, this.incomingFiles);
        // 先应用整类设置，再应用条目/预设选择，保证更细粒度的选择不被整类覆盖。
        // Apply whole-category choices first, then item/preset choices, so finer choices win.
        const overrides = [...this.overrides.values()].sort((left, right) =>
            bindingPath(left.binding).length - bindingPath(right.binding).length);
        for (const { binding, side } of overrides) {
            const source = side === 'incoming' ? this.incoming : this.local;
            if (binding.field) {
                if (binding.field in source) result.value[binding.field] = clone(source[binding.field]);
                else delete result.value[binding.field];
            } else if (binding.path) {
                const presetId = this.sections.find(section => section.id === binding.section)?.presetId;
                const into = presetId ? findPreset(result.value, presetId)?.value : result.value;
                const from = presetId ? findPreset(source, presetId)?.value : source;
                if (into && from) copyPath(into, from, binding.path);
            } else if (binding.pluginId && binding.presetId) {
                const target = findPreset(result.value, binding.presetId)?.value;
                if (!target || !record(target.plugins)) continue;
                const state = presetPlugin(source, binding.presetId, binding.pluginId);
                if (state === undefined) delete target.plugins[binding.pluginId];
                else Object.defineProperty(target.plugins, binding.pluginId, { value: clone(state), enumerable: true, writable: true, configurable: true });
            } else if (binding.pluginId) {
                const list = pluginList(result.value), index = list.findIndex(item => item.id === binding.pluginId);
                const from = pluginList(source).find(item => item.id === binding.pluginId);
                if (!from) { if (index >= 0) list.splice(index, 1); }
                else if (index < 0) list.push(clone(from));
                else for (const field of pluginFields) {
                    if (field in from) list[index][field] = clone(from[field]);
                    else delete list[index][field];
                }
                result.value.Plugins = list;
            }
        }
        this.cached = result;
        return result;
    }
    itemDifferences(target: ConflictItem): ConfigDifference[] {
        if (target.kind === 'path') {
            const section = this.sections.find(item => item.id === target.id);
            if (!section) return [];
            return configurationDifferences(readPath(section.local, target.path), readPath(section.incoming, target.path), [...target.path]);
        }
        if (target.kind === 'preset') return this.sections.find(section => section.presetId === target.id)?.differences ?? [];
        if (target.kind === 'field') return this.sections.find(section => section.id === 'settings')?.differences
            .filter(diff => diff.path[0] === target.id) ?? [];
        const shared = configurationDifferences(userPlugin(this.local, target.id), userPlugin(this.incoming, target.id));
        if (!target.presetId) return shared;
        const scoped = configurationDifferences(presetPlugin(this.local, target.presetId, target.id),
            presetPlugin(this.incoming, target.presetId, target.id));
        // Distinguish shared card metadata from this preset's switch and delay.
        return [...scoped, ...shared.filter(diff => !scoped.some(item => same(item, diff))).map(diff =>
            scoped.some(item => same(item.path, diff.path)) ? { ...diff, path: ['Plugins', ...diff.path] } : diff)];
    }
    itemValue(target: ConflictItem): unknown {
        const value = this.resolved().value;
        if (target.kind === 'preset') return findPreset(value, target.id)?.value;
        if (target.kind === 'field') return value[target.id];
        if (target.kind === 'path') {
            const presetId = this.sections.find(section => section.id === target.id)?.presetId;
            return readPath(presetId ? findPreset(value, presetId)?.value : value, target.path);
        }
        const plugin = pluginList(value).find(item => item.id === target.id);
        const state = target.presetId ? presetPlugin(value, target.presetId, target.id) : undefined;
        // 两侧都没有该插件时返回 undefined，让条目显示“此版本无此条目”，而不是空对象。
        // Return undefined when neither side has the plugin so the row can show its absent state.
        if (!plugin && !record(state)) return undefined;
        return clone({ ...(plugin ?? {}), ...(record(state) ? state : {}) });
    }
    result(): { value: ConfigRecord; files: Record<string, string | null> } {
        if (!this.filesReady) throw new Error('The configuration copies are not ready');
        return clone(this.resolved());
    }
}
