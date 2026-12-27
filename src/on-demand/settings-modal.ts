import { App, ButtonComponent, DropdownComponent, Modal, Setting, ToggleComponent } from 'obsidian';
import { ondemandText } from './text';

export type Entry = {
    id: string;
    name: string;
    configured: boolean;
    authorized: boolean;
    running: boolean;
    commands: number;
    fileTriggers?: string[];
    viewTriggers?: string[];
};
export type EntryOptions = { ribbon: boolean; views: boolean; menus: boolean; autoUnloadMinutes?: number };
export interface OnDemandSettingsHost {
    app: App;
    language(): string;
    plugins(): Entry[];
    options(): EntryOptions;
    configure(id: string, onDemand: boolean): Promise<void>;
    setOptions(patch: Partial<EntryOptions>): Promise<void>;
    setTriggers?(id: string, fileTriggers: string[], viewTriggers: string[]): Promise<void>;
    loadNow(id: string): Promise<void>;
    unloadNow?(id: string): Promise<void>;
    begin(editor: object): void;
    end(editor: object): void;
    failed(error: unknown): void;
}
type Row = { setting: Setting; triggerSetting?: Setting; select: DropdownComponent; load: ButtonComponent; unload?: ButtonComponent; busy: boolean };

export class OnDemandSettingsModal extends Modal {
    private readonly rows = new Map<string, Row>();
    private opened = false;
    private query = '';
    private empty?: HTMLElement;
    constructor(private readonly host: OnDemandSettingsHost) { super(host.app); }
    private text(key: Parameters<typeof ondemandText>[1], vars?: Record<string, string | number>): string {
        return ondemandText(this.host.language(), key, vars);
    }
    onOpen(): void {
        this.opened = true;
        this.host.begin(this);
        this.setTitle(this.text('title'));
        this.contentEl.empty();
        this.contentEl.createEl('p', { text: this.text('scope') });
        this.contentEl.createEl('p', { text: this.text('introduction') });
        for (const key of ['ribbon', 'views', 'menus'] as const) {
            new Setting(this.contentEl).setName(this.text(key)).setDesc(this.text(`${key}Description`))
                .addToggle(toggle => {
                    toggle.setValue(this.host.options()[key]);
                    toggle.toggleEl.setAttribute('aria-label', this.text(key));
                    toggle.onChange(value => {
                        this.runOption(toggle, key, value);
                    });
                });
        }
        new Setting(this.contentEl)
            .setName(this.text('autoUnload'))
            .setDesc(this.text('autoUnloadDescription'))
            .addDropdown(dropdown => {
                dropdown.addOption('0', this.text('autoUnloadOff'));
                for (const mins of [5, 15, 30, 60]) {
                    dropdown.addOption(String(mins), this.text('autoUnloadMinutes', { minutes: mins }));
                }
                dropdown.setValue(String(this.host.options().autoUnloadMinutes ?? 0));
                dropdown.onChange(value => {
                    const parsed = Number(value);
                    void this.perform(() => this.host.setOptions({ autoUnloadMinutes: Number.isFinite(parsed) && parsed > 0 ? parsed : 0 }));
                });
            });
        new Setting(this.contentEl).setName(this.text('search')).addSearch(search => {
            search.setPlaceholder(this.text('search'));
            search.inputEl.setAttribute('aria-label', this.text('search'));
            search.onChange(value => { this.query = value.trim().toLocaleLowerCase(); this.filter(); });
        });
        for (const plugin of this.host.plugins()) {
            const setting = new Setting(this.contentEl).setName(plugin.name);
            let select!: DropdownComponent;
            let load!: ButtonComponent;
            let unload: ButtonComponent | undefined;
            setting.addDropdown(component => {
                select = component;
                select.addOption('normal', this.text('normal')).addOption('demand', this.text('demand'));
                select.selectEl.setAttribute('aria-label', this.text('mode', { name: plugin.name }));
                select.onChange(value => { this.runRow(plugin.id, () => this.host.configure(plugin.id, value === 'demand')); });
            }).addButton(component => {
                load = component;
                load.setButtonText(this.text('load'));
                load.buttonEl.setAttribute('aria-label', this.text('loadLabel', { name: plugin.name }));
                load.onClick(() => { this.runRow(plugin.id, () => this.host.loadNow(plugin.id)); });
            });
            if (this.host.unloadNow) {
                setting.addButton(component => {
                    unload = component;
                    unload.setButtonText(this.text('unload'));
                    unload.buttonEl.setAttribute('aria-label', this.text('unloadLabel', { name: plugin.name }));
                    unload.onClick(() => {
                        if (this.host.unloadNow) {
                            this.runRow(plugin.id, () => this.host.unloadNow!(plugin.id));
                        }
                    });
                });
            }
            let triggerSetting: Setting | undefined;
            if (this.host.setTriggers) {
                let fileVal = (plugin.fileTriggers ?? []).join(', ');
                let viewVal = (plugin.viewTriggers ?? []).join(', ');
                const commitTriggers = () => {
                    const files = fileVal.split(',').map(s => s.trim()).filter(Boolean);
                    const views = viewVal.split(',').map(s => s.trim()).filter(Boolean);
                    if (this.host.setTriggers) {
                        void this.perform(() => this.host.setTriggers!(plugin.id, files, views));
                    }
                };
                triggerSetting = new Setting(this.contentEl)
                    .setDesc(`${this.text('fileTriggers')} / ${this.text('viewTriggers')}`)
                    .addText(text => {
                        text.setPlaceholder(this.text('fileTriggersPlaceholder'))
                            .setValue(fileVal)
                            .onChange(v => { fileVal = v; });
                        text.inputEl.addEventListener('blur', commitTriggers);
                    })
                    .addText(text => {
                        text.setPlaceholder(this.text('viewTriggersPlaceholder'))
                            .setValue(viewVal)
                            .onChange(v => { viewVal = v; });
                        text.inputEl.addEventListener('blur', commitTriggers);
                    });
            }
            this.rows.set(plugin.id, { setting, triggerSetting, select, load, unload, busy: false });
            this.refreshRow(plugin);
        }
        this.empty = this.contentEl.createEl('p', { text: this.text('empty') });
        this.filter();
    }
    private refreshRow(plugin: Entry): void {
        const row = this.rows.get(plugin.id);
        if (!row) return;
        const state = this.text(!plugin.authorized ? 'unauthorized'
            : !plugin.configured ? 'normalState' : plugin.running ? 'running' : 'sleeping');
        row.setting.setDesc(plugin.configured ? this.text('status', { state, count: plugin.commands }) : state);
        row.select.setValue(plugin.configured ? 'demand' : 'normal').setDisabled(row.busy);
        row.load.setDisabled(row.busy || !plugin.configured || !plugin.authorized || plugin.running);
        row.unload?.setDisabled(row.busy || !plugin.configured || !plugin.running);
        row.triggerSetting?.settingEl.toggle(plugin.configured);
    }
    private filter(): void {
        let visible = 0;
        for (const plugin of this.host.plugins()) {
            const matches = `${plugin.name} ${plugin.id}`.toLocaleLowerCase().includes(this.query);
            const row = this.rows.get(plugin.id);
            row?.setting.settingEl.toggle(matches);
            row?.triggerSetting?.settingEl.toggle(matches && plugin.configured);
            if (matches) visible++;
        }
        this.empty?.toggle(visible === 0);
    }
    private runRow(id: string, action: () => Promise<void>): void {
        const row = this.rows.get(id);
        if (!row || row.busy) return;
        row.busy = true;
        row.select.setDisabled(true);
        row.load.setDisabled(true);
        // 原位更新保留滚动与焦点；Update in place to preserve scrolling and focus.
        void this.perform(action).finally(() => {
            row.busy = false;
            if (this.opened) {
                const plugin = this.host.plugins().find(entry => entry.id === id);
                if (plugin) this.refreshRow(plugin);
            }
        });
    }
    private runOption(toggle: ToggleComponent, key: 'ribbon' | 'views' | 'menus', value: boolean): void {
        toggle.setDisabled(true);
        void this.perform(() => this.host.setOptions({ [key]: value })).finally(() => {
            if (this.opened) toggle.setValue(this.host.options()[key]).setDisabled(false);
        });
    }
    private async perform(action: () => Promise<void>): Promise<void> {
        try { await action(); }
        catch (error) { this.host.failed(error); }
    }
    onClose(): void {
        this.opened = false;
        this.host.end(this);
        this.rows.clear();
        this.contentEl.empty();
    }
}
