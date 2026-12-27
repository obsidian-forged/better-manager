import { bindConflictPreview, conflictRow, markConflictPath } from '../conflict-row';
import { FEATURE_IDS, TOOL_IDS, ONE_CLICK_ACTION_IDS, featureEnabled, toolAvailable, toolEnabled } from '../../features';
import BaseSetting from "../base-setting";
import { ButtonComponent, DropdownComponent, Notice, Setting, ToggleComponent, TextComponent, setIcon } from "obsidian";
import Commands from "src/command";
import { githubProxyEnabled } from "src/github-url";
import { addSettingTags } from '../setting-tags';
import { protectionText } from '../protection-text';
import { findSubfolderConflict, normalizeFolderPath } from '../../project-plugins';
import { ondemandText } from '../../on-demand/text';
import { confirmWithCheckbox, confirmWithModal } from '../../utils';
// import { GROUP_STYLE, ITEM_STYLE, TAG_STYLE } from "src/data/data";

export default class ManagerBasis extends BaseSetting {

    main(): void {
        const heading = (key: string) => {
            new Setting(this.containerEl)
                .setHeading()
                .setName(this.manager.translator.t(key));
        };

        // 功能开关使用独立的换行控件，不继承导航顶栏的单行尺寸；Wrap personalization controls independently of navigation.
        heading('功能开关_个性化');
        const t0 = (key: string) => this.manager.translator.t(key);
        const FEATURE_ICONS: Record<string, string> = {
            plugins: 'blocks', themes: 'palette', devices: 'monitor-smartphone', ribbon: 'grip-vertical',
            install: 'download', transfer: 'archive-restore', troubleshoot: 'search-check',
        };
        const TOOL_ICONS: Record<string, string> = {
            oneClick: 'zap', updates: 'rss', bulkEdit: 'list-plus', layoutEditor: 'pen', reload: 'refresh-ccw',
            catalog: 'compass', pluginMarket: 'store', appearanceMarket: 'store', appearanceProfiles: 'plus',
        };
        const personalizeEl = this.containerEl.createDiv('manager-personalize');
        const featureBar = personalizeEl.createDiv('manager-personalize__features');
        featureBar.setAttribute('role', 'group');
        featureBar.setAttribute('aria-label', t0('功能开关_模块'));
        for (const id of FEATURE_IDS) {
            const row = featureBar.createDiv('bpm-personalize-conflict-row');
            markConflictPath(row, ['FEATURES', id]);
            const button = row.createEl('button', { cls: 'manager-personalize__feature' });
            button.type = 'button';
            button.setAttribute('aria-pressed', `${featureEnabled(this.settings, id)}`);
            button.toggleClass('is-active', featureEnabled(this.settings, id));
            const showFeature = (active: boolean): void => {
                button.toggleClass('is-active', active);
                button.setAttribute('aria-pressed', `${active}`);
            };
            bindConflictPreview(row, value => {
                showFeature(typeof value === 'boolean' ? value : true);
                button.inert = true;
            }, () => {
                showFeature(featureEnabled(this.settings, id));
                button.inert = false;
            });
            setIcon(button.createSpan('manager-personalize__icon'), FEATURE_ICONS[id] || 'blocks');
            button.createSpan({ cls: 'manager-personalize__label', text: t0('功能开关_' + id) });
            button.addEventListener('click', () => {
                const next = !featureEnabled(this.settings, id);
                void (async () => {
                    this.settings.FEATURES = { ...this.settings.FEATURES, [id]: next };
                    if (id === 'devices' && !next && this.manager.devices.data.enabled) await this.manager.devices.setEnabled(false);
                    if (id === 'plugins' && !next && this.settings.DELAY) {
                        this.settings.DELAY = false;
                        this.manager.delayWaitNotice?.stop();
                        await this.manager.disableDelaysForAllPlugins();
                    }
                    await this.manager.saveSettings();
                    if (id === 'ribbon') await this.manager.refreshRibbonManagerFeature();
                    Commands(this.app, this.manager);
                    this.manager.managerModal?.close();
                    this.settingTab.basisDisplay();
                })().catch(error => this.manager.devices.report(error));
            });
        }

        const toolsWrap = personalizeEl.createDiv('manager-personalize__tools');
        const toolsSetting = new Setting(toolsWrap).setClass('manager-personalize__actions').setClass('mod-action').setName('');
        for (const id of TOOL_IDS.filter(id => toolAvailable(id) && !ONE_CLICK_ACTION_IDS.some(action => action === id))) {
            const row = toolsSetting.controlEl.createDiv('bpm-personalize-conflict-row');
            markConflictPath(row, ['TOOLS', id]);
            const button = row.createEl('button', { cls: 'manager-personalize__tool clickable-icon' });
            button.type = 'button';
            button.setAttribute('aria-label', t0('功能开关_' + id));
            button.toggleClass('is-active', toolEnabled(this.settings, id));
            button.setAttribute('aria-pressed', `${toolEnabled(this.settings, id)}`);
            const showTool = (active: boolean): void => {
                button.toggleClass('is-active', active);
                button.setAttribute('aria-pressed', `${active}`);
            };
            bindConflictPreview(row, value => {
                showTool(typeof value === 'boolean' ? value : toolEnabled(this.settings, id));
                button.inert = true;
            }, () => {
                showTool(toolEnabled(this.settings, id));
                button.inert = false;
            });
            setIcon(button, TOOL_ICONS[id] || 'puzzle');
            if (id === 'catalog') {
                button.addClass('manager-personalize__tool--preview');
                button.createSpan({ cls: 'flair', text: 'Preview' });
            }
            button.addEventListener('click', () => {
                const next = !toolEnabled(this.settings, id);
                this.settings.TOOLS = { ...this.settings.TOOLS, [id]: next };
                button.toggleClass('is-active', next);
                button.setAttribute('aria-pressed', `${next}`);
                void this.manager.saveSettings().catch(error => this.manager.devices.report(error));
                this.manager.managerModal?.close();
            });
        }

        heading('功能开关_oneClick');
        for (const id of ONE_CLICK_ACTION_IDS) {
            conflictRow(new Setting(this.containerEl), ['TOOLS', id]).setName(t0('功能开关_' + id))
                .addToggle(toggle => toggle.setValue(toolEnabled(this.settings, id)).onChange(this.action(async value => {
                    this.settings.TOOLS = { ...this.settings.TOOLS, [id]: value };
                    await this.manager.saveSettings();
                    this.manager.managerModal?.close();
                })));
        }

        heading("设置_基础设置_分组_常规");

        const onDemandTitle = ondemandText(this.settings.LANGUAGE, 'title');
        new Setting(this.containerEl).setName(onDemandTitle)
            .setDesc(ondemandText(this.settings.LANGUAGE, 'scope'))
            .addButton(button => {
                button.setButtonText(onDemandTitle);
                button.buttonEl.setAttribute('aria-label', onDemandTitle);
                button.onClick(() => this.manager.onDemand?.openSettings());
            });

        const projectConfig = this.settings.PROJECT_PLUGINS ?? { enabled: false, bindings: [] };
        new Setting(this.containerEl)
            .setName(this.manager.translator.t('设置_项目管理_标题'))
            .setDesc(this.manager.translator.t('设置_项目管理_描述'))
            .addToggle(toggle => toggle.setValue(projectConfig.enabled).onChange(this.action(async value => {
                this.settings.PROJECT_PLUGINS = { ...projectConfig, enabled: value };
                await this.manager.saveSettings({ captureDevice: false });
                this.settingTab.renderSettings();
            })));
        if (projectConfig.enabled) {
            let newFolder = '';
            let newGroupId = this.settings.GROUPS[0]?.id ?? '';
            new Setting(this.containerEl)
                .setName(this.manager.translator.t('设置_项目管理_添加_标题'))
                .addText(text => text
                    .setPlaceholder(this.manager.translator.t('设置_项目管理_目录占位'))
                    .onChange(value => { newFolder = value; }))
                .addDropdown(dropdown => {
                    for (const group of this.settings.GROUPS) {
                        dropdown.addOption(group.id, group.name || group.id);
                    }
                    if (newGroupId) dropdown.setValue(newGroupId);
                    dropdown.onChange(value => { newGroupId = value; });
                })
                .addButton(button => button
                    .setButtonText(this.manager.translator.t('通用_新增_文本'))
                    .setCta()
                    .onClick(this.action(async () => {
                        const folder = normalizeFolderPath(newFolder);
                        if (!folder) return;
                        const conflict = findSubfolderConflict(projectConfig.bindings, folder);
                        if (conflict) {
                            new Notice(this.manager.translator.t('设置_项目管理_子目录冲突', { folder: conflict.folder }));
                            return;
                        }
                        const nextBindings = [
                            ...projectConfig.bindings,
                            { id: `proj-${Date.now()}`, folder, groupId: newGroupId || undefined },
                        ];
                        this.settings.PROJECT_PLUGINS = { ...projectConfig, bindings: nextBindings };
                        await this.manager.saveSettings({ captureDevice: false });
                        this.settingTab.renderSettings();
                    })));
            for (const binding of projectConfig.bindings) {
                const groupName = this.settings.GROUPS.find(g => g.id === binding.groupId)?.name || binding.groupId || '-';
                new Setting(this.containerEl)
                    .setName(binding.folder)
                    .setDesc(groupName)
                    .addExtraButton(btn => btn
                        .setIcon('trash')
                        .setTooltip(this.manager.translator.t('通用_删除_文本'))
                        .onClick(this.action(async () => {
                            const nextBindings = projectConfig.bindings.filter(b => b.id !== binding.id);
                            this.settings.PROJECT_PLUGINS = { ...projectConfig, bindings: nextBindings };
                            await this.manager.saveSettings({ captureDevice: false });
                            this.settingTab.renderSettings();
                        })));
            }
        }

        conflictRow(new Setting(this.containerEl), ['AUTO_KEEP_NEWEST_CONFIG'])
            .setName(protectionText(this.manager, 'newestPolicyName'))
            .setDesc(protectionText(this.manager, 'newestPolicyDesc'))
            .addToggle(toggle => toggle.setValue(this.settings.AUTO_KEEP_NEWEST_CONFIG).onChange(this.action(async value => {
                this.settings.AUTO_KEEP_NEWEST_CONFIG = value;
                await this.manager.saveSettings({ captureDevice: false });
            })));
        new Setting(this.containerEl).setName(protectionText(this.manager, 'syncGuideOpen'))
            .addButton(button => button.setButtonText(protectionText(this.manager, 'syncGuideOpen'))
                .onClick(() => this.manager.showSyncSetupGuide()));

        const languageBar = conflictRow(new Setting(this.containerEl), ['LANGUAGE'])
            .setName(this.manager.translator.t("设置_基础设置_语言_标题"))
            .setDesc(this.manager.translator.t("设置_基础设置_语言_描述"));
        const languageDropdown = new DropdownComponent(languageBar.controlEl);
        languageDropdown.addOptions(this.manager.translator.language);
        languageDropdown.setValue(this.settings.LANGUAGE);
        languageDropdown.onChange(this.action(async (value) => {
            this.settings.LANGUAGE = value;
            void this.manager.saveSettings();
            // 非 en/zh-cn 的语言表是懒加载的，必须先物化再重绘，
            // 否则这一轮重绘会全部命中英文回退
            await this.manager.translator.ensureLanguage(value);
            this.settingTab.basisDisplay();
            Commands(this.app, this.manager);
            this.settingTab.renderSettings();
            this.render();
        }));

        const syncText = (key: Parameters<typeof protectionText>[1]) => protectionText(this.manager, key);
        const syncTags = [syncText('realtimeSyncTag'), syncText('compatibilityTag')];
        addSettingTags(conflictRow(new Setting(this.containerEl), ['MANUAL_CONFIG_SAVE'])
            .setName(syncText('manualSaveName')).setDesc(syncText('manualSaveDescription')), syncTags)
            .addToggle(toggle => toggle.setValue(this.settings.MANUAL_CONFIG_SAVE !== false).onChange(this.action(async value => {
                this.settings.MANUAL_CONFIG_SAVE = value;
                await this.manager.saveSettings({ captureDevice: false });
            })));
        const protectionSetting = new Setting(this.containerEl)
            .setName(syncText('syncProtectionName')).setDesc(syncText('syncProtectionDescription'));
        if (this.manager.configSyncProtectionPendingRestart) {
            protectionSetting.descEl.createDiv({ cls: 'mod-warning', text: syncText('syncProtectionRestartPending') });
        }
        addSettingTags(protectionSetting, [syncText('realtimeSyncTag'), syncText('syncProtectionDefaultOff')])
            .addToggle(toggle => {
                const current = this.manager.configSyncProtectionSetting;
                toggle.setValue(current).onChange(this.action(async value => {
                    if (value === current) return;
                    if (this.manager.hasUnsavedSettings || this.manager.configProtection?.conflictChoices) {
                        new Notice(syncText('syncProtectionSaveFirst'));
                        toggle.setValue(current);
                        return;
                    }
                    let changed = false;
                    if (value) {
                        const confirmed = await confirmWithModal(this.app, this.manager, {
                            message: syncText('syncProtectionEnableWarning'),
                            confirmText: this.manager.translator.t('通用_确认_文本'),
                            tone: 'default',
                        });
                        if (!confirmed) { toggle.setValue(false); return; }
                        changed = await this.manager.setConfigSyncProtection(true, false);
                    } else {
                        const result = await confirmWithCheckbox(this.app, this.manager, {
                            message: syncText('syncProtectionDisableWarning'),
                            confirmText: this.manager.translator.t('通用_确认_文本'),
                            tone: 'warning',
                            checkboxLabel: syncText('syncProtectionDeleteCache'),
                            checkboxDefault: false,
                        });
                        if (!result.confirmed) { toggle.setValue(true); return; }
                        changed = await this.manager.setConfigSyncProtection(false, result.checked);
                    }
                    if (!changed) { toggle.setValue(current); return; }
                    this.settingTab.renderSettings();
                }));
            });
        addSettingTags(conflictRow(new Setting(this.containerEl), ['SYNC_CHANGE_WARNINGS'])
            .setName(syncText('changeWarningsName')).setDesc(syncText('changeWarningsDescription')), syncTags)
            .addToggle(toggle => toggle.setValue(this.settings.SYNC_CHANGE_WARNINGS !== false).onChange(this.action(async value => {
                this.settings.SYNC_CHANGE_WARNINGS = value;
                await this.manager.saveSettings({ captureDevice: false });
            })));

        addSettingTags(new Setting(this.containerEl)
            .setName(this.manager.translator.t('设置_基础设置_本地存储_标题'))
            .setDesc(this.manager.translator.t('设置_基础设置_本地存储_描述')), syncTags)
            .addToggle(toggle => toggle.setValue(this.manager.localOnlySettings).onChange(this.action(async value => {
                await this.manager.setLocalOnlySettings(value);
                this.settingTab.renderSettings();
            })));

        const persistenceBar = conflictRow(new Setting(this.containerEl), ['PERSISTENCE'])
            .setName(this.manager.translator.t("设置_基础设置_筛选持久化_标题"))
            .setDesc(this.manager.translator.t("设置_基础设置_筛选持久化_描述"));
        const persistenceToggle = new ToggleComponent(persistenceBar.controlEl);
        persistenceToggle.setValue(this.settings.PERSISTENCE);
        persistenceToggle.onChange((value) => {
            const managerModal = this.manager.managerModal;
            if (value) {
                managerModal?.persistCurrentFilters();
            }
            this.settings.PERSISTENCE = value;
            if (!value && managerModal) {
                managerModal.usePersistedFiltersAsSessionFilters();
            }
            void this.manager.saveSettings();
        });

        const recentInstallBar = conflictRow(new Setting(this.containerEl), ['RECENT_INSTALL_DAYS'])
            .setName(this.manager.translator.t("设置_基础设置_最近安装_标题"))
            .setDesc(this.manager.translator.t("设置_基础设置_最近安装_描述"));
        recentInstallBar.addText(text => {
            const days = Number.isFinite(this.settings.RECENT_INSTALL_DAYS) && this.settings.RECENT_INSTALL_DAYS >= 0
                ? Math.floor(this.settings.RECENT_INSTALL_DAYS)
                : 7;
            text.setValue(String(days))
                .setPlaceholder("7")
                .onChange(value => {
                    const parsed = Number.parseInt(value, 10);
                    this.settings.RECENT_INSTALL_DAYS = Number.isFinite(parsed) && parsed >= 0 ? parsed : 7;
                    void this.manager.saveSettings();
                    void this.manager.managerModal?.reloadShowData();
                });
            text.inputEl.type = "number";
            text.inputEl.min = "0";
            text.inputEl.step = "1";
        });

        heading("设置_基础设置_分组_启动接管");

        const DelayBar = conflictRow(new Setting(this.containerEl), ['DELAY'])
            .setName(this.manager.translator.t("设置_基础设置_延时启动_标题"))
            .setDesc(this.manager.translator.t("设置_基础设置_延时启动_描述"));
        const DelayToggle = new ToggleComponent(DelayBar.controlEl);
        DelayToggle.setValue(this.settings.DELAY);
        DelayToggle.setDisabled(!featureEnabled(this.settings, 'plugins'));
        DelayToggle.onChange((value) => {
            this.settings.DELAY = value;
            void this.manager.saveSettings();
            if (value) {
                void this.manager.enableDelaysForAllPlugins();
            } else {
                this.manager.delayWaitNotice?.stop();
                void this.manager.disableDelaysForAllPlugins();
            }
            this.settingTab.renderSettings();
            this.render();
        });

        const waitMessageBar = conflictRow(new Setting(this.containerEl), ['DELAY_WAIT_MESSAGE'])
            .setName(this.manager.translator.t("设置_基础设置_等待提示_标题"))
            .setDesc(this.manager.translator.t("设置_基础设置_等待提示_描述"));
        const waitMessageToggle = new ToggleComponent(waitMessageBar.controlEl);
        waitMessageToggle.setValue(this.settings.DELAY_WAIT_MESSAGE);
        waitMessageToggle.setDisabled(!this.settings.DELAY);
        waitMessageToggle.onChange((value) => {
            this.settings.DELAY_WAIT_MESSAGE = value;
            if (!value) this.manager.delayWaitNotice?.stop();
            void this.manager.saveSettings();
            this.settingTab.basisDisplay();
        });

        const waitMessageTextBar = conflictRow(new Setting(this.containerEl), ['DELAY_WAIT_MESSAGE_TEXT'])
            .setName(this.manager.translator.t("设置_基础设置_等待提示信息_标题"))
            .setDesc(this.manager.translator.t("设置_基础设置_等待提示信息_描述"));
        waitMessageTextBar.addText(text => text
            .setPlaceholder(this.manager.translator.t("延迟_等待_名称"))
            .setValue(this.settings.DELAY_WAIT_MESSAGE_TEXT || "")
            .setDisabled(!this.settings.DELAY || !this.settings.DELAY_WAIT_MESSAGE)
            .onChange(value => {
                this.settings.DELAY_WAIT_MESSAGE_TEXT = value;
                void this.manager.saveSettings();
            }));

        const waitMessageExtraBar = conflictRow(new Setting(this.containerEl), ['DELAY_WAIT_MESSAGE_EXTRA_SECONDS'])
            .setName(this.manager.translator.t("设置_基础设置_等待提示额外_标题"))
            .setDesc(this.manager.translator.t("设置_基础设置_等待提示额外_描述"));
        waitMessageExtraBar.addText(text => {
            text.setValue(`${this.settings.DELAY_WAIT_MESSAGE_EXTRA_SECONDS || 0}`)
                .setDisabled(!this.settings.DELAY || !this.settings.DELAY_WAIT_MESSAGE)
                .onChange(value => {
                    const parsed = Number.parseInt(value, 10);
                    this.settings.DELAY_WAIT_MESSAGE_EXTRA_SECONDS = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
                    void this.manager.saveSettings();
                });
            text.inputEl.type = "number";
            text.inputEl.min = "0";
            text.inputEl.step = "1";
        });

        const autoTakeoverBar = conflictRow(new Setting(this.containerEl), ['AUTO_TAKEOVER'])
            .setName(this.manager.translator.t("设置_基础设置_自动接管_标题"))
            .setDesc(this.manager.translator.t("设置_基础设置_自动接管_描述"));
        const autoTakeoverToggle = new ToggleComponent(autoTakeoverBar.controlEl);
        autoTakeoverToggle.setValue(this.settings.AUTO_TAKEOVER);
        autoTakeoverToggle.setDisabled(!this.settings.DELAY);
        autoTakeoverToggle.onChange((value) => {
            if (!this.settings.DELAY) return;
            this.settings.AUTO_TAKEOVER = value;
            void this.manager.saveSettings();
        });

        heading("设置_基础设置_分组_更新来源");
        if (this.manager.history.available) {
            addSettingTags(conflictRow(new Setting(this.containerEl), ['PLUGIN_ROLLBACK_ENABLED']).setClass('bpm-rollback-opt-in').setName(t0('回退_开启')).setDesc(t0('回退_开启说明')), ['Preview'])
                .addToggle(toggle => toggle.setValue(this.settings.PLUGIN_ROLLBACK_ENABLED === true).onChange(value => {
                    this.settings.PLUGIN_ROLLBACK_ENABLED = value; void this.manager.saveSettings();
                }))
                .addButton(button => button.setButtonText(t0('回退_标题')).onClick(() => { void this.manager.openPluginHistory(); }));
            conflictRow(new Setting(this.containerEl), ['PLUGIN_ROLLBACK_LIMIT']).setName(t0('回退_保留数量')).setDesc(t0('回退_保留说明')).addText(text => {
                text.setValue(`${this.settings.PLUGIN_ROLLBACK_LIMIT || 10}`).onChange(value => {
                    const parsed = Number(value);
                    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) return;
                    this.settings.PLUGIN_ROLLBACK_LIMIT = parsed; void this.manager.saveSettings();
                });
                text.inputEl.type = 'number'; text.inputEl.min = '1'; text.inputEl.max = '100'; text.inputEl.step = '1';
            });
        }
        new Setting(this.containerEl).setName(t0('更新规则_标题')).setDesc(t0('更新规则_说明'))
            .addButton(button => button.setButtonText(t0('更新规则_标题')).onClick(() => { void this.manager.openUpdateRules(); }));
        new Setting(this.containerEl).setName(t0('批量更新_标题')).setDesc(t0('批量更新_说明'))
            .addButton(button => button.setButtonText(t0('批量更新_预览按钮')).onClick(() => { void this.manager.openBatchUpdates(); }));

        const startupCheckBar = conflictRow(new Setting(this.containerEl), ['STARTUP_CHECK_UPDATES'])
            .setName(this.manager.translator.t("设置_基础设置_启动检查更新_标题"))
            .setDesc(this.manager.translator.t("设置_基础设置_启动检查更新_描述"));
        const startupCheckToggle = new ToggleComponent(startupCheckBar.controlEl);
        startupCheckToggle.setValue(this.settings.STARTUP_CHECK_UPDATES);
        startupCheckToggle.onChange((value) => {
            this.settings.STARTUP_CHECK_UPDATES = value;
            void this.manager.saveSettings();
        });

        const sourceStartupCheckBar = conflictRow(new Setting(this.containerEl), ['SOURCE_STARTUP_CHECK_UPDATES'])
            .setName(this.manager.translator.t("设置_基础设置_来源启动检查更新_标题"))
            .setDesc(this.manager.translator.t("设置_基础设置_来源启动检查更新_描述"));
        const sourceStartupCheckToggle = new ToggleComponent(sourceStartupCheckBar.controlEl);
        sourceStartupCheckToggle.setValue(this.settings.SOURCE_STARTUP_CHECK_UPDATES);
        sourceStartupCheckToggle.onChange((value) => {
            this.settings.SOURCE_STARTUP_CHECK_UPDATES = value;
            void this.manager.saveSettings();
        });

        const sourceAutoUpdateBar = conflictRow(new Setting(this.containerEl), ['SOURCE_AUTO_UPDATE'])
            .setName(this.manager.translator.t("设置_基础设置_来源自动更新_标题"))
            .setDesc(this.manager.translator.t("设置_基础设置_来源自动更新_描述"));
        const sourceAutoUpdateToggle = new ToggleComponent(sourceAutoUpdateBar.controlEl);
        sourceAutoUpdateToggle.setValue(this.settings.SOURCE_AUTO_UPDATE);
        sourceAutoUpdateToggle.onChange((value) => {
            this.settings.SOURCE_AUTO_UPDATE = value;
            void this.manager.saveSettings();
        });

        const officialSourceBar = conflictRow(new Setting(this.containerEl), ['PLUGIN_UPDATE_OFFICIAL_SOURCE'])
            .setName(this.manager.translator.t("设置_基础设置_官方插件源_标题"))
            .setDesc(this.manager.translator.t("设置_基础设置_官方插件源_描述"));
        const officialSource = new DropdownComponent(officialSourceBar.controlEl);
        officialSource.addOptions({
            stats: this.manager.translator.t("设置_基础设置_官方插件源_统计"),
            github: this.manager.translator.t("设置_基础设置_官方插件源_接口"),
        });
        officialSource.setValue(this.settings.PLUGIN_UPDATE_OFFICIAL_SOURCE === "github" ? "github" : "stats");
        officialSource.onChange((value) => {
            this.settings.PLUGIN_UPDATE_OFFICIAL_SOURCE = value === "github" ? "github" : "stats";
            void this.manager.saveSettings();
        });

        const unofficialSourceBar = conflictRow(new Setting(this.containerEl), ['PLUGIN_UPDATE_UNOFFICIAL_SOURCE'])
            .setName(this.manager.translator.t("设置_基础设置_非官方插件源_标题"))
            .setDesc(this.manager.translator.t("设置_基础设置_非官方插件源_描述"));
        const unofficialSource = new DropdownComponent(unofficialSourceBar.controlEl);
        unofficialSource.addOptions({
            atom: this.manager.translator.t("设置_基础设置_非官方插件源_自动"),
            github: this.manager.translator.t("设置_基础设置_非官方插件源_接口"),
        });
        unofficialSource.setValue(this.settings.PLUGIN_UPDATE_UNOFFICIAL_SOURCE === "github" ? "github" : "atom");
        unofficialSource.onChange((value) => {
            this.settings.PLUGIN_UPDATE_UNOFFICIAL_SOURCE = value === "github" ? "github" : "atom";
            void this.manager.saveSettings();
        });

        let tokenBar: Setting | null = null;
        const githubProxyBar = conflictRow(new Setting(this.containerEl), ['GITHUB_PROXY'])
            .setName(this.manager.translator.t("设置_基础设置_GITHUB_PROXY_标题"))
            .setDesc(this.manager.translator.t("设置_基础设置_GITHUB_PROXY_描述"));
        const githubProxyInput = new TextComponent(githubProxyBar.controlEl);
        githubProxyInput.setPlaceholder(this.manager.translator.t("设置_基础设置_GITHUB_PROXY_占位符"));
        githubProxyInput.setValue(this.settings.GITHUB_PROXY || "");
        githubProxyInput.onChange((value) => {
            const wasProxyEnabled = githubProxyEnabled(this.manager);
            this.settings.GITHUB_PROXY = value.trim();
            void this.manager.saveSettings();
            const isProxyEnabled = githubProxyEnabled(this.manager);
            if (isProxyEnabled) {
                tokenBar?.settingEl.remove();
                tokenBar = null;
            } else if (wasProxyEnabled) {
                this.render();
            }
        });
        githubProxyInput.inputEl.addEventListener("blur", () => this.render());

        // Token 紧邻更新来源，避免和调试开关混在一起后难以找到。 / Keep the token next to update sources so it is discoverable.
        if (!githubProxyEnabled(this.manager)) {
            tokenBar = new Setting(this.containerEl)
                .setName(this.manager.translator.t("设置_基础设置_GITHUB_TOKEN_标题"))
                .setDesc(`${this.manager.translator.t("设置_基础设置_GITHUB_TOKEN_描述")} (${this.manager.translator.t("设置_基础设置_GITHUB_TOKEN_权限")})`);
            tokenBar.settingEl.addClass("manager-secret-token-setting");
            const tokenStatus = tokenBar.descEl.createDiv({
                cls: "manager-secret-token-setting__status",
                text: this.getGithubTokenStatusText(),
            });
            const tokenInput = new TextComponent(tokenBar.controlEl);
            tokenInput.inputEl.type = "password";
            tokenInput.inputEl.autocomplete = "off";
            tokenInput.setPlaceholder(this.manager.hasGithubToken() ? "********" : "ghp_xxx");

            let clearTokenButton: ButtonComponent | null = null;
            const saveTokenButton = new ButtonComponent(tokenBar.controlEl);
            saveTokenButton.setButtonText(this.manager.translator.t("设置_基础设置_GITHUB_TOKEN_保存"));
            saveTokenButton.setCta();
            saveTokenButton.onClick(this.action(async () => {
                const token = tokenInput.getValue().trim();
                if (!token) return;
                await this.manager.setGithubToken(token);
                tokenInput.setValue("");
                tokenInput.setPlaceholder("********");
                tokenStatus.setText(this.getGithubTokenStatusText());
                clearTokenButton?.setDisabled(false);
            }));

            clearTokenButton = new ButtonComponent(tokenBar.controlEl);
            clearTokenButton.setButtonText(this.manager.translator.t("设置_基础设置_GITHUB_TOKEN_清除"));
            clearTokenButton.setDisabled(!this.manager.hasGithubToken());
            clearTokenButton.onClick(this.action(async () => {
                await this.manager.clearGithubToken();
                tokenInput.setValue("");
                tokenInput.setPlaceholder("GitHub token");
                tokenStatus.setText(this.getGithubTokenStatusText());
                clearTokenButton?.setDisabled(true);
            }));

            void this.manager.getGithubToken().then(() => {
                tokenInput.setPlaceholder(this.manager.hasGithubToken() ? "********" : "ghp_xxx");
                tokenStatus.setText(this.getGithubTokenStatusText());
                clearTokenButton?.setDisabled(!this.manager.hasGithubToken());
            });
        }

        heading("设置_基础设置_分组_界面展示");

        const hideBpmTagBar = conflictRow(new Setting(this.containerEl), ['HIDE_BPM_TAG'])
            .setName(this.manager.translator.t("设置_基础设置_隐藏BPM标签_标题"))
            .setDesc(this.manager.translator.t("设置_基础设置_隐藏BPM标签_描述"));
        const hideBpmTagToggle = new ToggleComponent(hideBpmTagBar.controlEl);
        hideBpmTagToggle.setValue(this.settings.HIDE_BPM_TAG);
        hideBpmTagToggle.onChange((value) => {
            this.settings.HIDE_BPM_TAG = value;
            void this.manager.saveSettings();
            void this.manager.managerModal?.reloadShowData();
        });

        const ribbonManagerBar = conflictRow(new Setting(this.containerEl), ['RIBBON_MANAGER_ENABLED'])
            .setName(this.manager.translator.t("设置_基础设置_边栏编排_标题"))
            .setDesc(this.manager.translator.t("设置_基础设置_边栏编排_描述"));
        const ribbonManagerToggle = new ToggleComponent(ribbonManagerBar.controlEl);
        ribbonManagerToggle.setValue(this.settings.RIBBON_MANAGER_ENABLED !== false);
        ribbonManagerToggle.onChange(this.action(async (value) => {
            this.settings.RIBBON_MANAGER_ENABLED = value;
            await this.manager.saveSettings();
            await this.manager.refreshRibbonManagerFeature();
        }));

        heading("设置_基础设置_分组_命令");

        const CommandItemBar = conflictRow(new Setting(this.containerEl), ['COMMAND_ITEM'])
            .setName(this.manager.translator.t("设置_基础设置_单独命令_标题"))
            .setDesc(this.manager.translator.t("设置_基础设置_单独命令_描述"));
        const CommandItemToggle = new ToggleComponent(CommandItemBar.controlEl);
        CommandItemToggle.setValue(this.settings.COMMAND_ITEM);
        CommandItemToggle.onChange((value) => {
            this.settings.COMMAND_ITEM = value;
            void this.manager.saveSettings();
            Commands(this.app, this.manager);
        });

        const CommandGroupBar = conflictRow(new Setting(this.containerEl), ['COMMAND_GROUP'])
            .setName(this.manager.translator.t("设置_基础设置_分组命令_标题"))
            .setDesc(this.manager.translator.t("设置_基础设置_分组命令_描述"));
        const CommandGroupToggle = new ToggleComponent(CommandGroupBar.controlEl);
        CommandGroupToggle.setValue(this.settings.COMMAND_GROUP);
        CommandGroupToggle.onChange((value) => {
            this.settings.COMMAND_GROUP = value;
            void this.manager.saveSettings();
            Commands(this.app, this.manager);
        });

        const CommandTagBar = conflictRow(new Setting(this.containerEl), ['COMMAND_TAG'])
            .setName(this.manager.translator.t("command_setting_tag_title"))
            .setDesc(this.manager.translator.t("command_setting_tag_desc"));
        const CommandTagToggle = new ToggleComponent(CommandTagBar.controlEl);
        CommandTagToggle.setValue(this.settings.COMMAND_TAG);
        CommandTagToggle.onChange((value) => {
            this.settings.COMMAND_TAG = value;
            void this.manager.saveSettings();
            Commands(this.app, this.manager);
        });

        const CommandProfileBar = conflictRow(new Setting(this.containerEl), ['COMMAND_PROFILE'])
            .setName(this.manager.translator.t("command_setting_profile_title"))
            .setDesc(this.manager.translator.t("command_setting_profile_desc"));
        const CommandProfileToggle = new ToggleComponent(CommandProfileBar.controlEl);
        CommandProfileToggle.setValue(this.settings.COMMAND_PROFILE);
        CommandProfileToggle.onChange((value) => {
            this.settings.COMMAND_PROFILE = value;
            void this.manager.saveSettings();
            Commands(this.app, this.manager);
        });

        heading("设置_基础设置_分组_开发网络");

        const debugBar = conflictRow(new Setting(this.containerEl), ['DEBUG'])
            .setName(this.manager.translator.t("设置_基础设置_调试模式_标题"))
            .setDesc(this.manager.translator.t("设置_基础设置_调试模式_描述"));
        const debugToggle = new ToggleComponent(debugBar.controlEl);
        debugToggle.setValue(this.settings.DEBUG);
        debugToggle.onChange((value) => {
            this.settings.DEBUG = value;
            void this.manager.saveSettings();
        });

    }

    private getGithubTokenStatusText(): string {
        if (!this.manager.hasGithubToken()) return this.manager.translator.t("设置_基础设置_GITHUB_TOKEN_状态_未设置");
        return this.manager.supportsSecretStorage()
            ? this.manager.translator.t("设置_基础设置_GITHUB_TOKEN_状态_安全存储")
            : this.manager.translator.t("设置_基础设置_GITHUB_TOKEN_状态_兼容存储");
    }
}
