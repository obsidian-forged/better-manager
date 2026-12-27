import type { WorkspaceLeaf } from 'obsidian';
import { UpdateService } from './updates/update-service';
import type { UpdateStatus } from './updates/types';
import { PluginHistory } from './rollback/plugin-history';
import type { ReleaseHighlightsModal } from './modal/release-highlights-modal';
import { settingsFingerprint } from './settings/session-store';
import { ProtectedConfigSession } from './settings/protected-session';
import { applySettingsEdit, copySettingsRecord, queueSettingsSave, reconcileSettingsRecord, settingsSaveMessage } from './settings/save-request';
import {
    CONFIG_CLEANUP_STORAGE_KEY,
    CONFIG_LOCAL_ESTABLISHED_STORAGE_KEY,
    CONFIG_MODE_STORAGE_KEY,
    LOCAL_ONLY_SETTINGS_DATA_KEY,
    LOCAL_ONLY_STORAGE_KEY,
    resolveConfigSyncProtection,
} from './settings/config-mode';
import { ConfigEditClock, editTime, sameEditedContent, timestampOrder } from './settings/config-timestamp';
import { mergeLocalSettings } from './settings/local-settings-merge';
import { detectSyncPlugins } from './settings/sync-detector';
import { protectionText } from './settings/protection-text';
import { SyncWarningModal } from './settings/sync-warning';
import { areSyncAdvisoriesSuppressed } from './settings/sync-exclusion-state';
import { ConfigConflictModal } from './settings/conflict-view';
import { ConfigBundleModal } from './settings/config-bundle-modal';
import { LocalSettingsModal } from './settings/local-settings-modal';
import { PluginIcons } from './icons/plugin-icons';
import { pluginStorage } from './storage/plugin-storage';
import { LocalStateStore } from './storage/local-state';
import { FileChangeAdapter, subscribeFileChanges } from './storage/file-change-listener';
import { applyTagStyle } from './ui/tag-style';
import { BackgroundTaskCenter, BackgroundTaskHandle } from './tasks/task-center';
import { DeviceManager } from './devices/device-manager';
import { OverviewState } from './overview-state';
import { OnDemandRuntime } from './on-demand/runtime';
import { ProjectPluginRuntime } from './project-plugins';
import { featureEnabled, toolEnabled } from './features';
import { DelayWaitNotice } from './delay-wait-notice';
import { normalizePath, ObsidianProtocolData, Plugin, PluginManifest, Workspace } from 'obsidian';
import { DEFAULT_SETTINGS, ManagerSettings, PluginUpdateCheckMode, ReleaseCompatibilityMode } from './settings/data';
import { ManagerSettingTab } from './settings';
import { Translator } from './lang/inxdex';
// 类型引用编译期擦除；ribbon 回调里用动态 import 取构造器，
// 让 8000 行的主面板推迟到用户真正打开时才求值（V8 懒解析函数体）
import type { ManagerModal } from './modal/manager-modal';
import { NoteTipFeature } from './note-tip';
import Commands from './command';
import Agreement from 'src/agreement';
import { RepoResolver, ensureBpmTagExists, BPM_TAG_ID } from './repo-resolver';
import { getLanguage, Notice, Platform, requestUrl, requireApiVersion } from 'obsidian';
import { BetaSource, ManagerPlugin, BPM_IGNORE_TAG, BPM_INSTANT_DELAY_ID, EONDR_PLUGIN_TAG_ID } from './data/types';
import { runMigrations } from './migrations';
import { migrateLegacyRibbonSettings } from './ribbon-migration';
import { enrichStatisticsVersions, fetchReleaseVersions, installThemeFromGithub, ReleaseVersion, sanitizeRepo } from './github-install';
import { performSelfCheck } from './self-check';
import { SystemRibbonManager } from './manager/system-ribbon-manager';
import { RibbonGroups, RIBBON_GROUP_ITEM_PREFIX } from './manager/ribbon-groups';
import { RibbonItem } from './data/types';
import { markSourceInstalledRelease, sourceHasUpdate as sourceHasConfiguredUpdate, syncSourceReleaseCheck } from './source-release';
import { LeftRibbonLike, ObsidianAppWithInternals, ObsidianPluginRegistry, RibbonNativeItem, WindowWithMoment, WorkspaceWithRibbon } from './obsidian-internals';
import type { RibbonModal } from './modal/ribbon-modal';
import { githubProxyEnabled, resolveGithubUrl } from './github-url';
import { assertHttpSuccess, errorMessage, errorObject } from './network/http-error';

export type SettingsRefreshResult = { status: 'refreshed' | 'unchanged' | 'conflict' | 'incomplete' | 'busy' | 'local-changes' };

class LocalSettingsUnavailable extends Error {
    constructor() { super('BPM configuration is missing or empty; publication was cancelled'); }
}

interface PluginUpdateCheckOptions {
    updateCheckMode?: PluginUpdateCheckMode;
    compatibilityMode?: ReleaseCompatibilityMode;
    updateDelayDays?: number;
}

interface PluginUpdateCheckNoticeOptions extends PluginUpdateCheckOptions {
    onChecked?: (id: string) => void;
}

type PluginUpdateCheckRunOptions = PluginUpdateCheckOptions & {
    onProgress?: (id?: string) => void;
    isCancelled?: () => boolean;
};

const EONDR_PLUGIN_RULES = [
    { id: "i18n", repo: "eondrcode/obsidian-i18n" },
];
const EONDR_REPO_OWNER = "eondrcode";
const GITHUB_TOKEN_SECRET_ID = "github-token";

/**
 * ribbon 补应用的防抖窗口（毫秒 / debounce window for coalesced ribbon applies）
 * 取 200：既能吞掉启动期几十次连发，也不让用户可感地拖后设置生效
 */
const RIBBON_APPLY_DEBOUNCE_MS = 200;

/**
 * 帧让出的兜底超时（毫秒 / fallback for the frame yield）
 * requestAnimationFrame 在窗口最小化或离屏时不触发（无帧即无回调），
 * 没有兜底会把整个延时启动队列卡死；到点直接放行。
 */
const DELAY_YIELD_TIMEOUT_MS = 50;

/** 延时启动队列的一项 / one entry of the delayed-start queue */
interface DelayQueueItem {
    id: string;
    /** 最早启动时刻（毫秒时间戳），由延迟档位换算 / earliest start, from the delay group */
    earliestAt: number;
}

/**
 * 单个插件的延时启动结果 / outcome of one delayed start
 * 「启动成功」= 实例存在，且 Obsidian 原生加载标记没说它没加载完。
 */
interface DelayStartResult {
    id: string;
    ok: boolean;
    /** enablePlugin 的返回值；false 表示已在运行或 manifest 缺失，不等于失败 */
    started: boolean;
    /** Obsidian 原生 `_loaded`；null 表示拿不到实例 */
    loaded: boolean | null;
    /** 失败原因；成功时为空 */
    error: string;
}

type SecretStorageLike = {
    setSecret?: (id: string, secret: string) => void;
    getSecret?: (id: string) => string | null;
    listSecrets?: () => string[];
    deleteSecret?: (id: string) => void;
    removeSecret?: (id: string) => void;
};

type CommunityPluginStatsEntry = Record<string, number | string | undefined>;
const isRecord = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value);
const supportsSecretStorage = (value: unknown): value is SecretStorageLike => isRecord(value)
    && typeof value.getSecret === 'function' && typeof value.setSecret === 'function'
    && (value.deleteSecret === undefined || typeof value.deleteSecret === 'function')
    && (value.removeSecret === undefined || typeof value.removeSecret === 'function');

export default class Manager extends Plugin {
    public readonly pluginIcons = new PluginIcons(this);
    public readonly updates = new UpdateService(this);
    public readonly history = new PluginHistory(this);
    /** 设置页任务入口读取的在线下载/检查进度 / Progress shown by the settings task entry. */
    public readonly tasks = new BackgroundTaskCenter(error => this.reportError('Task center listener failed', error));
    /** Serialize settings writes and remember the last successful payload. */
    private settingsSaveQueue: Promise<void> = Promise.resolve();
    private persistedSettingsJson = '';
    /** 无保护模式下 data.json 的最近内容指纹与值；用于安全合并外部修改。 */
    private lastPublishedFingerprint = '';
    private lastPublishedSettings?: Record<string, unknown>;
    /** 只允许首次安装创建共享文件；同步中的临时缺失不能授权重建。 */
    private localSettingsFresh = false;
    /** 本设备确认 data.json 不存在（非空文件也视为存在）；用于首次安装建立与缺失处理。 */
    private localSettingsMissing = false;
    private localAdoptionEpoch = 0;
    private localSettingsState?: LocalStateStore;
    private syncServiceDetected = false;
    private syncServiceDetectionFailed = false;
    /** 设备本地的同步保护选择，与运行中的会话分开保存。 */
    private protectionPreference = false;
    private settingsSaveRunning = false;
    private refreshingSettings = false;
    private settingsEditEpoch = 0;
    private pendingSettingsRequests = 0;
    private pendingSettingsSnapshot?: Record<string, unknown>;
    private settingsDiscardContext?: { before: Record<string, unknown>; restored?: Record<string, unknown> };
    private settingsDiscardPromise?: Promise<void>;
    private settingsTab?: ManagerSettingTab;
    public configProtection?: ProtectedConfigSession;
    private syncWarningModal?: SyncWarningModal;
    private configConflictModal?: ConfigConflictModal;
    private configBundleModal?: ConfigBundleModal;
    private localSettingsModal?: LocalSettingsModal;
    private readonly settingsEditors = new Set<object>();
    private settingsEditorEpoch = 0;
    private noteTip!: NoteTipFeature;
    public settings!: ManagerSettings;
    public devices!: DeviceManager;
    public managerModal: ManagerModal | null = null;
    private releaseHighlightsModal?: ReleaseHighlightsModal;
    public ribbonModal: RibbonModal | null = null;
    public appPlugins!: ObsidianPluginRegistry;
    public appWorkspace!: Workspace;
    public translator!: Translator; 

    public agreement!: Agreement;
    public repoResolver!: RepoResolver;
    public systemRibbonManager?: SystemRibbonManager;
    private ribbonGroups = new RibbonGroups(this);
    public updateStatus: Record<string, UpdateStatus> = {};
    private officialStatsCache: { at: number; entries: Record<string, CommunityPluginStatsEntry> } | null = null;
    private updateProgressNotice: Notice | null = null;
    private updateProgressTask: BackgroundTaskHandle | null = null;


    // 拖拽隐藏功能相关状态
    private isRibbonDragging = false;
    private draggedRibbonItem: HTMLElement | null = null;
    private dragObserverCleanup: (() => void) | null = null;

    /** 卸载后禁止一切延迟回调再动 ribbon（避免在已卸载的插件上复活） */
    private isUnloaded = false;
    private initialization: Promise<void> | null = null;
    private manifestRefresh?: Promise<boolean>;
    private manifestRefreshTimer?: number;
    /** Background startup work must never execute inside onload, even on a hot reload. */
    private startupTimers = new Set<number>();
    /** 延迟启动倒计时提示（默认关闭） / Optional delayed-start countdown notice. */
    public delayWaitNotice?: DelayWaitNotice;

    /** 原生条目创建入口的原始引用（挂钩子用），卸载时原样还原 */
    private ribbonAddItemOriginal: LeftRibbonLike["addRibbonItemButton"] | null = null;
    /** 新条目注册后的补应用防抖句柄 */
    private ribbonItemApplyTimer: number | null = null;
    /** 启动后分批加载的补应用句柄 */
    private ribbonSettleTimers: number[] = [];

    // ==================== 延时启动队列（串行排空） ====================
    /** 待启动队列，按 earliestAt 升序 */
    private delayQueue: DelayQueueItem[] = [];
    private delayQueueRunning = false;
    /** 睡到 earliestAt 的句柄，卸载时清除 */
    private delaySleepTimer: number | null = null;
    /** 休眠的放行回调：cancelDelayQueue 用它 resolve，避免 await 永不返回 */
    private delaySleepResolve: (() => void) | null = null;
    /** 帧让出的兜底超时句柄 */
    private delayYieldTimer: number | null = null;
    /** 帧与计时器使用同一窗口，并在任一路径结束时取消 / Cancel the frame with its owning window. */
    private delayYieldFrame: number | null = null;
    /** 帧让出的放行回调，用途同 delaySleepResolve */
    private delayYieldResolve: (() => void) | null = null;
    /** 最近一次延时启动的结果汇总，供排查 */
    public lastDelayStartReport: DelayStartResult[] = [];

    public readonly overview = new OverviewState(this);
    public onDemand?: OnDemandRuntime;
    public projectPlugins?: ProjectPluginRuntime;

    public onload(): void {
        if (this.isUnloaded || this.initialization) return;
        this.initialization = this.initialize().catch(async error => {
            if (this.isUnloaded) return;
            this.reportError('Initialization failed', error);
            // 延迟模式把受管插件移出 community-plugins.json；BPM 起不来时必须恢复原生启用，
            // 否则面板/同步异常会让全部插件停在关闭状态。
            // Delay mode removes managed plugins from the startup list; restore native startup if BPM cannot initialize.
            const restored = await this.recoverNativeStartupAfterFailure();
            // 失败时释放已登记的组件与事件；A partial initialization must not leave runtime hooks behind.
            this.unload();
            new Notice(this.settings?.LANGUAGE?.startsWith('zh')
                ? `Better Manager 初始化失败，请查看调试日志。${restored ? '已临时恢复受影响插件的原生启动。' : ''}`
                : `Better Manager could not start. Enable debug logging for details.${restored ? ' Affected plugins were restored to native startup.' : ''}`, 12_000);
        });
    }

    /** 绑定预设失效时退回本机类型默认预设；Fall back to the type's default preset. */
    private boundOrDefaultPreset(): { plugins: Record<string, { enabled?: boolean } | undefined> } | null {
        if (!this.settings?.DEVICE_MANAGEMENT?.enabled || !this.devices) return null;
        try { return this.devices.boundPreset() ?? this.devices.defaultPreset(this.devices.type) ?? null; }
        catch (error) {
            this.reportError('Reading the device preset failed', error);
            return null;
        }
    }

    /** 初始化失败后的兜底：把延迟模式中“记录为启用”的插件交还 Obsidian。
     * Failure fallback: hand enabled delayed plugins back to Obsidian. */
    private async recoverNativeStartupAfterFailure(): Promise<boolean> {
        if (!this.settings?.DELAY || !featureEnabled(this.settings, 'plugins')) return false;
        const ids = new Set((this.settings.Plugins || []).filter(record => record.enabled).map(record => record.id));
        // 若预设尚未投影到记录（初始化早期失败），按绑定预设恢复。
        // If the preset was not projected yet, recover the bound preset's enabled plugins.
        const preset = this.boundOrDefaultPreset();
        for (const [id, state] of Object.entries(preset?.plugins || {})) if (state?.enabled) ids.add(id);
        return this.restoreNativePlugins([...ids]);
    }

    /** 把指定插件写回 Obsidian 原生启动列表；Write the given plugins back to native startup. */
    private async restoreNativePlugins(ids: string[]): Promise<boolean> {
        if (!this.appPlugins?.manifests) return false;
        let restored = false;
        for (const id of new Set(ids)) {
            if (!id || id === this.manifest.id) continue;
            const record = this.settings.Plugins?.find(item => item.id === id);
            if (record?.tags?.includes(BPM_IGNORE_TAG) || this.onDemand?.configured(id)) continue;
            const manifest = this.appPlugins.manifests[id];
            if (!manifest || (Platform.isMobileApp && manifest.isDesktopOnly)) continue;
            try {
                await this.appPlugins.enablePluginAndSave(id);
                restored = true;
            } catch (restoreError) {
                this.reportError(`Restoring native plugin failed: ${id}`, restoreError);
            }
        }
        return restored;
    }

    /** 延迟队列结束后仍一个受管插件都没起来时，恢复原生启动，避免全体离线。
     * Restore native startup when the delay queue settled with no managed plugin running. */
    private async ensureDelayedPluginsStarted(): Promise<boolean> {
        if (!this.settings.DELAY || this.delayQueueRunning || !featureEnabled(this.settings, 'plugins') || !this.appPlugins?.manifests) return false;
        const preset = this.boundOrDefaultPreset();
        const ids = new Set((this.settings.Plugins || []).filter(record => record.enabled).map(record => record.id));
        for (const [id, state] of Object.entries(preset?.plugins || {})) if (state?.enabled) ids.add(id);
        const expected = [...ids].filter(id => id !== this.manifest.id
            && !(this.settings.Plugins || []).find(record => record.id === id)?.tags?.includes(BPM_IGNORE_TAG)
            && !this.onDemand?.configured(id)
            && Boolean(this.appPlugins.manifests[id])
            && !(Platform.isMobileApp && this.appPlugins.manifests[id].isDesktopOnly));
        if (!expected.length || expected.some(id => this.appPlugins.plugins?.[id])) return false;
        this.reportError('No delayed plugin started; restoring native startup', new Error('Delay startup produced no running plugins'), true);
        return this.restoreNativePlugins(expected);
    }

    private async initialize(): Promise<void> {
        this.appPlugins = (this.app as ObsidianAppWithInternals).plugins;
        this.appWorkspace = this.app.workspace;

        await this.loadSettings();
        if (this.isUnloaded) { this.configProtection?.destroy(); return; }
        try { this.syncServiceDetected = await this.hasEnabledSyncService(); }
        catch (error) {
            this.syncServiceDetectionFailed = true;
            this.reportError('Checking enabled sync services failed', error);
        }
        if (!featureEnabled(this.settings, 'plugins')) this.settings.DELAY = false;
        let settingsDirty = false;
        const markSettingsDirty = () => {
            settingsDirty = true;
        };

        settingsDirty = await runMigrations(this, { save: false });
        if (this.isUnloaded) return;
        // 旧版 Ribbon 结构一次性转换（保留显隐/顺序），随后由统一的脏标记落盘。
        if (migrateLegacyRibbonSettings(this.settings)) markSettingsDirty();
        // 首次安装或未设置语言时，自动跟随 Obsidian 语言
        if (!this.settings.LANGUAGE_INITIALIZED || !this.settings.LANGUAGE) {
            this.settings.LANGUAGE = this.getAppLanguage();
            this.settings.LANGUAGE_INITIALIZED = true;
            markSettingsDirty();
        }
        // 初始化语言系统
        this.translator = new Translator(this);
        // 物化当前语言表：en / zh_cn 已常驻，其余语言在这里懒加载完成，
        // 后续 t() 才能直接命中；不 await 会让切换到 ru/ja/... 的用户先看到英文
        await this.translator.ensureLanguage(this.settings.LANGUAGE);
        if (this.isUnloaded) return;
        // 缓存被删除后重建只提示一次；Announce a rebuilt recovery cache once, after language is ready.
        if (this.configProtection?.localCacheRebuilt) new Notice(this.translator.t("配置_恢复缓存已重建"), 8000);
        let builtinTagsChanged = false;
        const tagCountBeforeBpmEnsure = this.settings.TAGS.length;
        ensureBpmTagExists(this);
        builtinTagsChanged = this.settings.TAGS.length !== tagCountBeforeBpmEnsure;

        // 确保 BPM Ignore 标签存在
        if (!this.settings.TAGS.some(t => t.id === BPM_IGNORE_TAG)) {
            this.settings.TAGS.push({
                id: BPM_IGNORE_TAG,
                name: this.translator.t("标签_BPM忽略_名称") || "BPM Ignored",
                color: "#6c757d" // 灰色
            });
            builtinTagsChanged = true;
        }
        if (!this.settings.TAGS.some(t => t.id === EONDR_PLUGIN_TAG_ID)) {
            this.settings.TAGS.push({
                id: EONDR_PLUGIN_TAG_ID,
                name: this.translator.t("标签_Eondr插件_名称") || "Eondr Plugin",
                color: "#B36BFF",
            });
            builtinTagsChanged = true;
        }
        const bpmRecordsChanged = this.ensureBpmTagAndRecords();
        const selfRecordChanged = this.ensureSelfPluginRecord({ save: false });
        if (this.normalizeBuiltinTagNames() || builtinTagsChanged || bpmRecordsChanged || selfRecordChanged) markSettingsDirty();

        this.repoResolver = new RepoResolver(this);
        // 用户数据与缓存目录随插件启动建好；Create data/ and cache/ up front.
        void pluginStorage(this).ensureAreas().catch(error => {
            this.reportError("ensure storage folders failed", error);
        });

        // 先投影本机预设，再构造延迟队列；Select the device preset before queuing plugins.
        this.synchronizePlugins(Object.values(this.appPlugins.manifests), { save: false });
        this.onDemand = new OnDemandRuntime(this);
        this.projectPlugins = new ProjectPluginRuntime(this);
        this.projectPlugins.initialize();
        // 按需加载是附加能力；它失败不能拖垮延迟启动/BPM 本体。
        // On-demand is additive; its failure must never block delay startup or BPM itself.
        try { await this.onDemand.initialize(); }
        catch (error) {
            this.reportError('On-demand initialization failed', error, true);
            try { this.onDemand.dispose(); } catch { /* cleanup is best effort */ }
            this.onDemand = undefined;
        }
        if (this.isUnloaded) { this.onDemand?.dispose(); return; }
        this.devices = new DeviceManager(this);
        // 设备管理失败仍允许延迟队列兜底启动插件；A device failure must not leave delay startup dead.
        try { await this.devices.initialize(); }
        catch (error) { this.reportError('Device management initialization failed', error, true); }
        if (this.isUnloaded) { this.devices.dispose(); return; }
        this.startPluginManifestWatch();
        markSettingsDirty();

        // 一次性清理旧版本留下的 inline 覆盖（旧机制在元素上写 display/order，
        // 在线升级后若不剥掉会与 Obsidian 原生状态互相打架）
        this.clearLegacyRibbonOverrides();

        // 初始化侧边栏图标
        const ribbonEl = this.addRibbonIcon('folder-cog', this.translator.t('通用_管理器_文本'), () => {
            void this.openManagerModal().catch(error => this.reportError('Opening the manager failed', error, true));
        });
        // 悬停备注 Tooltip：悬停图标速览插件备注，右键可自定义
        this.noteTip = new NoteTipFeature(this, ribbonEl);
        this.noteTip.start();
        // 初始化设置界面
        this.settingsTab = new ManagerSettingTab(this.app, this);
        this.addSettingTab(this.settingsTab);
        const pluginsChanged = this.settings.DELAY
            ? this.enableDelay({ save: false })
            : this.disableDelay({ save: false });
        if (pluginsChanged) markSettingsDirty();
        Commands(this.app, this);
        this.addCommand({
            id: 'sync-exclusion-guide',
            name: protectionText(this, 'syncGuideOpen'),
            callback: () => this.showSyncSetupGuide(),
        });

        // 全新安装（本机确认 data.json 从未建立）且没有同步服务等待文件时，立即创建配置文件；
        // 同步库中的缺失可能只是尚未送达，自动写入会覆盖其他设备的配置，必须交由显式保存。
        // 已建立过的文件也从不自动重建，缺失或为空时由用户在处理窗口确认。
        // A genuine first install with no sync service creates data.json immediately. A missing
        // file on a synced vault, or any established file, is never recreated automatically.
        if (this.localSettingsFresh && this.localSettingsMissing
            && !this.syncServiceDetected && !this.syncServiceDetectionFailed) {
            await this.createLocalSettingsFile();
            if (this.isUnloaded) return;
        }

        if (settingsDirty) {
            // 迁移/登记只落共享设置，不触碰设备预设；Startup migrations must not capture device state.
            await this.saveSettings({ captureDevice: false, automatic: true });
            if (this.isUnloaded) return;
        }

        this.agreement = new Agreement(this);
        // Keep network activity and source installation out of the Windows cold-start I/O burst.
        this.app.workspace.onLayoutReady(() => {
            this.scheduleStartupTask("configuration protection", async () => {
                this.refreshConfigConflict();
                // 已保留两个版本时直接打开解决窗口；同步提醒不应盖在冲突之上。
                // Open the existing conflict directly; the sync warning must not cover it.
                if (this.configProtection?.protection.paused) { this.openConfigConflict(); return; }
                // 配置文件缺失（未自动创建）时立即给出处理窗口，避免新手只看到“未保存”。
                // Surface a missing configuration to the user instead of leaving only “unsaved”.
                if (!this.configProtection && this.localSettingsMissing) { this.openLocalSettingsModal(); return; }
                await this.showSyncWarning();
            }, 200);
            this.scheduleStartupTask("release highlights", () => this.showReleaseHighlights(), 500);
            this.scheduleStartupTask("plugin updates", () => this.startupCheckForUpdates(), 3000);
            this.scheduleStartupTask("source maintenance", () => this.startupMaintainBetaSources(), 3000);
        });

        this.registerObsidianProtocolHandler("BPM-plugin-install", (params: ObsidianProtocolData) => {
            void this.agreement.parsePluginInstall(params).catch(error => this.reportError('Installing a plugin from a protocol link failed', error, true));
        });
        this.registerObsidianProtocolHandler("BPM-plugin-github", (params: ObsidianProtocolData) => {
            void this.agreement.parsePluginGithub(params).catch(error => this.reportError('Opening a plugin repository failed', error, true));
        });

        this.app.workspace.onLayoutReady(() => {
            if (this.isUnloaded) return;
            // Schedule only after the final awaited save: a hot reload may already have a layout.
            // Zero-delay enablePlugin calls must not run while BPM.onload is still awaiting I/O.
            this.scheduleStartupTask("delayed plugins", () => this.runDelayedStartup());
            this.startRibbonRuntimeFeatures();

            // 延迟加载的插件可能带来新图标，需要登记进 RIBBON_SETTINGS；
            // 显隐与顺序由 Obsidian 原生状态承载，这里只补登记，不再需要「重绘后重新打补丁」
            // 启动期 layout-change 会随延时插件分批到位而连续触发，走防抖合并
            this.registerEvent(this.app.workspace.on("layout-change", () => {
                if (this.isRibbonManagerEnabled()) this.scheduleRibbonApply("layout-change");
            }));
        });
    }

    /** 启动期应用预设/按需状态，并保证延迟队列一定尝试排空。
     * Apply presets and on-demand state, then always attempt the delay queue. */
    private async runDelayedStartup(): Promise<void> {
        // 只在延迟启动且用户开启提示时显示；默认关闭。提示失败不能阻断启动。
        if (this.settings.DELAY) {
            try {
                const base = this.delayWaitSeconds();
                if (base > 0) this.showDelayWaitNotice(base + this.delayWaitExtraSeconds(), this.delayWaitMessageInfo(), this.delayWaitTemplate());
            } catch (error) {
                this.reportError('Showing the delay countdown failed', error);
            }
        }
        let startupError: unknown;
        try {
            if (this.settings.DEVICE_MANAGEMENT?.enabled) {
                // 启动只应用，不把当前运行态回写预设；Opening BPM must not rewrite presets or data.json.
                await this.devices.apply({ refreshViews: false, persist: false });
            } else {
                for (const record of this.settings.Plugins) {
                    if (!this.onDemand?.configured(record.id)) continue;
                    // 单个按需插件失败不能阻止其余插件与延迟队列启动。
                    // One on-demand failure must not block the remaining plugins or the delay queue.
                    try { await this.onDemand.apply(record.id, record.enabled); }
                    catch (error) { this.reportError(`On-demand startup failed: ${record.id}`, error); }
                }
            }
        } catch (error) {
            startupError = error;
            this.reportError('Device preset startup failed', error, true);
        } finally {
            // 设备预设或按需步骤失败时，仍要有一次延迟队列兜底；
            // 延迟模式会把受管插件移出 community-plugins.json，队列不跑就会全体离线。
            // Keep a fallback drain: delay mode removes managed plugins from the startup list.
            if (this.settings.DELAY && !this.delayQueueRunning) {
                try {
                    this.lastDelayStartReport = [];
                    this.delayQueue = this.buildDelayQueue(Date.now()).filter(item => !this.appPlugins.plugins?.[item.id]);
                    await this.drainDelayQueue();
                } catch (error) {
                    startupError ??= error;
                    this.reportError('Fallback delayed startup failed', error, true);
                }
            }
            // 延迟队列结束但一个受管插件都没起来时，恢复原生启动。
            // Restore native startup if the delay queue settled with nothing running.
            let recovered = false;
            try { recovered = await this.ensureDelayedPluginsStarted(); }
            catch (error) { this.reportError('Native startup recovery failed', error, true); }
            // 自检会重写 community-plugins.json；只有启动流程正常结束且没有失败项时才允许接管。
            // The self check rewrites community-plugins.json; only run it after a clean startup.
            if (!recovered && this.settings.DELAY && !this.delayQueueRunning && !startupError && !this.lastDelayStartReport.some(item => !item.ok)) {
                try { await performSelfCheck(this); }
                catch (error) { this.reportError('Startup self check failed', error); }
            }
            this.delayWaitNotice?.stop();
        }
        if (startupError) throw errorObject(startupError);
    }

    /** A macrotask is required: onLayoutReady runs inline when the layout is already ready. */
    private scheduleStartupTask(name: string, task: () => void | Promise<unknown>, delay = 0): void {
        if (this.isUnloaded) return;
        const handle = window.setTimeout(() => {
            this.startupTimers.delete(handle);
            if (this.isUnloaded) return;
            // Promise.resolve().then also catches synchronous exceptions in the task.
            void Promise.resolve().then(() => { if (!this.isUnloaded) return task(); }).catch(error => {
                this.reportError(`Startup task failed: ${name}`, error, true);
            });
        }, delay);
        this.startupTimers.add(handle);
    }

    /** 必要诊断统一受开关控制 / Keep diagnostic output behind the debug setting. */
    public reportError(context: string, error: unknown, notify = false): void {
        if (this.settings?.DEBUG) console.error(`[BPM] ${context}`, error);
        if (notify && !this.isUnloaded) new Notice(errorMessage(error), 10_000);
    }

    public onunload(): void {
        // 卸载后一切延迟回调必须停手，否则会在已卸载的插件上继续操作 ribbon
        this.isUnloaded = true;
        this.configProtection?.destroy();
        this.syncWarningModal?.close();
        this.configConflictModal?.close();
        this.configBundleModal?.close();
        this.localSettingsModal?.close();
        this.pluginIcons.dispose();
        this.updates.dispose();
        this.managerModal?.close();
        this.ribbonModal?.close();
        this.settingsTab?.hide();
        this.releaseHighlightsModal?.close();
        this.releaseHighlightsModal = undefined;
        this.delayWaitNotice?.stop();
        this.onDemand?.dispose();
        this.devices?.dispose();
        // 卸载前恢复本机预设视图，避免其他预设的投影值留在内存。
        void this.devices?.flushProjection().catch(error => this.reportError('Restoring the device projection during unload failed', error));
        this.startupTimers.forEach(handle => window.clearTimeout(handle));
        this.startupTimers.clear();
        // 打断延时启动队列：清掉休眠/让出句柄，让排空循环立即退出
        this.cancelDelayQueue();
        this.stopRibbonRuntimeFeatures();

        // 注意：卸载时【绝不】改动插件的启用状态。
        // 卸载无法区分「App 退出 / 插件重载 / 用户停用 BPM」三种情形，
        // 而「把延迟插件交回 Obsidian 托管」本质上等同于把延时开关关掉：
        // 它会把全部延迟插件写进 community-plugins.json（enablePluginAndSave 会落盘），
        // 于是每次重载 BPM 都会改写用户配置、让 Obsidian 直接启动这些插件，
        // 延时启动随之失效，并被 BPM 自检报成「非 BPM 管理的插件」。
        // 交接只在用户显式关闭延时开关时进行（见 disableDelaysForAllPlugins 的调用点）。
    }

    private setupDragToHideObserver() {
        if (!this.isRibbonManagerEnabled() || this.dragObserverCleanup) return;

        const doc = activeDocument;
        const handlePointerDown = (e: PointerEvent) => {
            if (!this.isRibbonManagerEnabled()) return;
            const target = e.target as Node | null;
            const item = target?.instanceOf(doc.defaultView?.HTMLElement ?? HTMLElement)
                ? target.closest<HTMLElement>('.side-dock-ribbon-action') : null;
            if (item) {
                this.isRibbonDragging = true;
                this.draggedRibbonItem = item;
            }
        };

        const handlePointerUp = (e: PointerEvent) => {
            void this.handleRibbonPointerUp(e).catch(error => this.reportError('Hiding a dragged Ribbon item failed', error));
        };

        // 使用 capture 捕获事件，确保不被 Obsidian 内部拦截
        doc.addEventListener('pointerdown', handlePointerDown, true);
        doc.addEventListener('pointerup', handlePointerUp, true);

        this.dragObserverCleanup = () => {
            doc.removeEventListener('pointerdown', handlePointerDown, true);
            doc.removeEventListener('pointerup', handlePointerUp, true);
        };
    }

    /**
     * 一次性清理旧版本留下的 inline 覆盖
     * 旧机制把 display / order 写在元素 style 上并留 data-bpm-* 标记；
     * 新机制改用 Obsidian 原生状态承载，这些残留必须剥掉，否则两边互相打架
     */
    private clearLegacyRibbonOverrides() {
        activeDocument
            .querySelectorAll<HTMLElement>('[data-bpm-ribbon-managed], [data-bpm-menu-managed]')
            .forEach((element) => {
                const originalDisplay = element.getAttribute("data-bpm-original-display");
                const originalOrder = element.getAttribute("data-bpm-original-order");

                element.setCssStyles({ display: originalDisplay ?? '', order: originalOrder ?? '' });

                element.removeAttribute("data-bpm-ribbon-managed");
                element.removeAttribute("data-bpm-menu-managed");
                element.removeAttribute("data-bpm-original-display");
                element.removeAttribute("data-bpm-original-order");
            });
    }

    /** 取左ribbon 的原生对象（显隐与顺序的唯一载体） */
    private getLeftRibbon(): LeftRibbonLike | undefined {
        return (this.app.workspace as WorkspaceWithRibbon).leftRibbon;
    }

    /**
     * 应用 Ribbon 设置（唯一入口）
     *
     * 机制：把设置写进 Obsidian 原生状态 —— `items[].hidden` 与 `items` 顺序，
     * 再交给 `leftRibbon.onChange()` 重绘与持久化。原生状态由 Obsidian 自己维护，
     * 插件开关、界面重绘都不需要 BPM 重新打补丁，因此不再需要 DOM 观察器与自愈重试。
     *
     * 顺序权威属于 BPM 面板：在侧边栏直接用 Obsidian 原生拖拽排序，会被下一次应用覆盖。
     *
     * @param options.notify 为真时弹出结果提示（命令面板路径使用）
     */
    public applyRibbonSettings(options: { notify?: boolean } = {}): void {
        if (this.isUnloaded) return;
        // 正在编辑其他设备的投影时，不能把它的 Ribbon 推到本机运行时。
        if (this.devices?.isProjectingForeign()) return;
        if (!this.isRibbonManagerEnabled()) return;

        try {
            const ribbon = this.getLeftRibbon();
            if (!ribbon || !Array.isArray(ribbon.items) || typeof ribbon.onChange !== "function") {
                // 原生接口缺失（Obsidian 大版本变更）时降级为只读，绝不猜测 DOM
                this.reportError('Ribbon settings were not applied', new Error('The native leftRibbon API is unavailable'));
                if (options.notify) new Notice(this.translator.t("Ribbon_原生接口不可用"));
                return;
            }

            this.cleanRibbonItems();
            this.syncRibbonGroupItems();
            this.ribbonGroups.sync(ribbon);

            const items = (ribbon.items || []).filter((item): item is RibbonNativeItem => Boolean(item));
            const ordinaryItems = items.filter(item => !this.ribbonGroups.isGroupItem(item));
            const saved = this.settings.RIBBON_SETTINGS || (this.settings.RIBBON_SETTINGS = []);

            if (items.length === 0) return;

            this.ensureSystemRibbonManager();
            const resolutions = this.systemRibbonManager?.resolve(saved, ordinaryItems) || [];

            // 1. 登记 BPM 尚未见过的新图标；同步已登记条目漂移掉的标识字段
            let settingsDirty = false;
            let nextOrder = this.nextRibbonOrder(saved);
            resolutions.forEach((resolution) => {
                if (!resolution.setting) {
                    const setting = this.buildRibbonSetting(resolution.item, nextOrder++, resolution.sequence);
                    saved.push(setting);
                    resolution.setting = setting;
                    settingsDirty = true;
                } else if (resolution.identityDrifted) {
                    this.syncRibbonSettingIdentity(resolution.setting, resolution.item);
                    settingsDirty = true;
                }
            });
            if (settingsDirty) void this.saveSettings({ captureDevice: false, automatic: true })
                .catch(error => this.reportError('Retaining newly discovered Ribbon settings failed', error, true));

            // 2. 写原生状态：BPM 权威，覆盖原生显隐与顺序
            let ribbonChanged = false;
            const groupEntries = items.filter(item => this.ribbonGroups.isGroupItem(item)).map(item => {
                const groupId = this.ribbonGroups.groupIdForItem(item);
                const setting = groupId
                    ? saved.find(entry => entry.bpmUniqueId === `${RIBBON_GROUP_ITEM_PREFIX}${groupId}`)
                    : undefined;
                return { item, setting };
            });
            groupEntries.forEach(({ item, setting }) => {
                const hidden = setting?.visible === false;
                if (item.hidden !== hidden) { item.hidden = hidden; ribbonChanged = true; }
            });
            resolutions.forEach((resolution) => {
                const setting = resolution.setting;
                if (!setting) return;
                const hidden = setting.visible === false || Boolean(this.ribbonGroups.groupOf(setting.bpmUniqueId));
                if (resolution.item.hidden !== hidden) {
                    resolution.item.hidden = hidden;
                    ribbonChanged = true;
                }
            });

            // 分组入口项也按自己的 order 参与排序，而不是永远追加在末尾。
            const ordered = [
                ...resolutions.map((resolution) => ({ item: resolution.item, order: this.ribbonOrderOf(resolution.setting) })),
                ...groupEntries.map(({ item, setting }) => ({ item, order: this.ribbonOrderOf(setting) })),
            ].sort((a, b) => a.order - b.order).map((entry) => entry.item);

            if (!this.sameRibbonOrder(items, ordered)) {
                // 原地改写数组，保持 Obsidian 持有的引用不变（onChange 读的就是它）
                ribbon.items?.splice(0, ribbon.items.length, ...ordered);
                ribbonChanged = true;
            }

            // 3. 只在确有变化时重绘；持久化走唯一路径 persistRibbonConfigFile，
            //    不调用 onChange(true)，避免与 Obsidian 自身的布局保存形成两个写入者
            if (ribbonChanged) ribbon.onChange(false);
            void this.persistRibbonConfigFile();

            if (options.notify) {
                new Notice(
                    this.translator.t("command_notice_ribbon_settings_applied", { count: saved.length })
                );
            }
        } catch (error) {
            this.reportError('Applying Ribbon settings failed', error);
            if (options.notify) new Notice(errorMessage(error));
        }
    }

    /**
     * 兼容别名：显隐与顺序的应用统一走 applyRibbonSettings
     * 保留该名字以免改动既有调用点
     */
    public updateRibbonStyles() {
        this.applyRibbonSettings();
    }

    // ==================== 新条目的补应用与持久化 ====================

    /**
     * 挂上「条目创建」钩子：任何 ribbon 图标被注册之后重新应用一次设置
     *
     * 为什么必须挂在这里：新条目出生时 `hidden` 默认 false，而 Obsidian 只在启动时
     * 按配置 `load()` 一次，此后整个会话都不会再复述配置（实测 11 秒内 load/onChange 均 0 次）。
     * 因此唯一可靠的时机就是「条目刚被创建」这一刻 —— 无论它由谁触发
     * （BPM 的延时启动、Obsidian 自带的插件开关、别的插件动态注册）。
     *
     * 这也是替代已删除的 DOM 观察器的结构性钩子：它只在条目创建时触发，
     * 不随容器重建而失效，也不会被无关的 DOM 变动刷屏。
     */
    private installRibbonItemHook(): void {
        const ribbon = this.getLeftRibbon();
        if (!ribbon || typeof ribbon.addRibbonItemButton !== "function") return;
        if (this.ribbonAddItemOriginal) return;

        const original = ribbon.addRibbonItemButton;
        const invoke = original.bind(ribbon);
        this.ribbonAddItemOriginal = original;
        ribbon.addRibbonItemButton = (...args: Parameters<NonNullable<LeftRibbonLike["addRibbonItemButton"]>>) => {
            const result = invoke(...args);
            this.scheduleRibbonApplyAfterItemAdded();
            return result;
        };
    }

    /** 还原原生创建入口（卸载/关闭接管时） */
    private removeRibbonItemHook(): void {
        const ribbon = this.getLeftRibbon();
        if (ribbon && this.ribbonAddItemOriginal) {
            ribbon.addRibbonItemButton = this.ribbonAddItemOriginal;
        }
        this.ribbonAddItemOriginal = null;
    }

    /**
     * 补应用防抖（共用模板 / shared debounced apply）
     *
     * 启动期会有多条路径在短时间内反复要求应用 ribbon 设置：
     * - 每个延时插件 `enablePlugin()` 完成后各一次（实测 41 次）
     * - `layout-change` 事件（延时插件分批到位时连续触发）
     * - `addRibbonItemButton` 条目创建钩子（几十个图标连续注册）
     *
     * 每次 `applyRibbonSettings()` 末尾都会走 `persistRibbonConfigFile()`
     * （读 + 解析 + 比较 workspace.json），启动期直接连发等于把磁盘 I/O
     * 和 ribbon 重绘叠在「几十 MB 插件 JS 正在求值」的同一时间窗里。
     *
     * 这里把三处爆发统一收口到一个 200ms 防抖器：200ms 既够合并连发，
     * 也留出插件在 addRibbonIcon 之后继续改标题/图标的余量。
     * 用户显式动作（命令面板、面板按钮、拖拽隐藏）仍走同步的 applyRibbonSettings()。
     *
     */
    private scheduleRibbonApply(_reason: string): void {
        if (this.isUnloaded) return;
        if (this.ribbonItemApplyTimer !== null) window.clearTimeout(this.ribbonItemApplyTimer);
        this.ribbonItemApplyTimer = window.setTimeout(() => {
            this.ribbonItemApplyTimer = null;
            this.applyRibbonSettings();
        }, RIBBON_APPLY_DEBOUNCE_MS);
    }

    /** 条目创建后的补应用：与其它爆发路径共用同一防抖器 */
    private scheduleRibbonApplyAfterItemAdded(): void {
        this.scheduleRibbonApply("item-added");
    }

    /**
     * 启动后的几次兜底应用：延时启动的插件分批到位，且钩子万一在新版本里失效时
     * 仍能收敛。次数固定、自动结束，不做常驻轮询。
     */
    private scheduleStartupSettleApplies(): void {
        [3000, 8000, 15000].forEach((delay) => {
            const handle = window.setTimeout(() => {
                this.ribbonSettleTimers = this.ribbonSettleTimers.filter((item) => item !== handle);
                if (this.isUnloaded) return;
                this.applyRibbonSettings();
            }, delay);
            this.ribbonSettleTimers.push(handle);
        });
    }

    /**
     * 把当前 ribbon 状态直写进 Obsidian 的配置文件（只改 left-ribbon 段）
     *
     * 为什么要直写：原生持久化依赖 `requestSaveLayout()` 的防抖与退出时机，
     * 一旦那次写入没落地，下次启动 Obsidian 会按过期的 `hiddenItems` 复述一遍，
     * 于是「启动后设置不生效」。直写让我们期望的状态成为磁盘上的事实，
     * 启动时由 Obsidian 自己的 `load()` 应用。
     *
     * 安全约束：重新读盘后再写、只替换 left-ribbon 一个键、与现有内容一致时完全不写
     * （避免整文件 diff 与 git 噪声）；按平台选 workspace(-mobile).json。
     */
    private async persistRibbonConfigFile(): Promise<void> {
        if (this.isUnloaded) return;
        const ribbon = this.getLeftRibbon();
        if (!ribbon || typeof ribbon.serialize !== "function") return;

        const configPath = `${this.app.vault.configDir}/${Platform.isMobile ? "workspace-mobile.json" : "workspace.json"}`;
        try {
            const adapter = this.app.vault.adapter;
            if (!(await adapter.exists(configPath))) return;

            const desired = ribbon.serialize();
            const raw = await adapter.read(configPath);
            const parsed: unknown = JSON.parse(raw);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid Ribbon workspace configuration');
            if (JSON.stringify(Reflect.get(parsed, "left-ribbon")) === JSON.stringify(desired)) return;

            Reflect.set(parsed, "left-ribbon", desired);
            await adapter.write(configPath, JSON.stringify(parsed, null, 2));
        } catch (error) {
            this.reportError('Persisting Ribbon configuration failed', error);
        }
    }

    /** 每个分组在 RIBBON_SETTINGS 中保留一条可排序的入口项。 */
    public syncRibbonGroupItems(): void {
        const groups = this.settings.RIBBON_GROUPS || [];
        const saved = this.settings.RIBBON_SETTINGS || (this.settings.RIBBON_SETTINGS = []);
        const wanted = new Set(groups.map(group => `${RIBBON_GROUP_ITEM_PREFIX}${group.id}`));
        for (let index = saved.length - 1; index >= 0; index -= 1) {
            if (saved[index].bpmUniqueId.startsWith(RIBBON_GROUP_ITEM_PREFIX) && !wanted.has(saved[index].bpmUniqueId)) {
                saved.splice(index, 1);
            }
        }
        for (const group of groups) {
            const id = `${RIBBON_GROUP_ITEM_PREFIX}${group.id}`;
            const existing = saved.find(item => item.bpmUniqueId === id);
            if (existing) {
                existing.name = group.name;
                existing.icon = group.icon;
                continue;
            }
            const memberOrders = group.members
                .map(member => saved.find(item => item.bpmUniqueId === member)?.order)
                .filter((order): order is number => typeof order === "number" && Number.isFinite(order));
            saved.push({ bpmUniqueId: id, name: group.name, icon: group.icon, visible: true,
                order: memberOrders.length ? Math.min(...memberOrders) : this.nextRibbonOrder(saved), ribbonIdMap: {} });
        }
    }

    /** 配置项的排序键：非法 order 视为末尾（与旧机制 order=9999 的语义一致） */
    private ribbonOrderOf(setting?: RibbonItem): number {
        const order = setting?.order;
        return typeof order === 'number' && Number.isFinite(order) ? order : Number.MAX_SAFE_INTEGER;
    }

    /** 下一个可用的顺序号（新项排在末尾） */
    private nextRibbonOrder(saved: RibbonItem[]): number {
        return saved.reduce(
            (max, item) => (item && Number.isFinite(item.order) ? Math.max(max, item.order) : max),
            -1
        ) + 1;
    }

    /** 两个内存项数组的顺序是否完全一致 */
    private sameRibbonOrder(a: RibbonNativeItem[], b: RibbonNativeItem[]): boolean {
        if (a.length !== b.length) return false;
        return a.every((item, index) => item === b[index]);
    }

    /**
     * 同步已保存条目的标识字段（只动 name / ribbonIdMap，绝不动 visible / order）
     * 标识字段是后续匹配的依据：插件改了标题或换了内存项 id 后，靠它重新对上
     */
    private syncRibbonSettingIdentity(setting: RibbonItem, item: RibbonNativeItem) {
        if (item.title && setting.name !== item.title) {
            setting.name = item.title;
        }
        if (!item.id) return;

        const ribbonIdMap = setting.ribbonIdMap || (setting.ribbonIdMap = {});
        const alreadyRecorded = Object.values(ribbonIdMap).includes(item.id);
        if (alreadyRecorded) return;

        // 语言键只影响「切语言后能否回填」，记录过就不必重复写
        if (this.usesChineseRibbonIdMap()) ribbonIdMap.zh = item.id;
        else ribbonIdMap.en = item.id;
    }

    /**
     * 由内存项构造配置项（新登记的项默认显示、排在末尾）
     * @param order 分配给该项的顺序
     * @param sequence 同一插件内的出现序号，用于生成候选身份
     * @param previous 已保存的旧项，存在时保留用户的 visible / order
     */
    private buildRibbonSetting(
        item: RibbonNativeItem,
        order: number,
        sequence = 1,
        previous?: RibbonItem
    ): RibbonItem {
        const ribbonIdMap: RibbonItem["ribbonIdMap"] = {};
        if (this.usesChineseRibbonIdMap()) {
            ribbonIdMap.zh = item.id;
        } else {
            ribbonIdMap.en = item.id;
        }

        const pluginId = SystemRibbonManager.pluginIdOf(item.id);
        const taken = new Set((this.settings.RIBBON_SETTINGS || []).map((entry) => entry?.bpmUniqueId));
        const bpmUniqueId = previous?.bpmUniqueId || this.uniqueRibbonId(pluginId, sequence, taken);

        return {
            bpmUniqueId,
            name: item.title || previous?.name || "",
            icon: item.icon || previous?.icon || "help-circle",
            visible: previous ? previous.visible : true,
            order: previous ? previous.order : order,
            ribbonIdMap
        };
    }

    /**
     * 生成不冲突的身份：首选「插件id」或「插件id#序号」，被占用则顺延
     * 冲突时顺延而不是覆盖，避免两个图标共用同一身份
     */
    private uniqueRibbonId(pluginId: string, sequence: number, taken: Set<string | undefined>): string {
        const preferred = SystemRibbonManager.candidateId(pluginId, sequence);
        if (preferred && !taken.has(preferred)) return preferred;

        for (let index = Math.max(sequence, 2); index < 1000; index++) {
            const candidate = pluginId ? `${pluginId}#${index}` : "";
            if (candidate && !taken.has(candidate)) return candidate;
        }
        return preferred || `ribbon-${Date.now()}`;
    }

    /**
     * ribbonIdMap 的写入分支：沿用既有约定（按 Obsidian 语言判断）
     */
    private usesChineseRibbonIdMap(): boolean {
        return this.getAppLanguage().startsWith('zh');
    }

    private async handleRibbonPointerUp(e: PointerEvent) {
            if (!this.isRibbonManagerEnabled()) {
                this.isRibbonDragging = false;
                this.draggedRibbonItem = null;
                return;
            }
            if (!this.isRibbonDragging || !this.draggedRibbonItem) {
                this.isRibbonDragging = false;
                this.draggedRibbonItem = null;
                return;
            }

            // 获取 Ribbon 容器位置
            const container = activeDocument.querySelector('.side-dock-actions');
            if (container) {
                const rect = container.getBoundingClientRect();
                // 允许一定的误差范围（缓冲区的宽度/高度），可以设大一点，比如 50px
                const buffer = 50;

                // 判断是否明显拖到了外部
                // 只要鼠标松开的位置超出了 Ribbon 容器的范围，就视为删除
                const isOutside = (
                    e.clientX > rect.right + buffer ||
                    e.clientX < rect.left - buffer || // 左侧通常不可能，除非浮动
                    e.clientY < rect.top - buffer ||  // 向上拖出
                    e.clientY > rect.bottom + buffer  // 向下拖出 (Settings 区域通常接着 Actions，所以向下拖可能还在侧边栏内，这里需要 careful)
                );

                // 如果向下拖到了 Settings 按钮上，可能会误判。
                // 最好是检测是否拖到了 编辑器区域 (main-content).
                // 简单点: x > rect.right + buffer 实际上是最常见的“拖出”行为。

                if (isOutside) {
                    const label = this.draggedRibbonItem.getAttribute('aria-label');
                    if (label) {
                        await this.hideRibbonItemByLabel(label);
                    }
                }
            }

            this.isRibbonDragging = false;
            this.draggedRibbonItem = null;
    }

    /**
     * 拖拽隐藏：按标题找到对应设置并置为隐藏
     * 真正的显隐由 applyRibbonSettings 写入 Obsidian 原生状态
     */
    private async hideRibbonItemByLabel(label: string) {
        if (!this.isRibbonManagerEnabled()) return;

        const items = this.settings.RIBBON_SETTINGS;
        const targetItem = items.find(i => i.name === label); // name 通常就是 label
        if (!targetItem) return;

        targetItem.visible = false;

        await this.saveSettings();
        if (this.isUnloaded) return;
        this.applyRibbonSettings();

        // 如果 BPM 设置面板打开着，尝试刷新它
        this.reloadIfCurrentModal();

        new Notice(this.translator.t("Ribbon_已隐藏_通知", { name: label }));
    }

    public isRibbonManagerEnabled(): boolean {
        return featureEnabled(this.settings, 'ribbon') && this.settings?.RIBBON_MANAGER_ENABLED !== false;
    }

    private ensureSystemRibbonManager() {
        if (!this.systemRibbonManager) this.systemRibbonManager = new SystemRibbonManager(this.app, this);
    }

    private stopRibbonRuntimeFeatures() {
        if (this.dragObserverCleanup) {
            this.dragObserverCleanup();
            this.dragObserverCleanup = null;
        }
        this.isRibbonDragging = false;
        this.draggedRibbonItem = null;

        this.removeRibbonItemHook();
        if (this.ribbonItemApplyTimer !== null) {
            window.clearTimeout(this.ribbonItemApplyTimer);
            this.ribbonItemApplyTimer = null;
        }
        this.ribbonSettleTimers.forEach((handle) => window.clearTimeout(handle));
        this.ribbonSettleTimers = [];
    }

    private startRibbonRuntimeFeatures() {
        if (!this.isRibbonManagerEnabled()) {
            this.stopRibbonRuntimeFeatures();
            return;
        }

        this.applyRibbonSettings();
        // 新条目一出生就复述设置：这是「插件开关后设置不生效」的结构性解法
        this.installRibbonItemHook();
        // 延时启动的插件分批到位，补几次兜底（固定次数，自动结束）
        this.scheduleStartupSettleApplies();
        // 手机端与桌面端的 ribbon 都源自同一份原生 items，显隐与顺序由原生状态承载，
        // 不再需要按平台分别操作 DOM；仅「拖出即隐藏」这一手势在手机端不适用
        if (!Platform.isPhone) this.setupDragToHideObserver();
    }

    public async refreshRibbonManagerFeature(options: { refreshViews?: boolean } = {}) {
        if (this.isRibbonManagerEnabled()) {
            this.startRibbonRuntimeFeatures();
        } else {
            this.stopRibbonRuntimeFeatures();
            this.systemRibbonManager = undefined;
            // 关闭接管 = 停止写入。原生状态无法与用户自己的改动区分，故不做回滚；
            // 只剥掉旧机制可能残留在元素上的 inline 覆盖
            this.clearLegacyRibbonOverrides();
            if (options.refreshViews !== false) {
                try { this.ribbonModal?.close?.(); }
                catch (error) { this.reportError("Closing Ribbon view failed", error); }
                this.ribbonModal = null;
            }
        }

        if (options.refreshViews === false || !this.managerModal?.modalEl.isConnected) return;
        try { await this.managerModal.refreshRibbonFeatureAvailability(); }
        catch (error) { this.reportError("Refreshing Ribbon view failed", error); }
    }

    public localOnlySettings = false;

    public async setLocalOnlySettings(enabled: boolean): Promise<void> {
        const storage = this.localSettingsState ?? new LocalStateStore(this);
        this.localSettingsState = storage;
        this.localOnlySettings = enabled;
        storage.saveLocalStorage(LOCAL_ONLY_STORAGE_KEY, enabled ? 'on' : 'off');
        if (enabled) {
            const value = copySettingsRecord(this.devices?.persistedSettings() ?? this.settings);
            storage.saveLocalStorage(LOCAL_ONLY_SETTINGS_DATA_KEY, value);
            this.persistedSettingsJson = JSON.stringify(value);
            this.lastPublishedSettings = value;
            this.pendingSettingsSnapshot = undefined;
            this.localSettingsMissing = false;
            this.localSettingsFresh = false;
        } else {
            await this.saveSettings({ captureDevice: false });
        }
    }

    public async loadSettings() {
        const storage = new LocalStateStore(this);
        this.localSettingsState = storage;
        const storedLocalOnly = storage.loadLocalStorage(LOCAL_ONLY_STORAGE_KEY);
        this.localOnlySettings = storedLocalOnly === 'on' || storedLocalOnly === true;
        if (this.localOnlySettings) {
            this.configProtection = undefined;
            this.protectionPreference = false;
            this.localSettingsMissing = false;
            this.localSettingsFresh = false;
            let localRaw: unknown = storage.loadLocalStorage(LOCAL_ONLY_SETTINGS_DATA_KEY);
            if (!localRaw || typeof localRaw !== 'object' || Array.isArray(localRaw)) {
                localRaw = await this.loadData();
            }
            this.settings = this.normalizeSettings(localRaw) as unknown as ManagerSettings;
            this.pendingSettingsSnapshot = undefined;
            this.lastPublishedSettings = copySettingsRecord(this.settings);
            this.persistedSettingsJson = JSON.stringify(this.lastPublishedSettings);
            storage.saveLocalStorage(LOCAL_ONLY_SETTINGS_DATA_KEY, this.lastPublishedSettings);
            return;
        }
        const raw: unknown = await this.loadData();
        // 同步保护是设备本地选择；旧版本写在 data.json 里的值只用于一次性迁移。
        // Sync protection is a device-local choice; a legacy data.json value only seeds the migration.
        let hasCache = false;
        try {
            const adapter = this.app?.vault?.adapter;
            hasCache = Boolean(adapter && await adapter.exists(normalizePath(`${this.app.vault.configDir}/plugins/${this.manifest.id}/.bpm`)));
        } catch (error) { this.reportError('Checking the recovery cache failed', error); }
        // Obsidian 的本地存储不保留布尔 false（读回 null），因此用 on/off 字符串保存开关。
        // Obsidian local storage loses boolean false (reads back null); persist on/off strings instead.
        const storedMode = storage.loadLocalStorage(CONFIG_MODE_STORAGE_KEY);
        const localChoice = typeof storedMode === 'boolean' ? storedMode
            : storedMode === 'on' ? true : storedMode === 'off' ? false : undefined;
        const protectedMode = resolveConfigSyncProtection(raw, localChoice, hasCache);
        this.protectionPreference = protectedMode;
        storage.saveLocalStorage(CONFIG_MODE_STORAGE_KEY, protectedMode ? 'on' : 'off');
        if (!protectedMode) {
            this.configProtection = undefined;
            const adapter = this.app?.vault?.adapter;
            let fileExists: boolean | undefined;
            if (adapter && typeof adapter.exists === 'function') {
                try { fileExists = await adapter.exists(this.localDataPath()); }
                catch (error) { this.reportError('Checking the local settings file failed', error); }
            }
            const established = storage.loadLocalStorage(CONFIG_LOCAL_ESTABLISHED_STORAGE_KEY);
            const knownEstablished = established === true || established === 'yes'
                || raw !== null && raw !== undefined || fileExists === true;
            const canConfirmMissing = fileExists === false;
            // 文件缺失，或存在但没有可用记录（空文件、空对象）时，都需要首次建立或由用户处理。
            const unusableRecord = fileExists === true && !this.hasLocalSettingsRecord(raw);
            this.localSettingsMissing = canConfirmMissing && (raw === null || raw === undefined) || unusableRecord;
            this.localSettingsFresh = !knownEstablished && this.localSettingsMissing;
            if (knownEstablished && established !== 'yes') storage.saveLocalStorage(CONFIG_LOCAL_ESTABLISHED_STORAGE_KEY, 'yes');
            this.settings = this.normalizeSettings(raw) as unknown as ManagerSettings;
            this.pendingSettingsSnapshot = undefined;
            this.persistedSettingsJson = JSON.stringify(this.settings);
            this.lastPublishedFingerprint = settingsFingerprint(this.settings);
            this.lastPublishedSettings = copySettingsRecord(this.settings);
            // 单机模式不再使用保护锚点；删除缓存的请求也是设备本地的。
            this.clearConfigProtectionAnchors();
            if (storage.loadLocalStorage(CONFIG_CLEANUP_STORAGE_KEY) === true) {
                // 删除失败时保留请求，下次启动重试；Keep the request when deletion fails so it retries.
                if (await this.removeConfigRecoveryCache()) storage.saveLocalStorage(CONFIG_CLEANUP_STORAGE_KEY, false);
            }
            return;
        }
        const savedOwner = storage.loadLocalStorage('bpm-settings-cache-owner');
        const owner = typeof savedOwner === 'string' && /^[a-z0-9-]{8,80}$/.test(savedOwner) ? savedOwner
            : window.crypto?.randomUUID?.() ?? `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
        if (savedOwner !== owner) storage.saveLocalStorage('bpm-settings-cache-owner', owner);
        this.configProtection = new ProtectedConfigSession(this, owner, value => this.normalizeSettings(value),
            () => { if (this.translator && !this.isUnloaded) this.refreshConfigConflict(); });
        this.settings = this.normalizeSettings(await this.configProtection.load()) as unknown as ManagerSettings;
        this.pendingSettingsSnapshot = undefined;
        this.persistedSettingsJson = JSON.stringify(this.settings);
        this.lastPublishedFingerprint = settingsFingerprint(this.settings);
    }

    /** 有效模式以运行中的会话为准；设置只决定下次启动。The live session decides the effective mode. */
    public get configSyncProtectionEnabled(): boolean { return this.configProtection !== undefined; }

    /** 本机保存的开关选择；The device-local preference used for the next start. */
    public get configSyncProtectionSetting(): boolean { return this.protectionPreference; }

    /** 设置与运行模式不一致时，需要重启；A switch that needs a restart to take effect. */
    public get configSyncProtectionPendingRestart(): boolean {
        return this.protectionPreference !== this.configSyncProtectionEnabled;
    }

    private readonly configEditClock = new ConfigEditClock();

    private normalizeSettings(value: unknown): Record<string, unknown> {
        if (value !== null && value !== undefined && (typeof value !== 'object' || Array.isArray(value))) throw new Error('Invalid BPM settings file');
        // Both defaults and external records must be detached; normalization never mutates its input.
        const settings = copySettingsRecord({ ...DEFAULT_SETTINGS, ...value });
        delete settings._bpmRevision;
        // 模式开关改为设备本地存储，写入 data.json 时清掉旧字段。
        // Mode switches live in device-local storage now; strip legacy fields from data.json.
        delete settings.CONFIG_SYNC_PROTECTION;
        delete settings.CONFIG_SYNC_CLEANUP_PENDING;
        // 残缺的同步快照不能把启动流程带崩；核心集合先回落到空数组。
        // A partial synced snapshot must not break startup; restore core collections first.
        for (const key of ['Plugins', 'GROUPS', 'TAGS', 'DELAYS', 'HIDES', 'PLUGIN_LAYOUT', 'BPM_INSTALLED']) {
            if (!Array.isArray(settings[key])) settings[key] = [];
        }
        return settings;
    }

    /** Preserve nested objects captured by controls when applying an explicitly saved selection. */
    private adoptSettings(value: object): void {
        const next = this.normalizeSettings(value) as unknown as ManagerSettings;
        // This is an accepted or three-way merged selection. Wall-clock timestamps cannot overrule it.
        const devices = this.settings.DEVICE_MANAGEMENT?.devices;
        if (next.DEVICE_MANAGEMENT) next.DEVICE_MANAGEMENT = { ...next.DEVICE_MANAGEMENT, devices: devices ?? [] };
        // Device management is required at runtime; a partial external file must not remove it.
        else if (this.settings.DEVICE_MANAGEMENT) next.DEVICE_MANAGEMENT = this.settings.DEVICE_MANAGEMENT;
        reconcileSettingsRecord(this.settings as unknown as Record<string, unknown>, next as unknown as Record<string, unknown>);
        const persisted = this.devices?.persistedSettings() ?? this.settings;
        this.persistedSettingsJson = JSON.stringify(persisted);
        // 接受合并结果为基线，但不写盘；外部同步回声不能触发下一次写入。
    }

    private queueSettingsOperation<T>(operation: () => Promise<T>): Promise<T> {
        const pending = this.settingsSaveQueue.then(operation);
        this.settingsSaveQueue = pending.then(() => undefined, () => undefined);
        return pending;
    }

    public refreshConfigConflict(): void {
        this.configConflictModal?.refresh();
        this.managerModal?.refreshConfigConflict?.();
        this.ribbonModal?.refreshConfigConflict?.();
        this.settingsTab?.refreshConfigConflict();
        this.refreshSettingsSaveState();
    }

    /** 共享配置在后台被自动采用后，同步内存与已打开的界面。
     * Apply a shared revision adopted without prompting and refresh open surfaces. */
    public onSharedConfigAdopted(): void {
        if (this.isUnloaded) return;
        const value = this.configProtection?.protection.current.value;
        if (value) {
            this.adoptSettings(value);
            this.devices?.reconcileAfterExplicitSave();
            this.persistedSettingsJson = JSON.stringify(this.devices?.persistedSettings() ?? this.settings);
            this.lastPublishedFingerprint = settingsFingerprint(this.settings);
            this.lastPublishedSettings = copySettingsRecord(this.settings);
        }
        void this.managerModal?.reloadShowData();
        if (this.settingsTab?.isVisible) this.settingsTab.renderSettings();
        this.refreshConfigConflict();
        this.refreshSettingsSaveState();
    }

    /** 筛选下拉跳转到对应设置分类；Open the matching settings category from a filter dropdown. */
    public openSettingsCategory(page: 'group' | 'tag' | 'delay'): void {
        this.settingsTab?.openFilterPage(page);
    }

    public openConfigConflict(): void {
        if (this.isUnloaded || !this.configProtection?.protection?.conflict) return;
        if (this.configConflictModal) {
            this.configConflictModal.refresh();
            this.configConflictModal?.focusContent();
            return;
        }
        const modal = new ConfigConflictModal(this, () => {
            if (this.configConflictModal === modal) this.configConflictModal = undefined;
        });
        this.configConflictModal = modal;
        modal.open();
    }

    public openConfigBundleReview(): void {
        if (this.isUnloaded || !this.configProtection || this.configBundleModal) return;
        const modal = new ConfigBundleModal(this, () => {
            if (this.configBundleModal === modal) this.configBundleModal = undefined;
        });
        this.configBundleModal = modal;
        modal.open();
    }

    /** data.json 缺失的处理窗口；只在显式保存失败或用户触发时打开。 */
    public openLocalSettingsModal(): void {
        if (this.isUnloaded || this.configProtection || this.localSettingsModal) return;
        const modal = new LocalSettingsModal(this, () => {
            if (this.localSettingsModal === modal) this.localSettingsModal = undefined;
        });
        this.localSettingsModal = modal;
        modal.open();
    }

    private showIncompleteConfigNotice(): void {
        const fragment = createFragment();
        fragment.createDiv({ text: protectionText(this, 'bundleNotice') });
        const button = fragment.createEl('button', { text: protectionText(this, 'bundleOpen'), cls: 'mod-cta' });
        const notice = new Notice(fragment, 12_000);
        button.addEventListener('click', () => { notice.hide(); this.openConfigBundleReview(); });
    }

    public get hasUnsavedSettings(): boolean {
        return Boolean(this.pendingSettingsRequests || this.pendingSettingsSnapshot || this.configProtection?.hasPendingChanges);
    }
    public get isSavingSettings(): boolean { return this.settingsSaveRunning; }
    public refreshSettingsSaveState(): void {
        this.managerModal?.refreshSettingsSaveState?.();
        this.settingsTab?.refreshSettingsSaveState?.();
    }

    private async showSyncWarning(): Promise<void> {
        const official = this.coreSyncActive(await this.coreSyncEnabled());
        const detected = detectSyncPlugins(this.appPlugins.enabledPlugins, official);
        this.syncServiceDetected = detected.length > 0;
        this.syncServiceDetectionFailed = false;
        if (!detected.length || this.isUnloaded || areSyncAdvisoriesSuppressed(this)) return;
        // 未开启保护时不展示 .bpm 排除提示，改为建议开启保护。
        if (!this.configSyncProtectionEnabled) {
            const fragment = createFragment();
            fragment.createDiv({ text: protectionText(this, 'syncProtectionAmbientWarning') });
            const open = fragment.createEl('button', { text: protectionText(this, 'syncGuideOpen'), attr: { type: 'button' } });
            const notice = new Notice(fragment, 12_000);
            open.addEventListener('click', () => { notice.hide(); this.showSyncSetupGuide(); });
            return;
        }
        this.syncWarningModal = new SyncWarningModal(this, detected);
        this.syncWarningModal.open();
    }

    /** 用户可随时从设置或命令面板重新打开指引；Manual guidance remains available after acknowledgement. */
    public showSyncSetupGuide(): void {
        void (async () => {
            const official = this.coreSyncActive(await this.coreSyncEnabled());
            if (this.isUnloaded) return;
            const detected = detectSyncPlugins(this.appPlugins.enabledPlugins, official);
            this.syncWarningModal?.close();
            this.syncWarningModal = new SyncWarningModal(this, detected);
            this.syncWarningModal.open();
        })().catch(error => this.reportError('Opening sync guidance failed', error, true));
    }

    private async hasEnabledSyncService(): Promise<boolean> {
        const official = this.coreSyncActive(await this.coreSyncEnabled());
        return detectSyncPlugins(this.appPlugins.enabledPlugins, official).length > 0;
    }

    /** 读取 core-plugins.json 里 Obsidian Sync 的启用状态。 */
    private async coreSyncEnabled(): Promise<boolean> {
        const adapter = this.app.vault.adapter;
        const path = normalizePath(`${this.app.vault.configDir}/core-plugins.json`);
        const core: unknown = await adapter.exists(path) ? JSON.parse(await adapter.read(path)) : [];
        return Array.isArray(core) ? core.includes('sync') : core !== null && typeof core === 'object'
            && Reflect.get(core, 'sync') === true;
    }

    /**
     * 核心 Sync 默认开启，但未登录/未配置时不会同步任何文件；
     * 把它当成活跃同步服务会让全新安装永远无法建立 data.json。
     *
     * Core Sync is enabled by default but syncs nothing until configured; treating an
     * unconfigured instance as active would block a first install from creating data.json.
     */
    private coreSyncActive(coreEnabled: boolean): boolean {
        if (!coreEnabled) return false;
        const internals = (this.app as ObsidianAppWithInternals).internalPlugins;
        const instance = internals?.getPluginById?.('sync')?.instance;
        // 无法读取内部状态时保守按活跃处理，避免误重建同步中的文件。
        if (!instance || typeof instance !== 'object') return true;
        const configured = [Reflect.get(instance, 'key'), Reflect.get(instance, 'host'), Reflect.get(instance, 'vaultId')]
            .some(value => typeof value === 'string' && value.length > 0);
        const userId = Reflect.get(instance, 'userId');
        const signedIn = typeof userId === 'number' ? userId >= 0 : typeof userId === 'string' && userId.length > 0;
        return configured || signedIn;
    }

    public showPrivateCacheWarning(): void {
        if (this.isUnloaded) return;
        this.syncWarningModal?.close();
        this.syncWarningModal = new SyncWarningModal(this, [], 'private-cache');
        this.syncWarningModal.open();
    }

    public beginSettingsEditing(editor: object): void {
        if (this.settingsEditors.has(editor)) return;
        const first = this.settingsEditors.size === 0;
        this.settingsEditors.add(editor);
        this.settingsEditorEpoch++;
        if (first) this.configProtection?.begin();
    }

    public endSettingsEditing(editor: object, options: { allowAutomaticSave?: boolean } = {}): void {
        if (!this.settingsEditors.delete(editor)) return;
        const epoch = ++this.settingsEditorEpoch;
        if (this.settingsEditors.size || this.isUnloaded) return;
        const stillClosed = () => !this.isUnloaded && this.settingsEditors.size === 0 && this.settingsEditorEpoch === epoch;
        void this.queueSettingsOperation(() => {
            if (stillClosed()) {
                this.configProtection?.end();
                this.refreshSettingsSaveState();
            }
            return Promise.resolve();
        }).then(async () => {
            // Only the opted-in close action may publish. Reopening invalidates the action,
            // including a reopen/close cycle while an earlier commit is still awaiting I/O.
            if (options.allowAutomaticSave === false || !stillClosed() || this.settings.MANUAL_CONFIG_SAVE !== false || !this.hasUnsavedSettings) return;
            await this.publishPendingSettings(() => stillClosed() && this.settings.MANUAL_CONFIG_SAVE === false, false);
        }).catch(error => {
            this.reportError("Retaining the settings draft failed", error);
            new Notice(settingsSaveMessage(this.settings.LANGUAGE, 'failed'), 10_000);
        });
    }

    /** 外部文件事件只参与只读提醒；External file events only update advisory counters.
     * Configuration adoption is reserved for explicit reads. */
    public onExternalSettingsChange(): void {
        this.configProtection?.observeSharedChange();
        // 文件事件仅参与只读提醒；File events must not adopt or apply external settings.
    }

    private async adoptExternalLocalSettings(force = false): Promise<'same' | 'adopted' | 'busy' | 'incomplete' | 'local-changes'> {
        if (!force && this.settings.AUTO_KEEP_NEWEST_CONFIG === false) return 'same';
        if (this.isUnloaded || this.isSavingSettings) return 'busy';
        if (this.hasUnsavedSettings) return 'local-changes';
        if (!force && this.settingsEditors.size > 0) return 'busy';
        const attempt = ++this.localAdoptionEpoch;
        const editorEpoch = this.settingsEditorEpoch, editEpoch = this.settingsEditEpoch;
        const before = settingsFingerprint(this.devices?.persistedSettings() ?? this.settings);
        const raw: unknown = await this.loadData();
        // An external read cannot erase an edit, a reopened editor, or a more recent external read.
        if (attempt !== this.localAdoptionEpoch || this.isUnloaded || this.isSavingSettings || this.hasUnsavedSettings
            || editorEpoch !== this.settingsEditorEpoch || editEpoch !== this.settingsEditEpoch
            || before !== settingsFingerprint(this.devices?.persistedSettings() ?? this.settings)) return 'busy';
        if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw) || !Object.keys(raw).length) return 'incomplete';
        const remote = this.normalizeSettings(raw);
        if (settingsFingerprint(remote) === this.lastPublishedFingerprint) return 'same';
        if (this.settings.AUTO_KEEP_NEWEST_CONFIG !== false && this.lastPublishedSettings
            && timestampOrder(editTime(this.lastPublishedSettings), editTime(remote)) === 1) return 'same';
        const management = remote.DEVICE_MANAGEMENT;
        const devices = management !== null && typeof management === 'object' && !Array.isArray(management)
            ? (management as Record<string, unknown>).devices : undefined;
        this.adoptSettings(remote);
        // 采纳外部值时也采纳其设备记录；adoptSettings 默认保留旧列表。
        // Adopt external device records too; adoptSettings keeps the previous list by default.
        if (this.settings.DEVICE_MANAGEMENT && Array.isArray(devices)) {
            this.settings.DEVICE_MANAGEMENT.devices = (devices as unknown[])
                .map(device => device !== null && typeof device === 'object' && !Array.isArray(device) ? { ...device } : device) as NonNullable<ManagerSettings['DEVICE_MANAGEMENT']>['devices'];
        }
        this.devices?.reconcileAfterExplicitSave();
        this.rememberLocalBaseline(remote);
        this.persistedSettingsJson = JSON.stringify(this.devices?.persistedSettings() ?? this.settings);
        this.refreshSettingsSaveState();
        return 'adopted';
    }

    /** 合并清单读取，兼容 Obsidian 原地更新注册表；Coalesce reads and invalidate derived metadata caches. */
    public async refreshPluginManifests(options: { save?: boolean } = {}): Promise<boolean> {
        if (this.isUnloaded) return false;
        if (this.manifestRefresh) return this.manifestRefresh;
        const work = (async () => {
            const before = JSON.stringify(this.appPlugins.manifests);
            await this.appPlugins.loadManifests();
            if (this.isUnloaded) return false;
            // 清单读取后立即把名称/描述同步到插件记录，界面与搜索结果保持一致。
            // Apply the fresh metadata to plugin records so the list matches the search results.
            const recordsChanged = this.synchronizePlugins(
                Object.values(this.appPlugins.manifests).filter(manifest => manifest.id !== this.manifest.id), options);
            this.managerModal?.invalidatePluginCaches();
            return recordsChanged || before !== JSON.stringify(this.appPlugins.manifests);
        })();
        this.manifestRefresh = work;
        try { return await work; }
        finally { if (this.manifestRefresh === work) this.manifestRefresh = undefined; }
    }

    /** 只观察插件清单，不采纳设置；Watch manifest metadata independently of configuration sync. */
    private startPluginManifestWatch(): void {
        const root = normalizePath(this.app.vault.configDir + '/plugins') + '/';
        this.register(subscribeFileChanges(this.app.vault.adapter as FileChangeAdapter, path => {
            const normalized = normalizePath(path);
            if (this.isUnloaded || !normalized.startsWith(root)
                || !/^[^/]+\/manifest\.json$/.test(normalized.slice(root.length)) || this.manifestRefreshTimer !== undefined) return;
            this.manifestRefreshTimer = window.setTimeout(() => {
                this.manifestRefreshTimer = undefined;
                void this.refreshChangedPluginManifests().catch(error => this.reportError('Refreshing plugin manifests failed', error));
            }, 250);
        }, error => this.reportError('Observing plugin manifests failed', error)));
        this.register(() => {
            if (this.manifestRefreshTimer !== undefined) window.clearTimeout(this.manifestRefreshTimer);
            this.manifestRefreshTimer = undefined;
        });
    }

    private async refreshChangedPluginManifests(): Promise<void> {
        // 等待较早的读取后再读，避免漏掉读取期间的下一次修改；Read again after any earlier in-flight read.
        await this.manifestRefresh;
        if (await this.refreshPluginManifests() && !this.isUnloaded && this.managerModal?.modalEl.isConnected) {
            await this.managerModal.reloadShowData();
        }
    }

    /** 手动刷新：采纳外部设置、同步插件记录并重绘当前界面。
     * Manual refresh: adopt external settings, resync plugin records and redraw the current view. */
    public async refreshFromDisk(): Promise<SettingsRefreshResult> {
        if (this.isUnloaded || this.isSavingSettings || this.devices?.busy || this.refreshingSettings) return { status: 'busy' };
        this.refreshingSettings = true;
        const epoch = this.settingsEditEpoch;
        const protection = this.configProtection;
        const protectionEpoch = protection?.mutationEpoch;
        const current = () => !this.isUnloaded && !this.isSavingSettings && !this.devices?.busy
            && epoch === this.settingsEditEpoch && protectionEpoch === protection?.mutationEpoch;
        try {
            let outcome = protection ? await protection.refreshShared({ openConflict: false }) : await this.adoptExternalLocalSettings(true);
            if (outcome === 'busy') return { status: 'busy' };
            if (outcome === 'same' && this.hasUnsavedSettings) outcome = 'local-changes';
            const manifestsChanged = await this.refreshPluginManifests({ save: false });
            if (this.isUnloaded) return { status: 'busy' };
            if (outcome === 'conflict' || outcome === 'incomplete') {
                if (manifestsChanged) await this.managerModal?.reloadShowData();
                this.refreshConfigConflict();
                return { status: outcome };
            }
            if (!current()) return { status: 'busy' };
            this.synchronizePlugins(Object.values(this.appPlugins.manifests).filter(manifest => manifest.id !== this.manifest.id), { save: false });
            if (outcome !== 'local-changes') {
                await this.devices?.applyAdoptedConfiguration({ filters: outcome === 'adopted' });
            }
            await this.managerModal?.reloadShowData();
            this.refreshConfigConflict();
            return { status: outcome === 'local-changes' ? 'local-changes'
                : outcome === 'adopted' || manifestsChanged ? 'refreshed' : 'unchanged' };
        } finally { this.refreshingSettings = false; }
    }

    public async saveSettings(options: { captureDevice?: boolean; automatic?: boolean } = {}) {
        const editRequestedAt = Date.now();
        const editBaseTime = editTime(this.pendingSettingsSnapshot ?? this.lastPublishedSettings ?? {});
        if (!options.automatic) this.settingsEditEpoch++;
        if (options.captureDevice !== false) this.devices?.capture();
        this.pendingSettingsRequests++;
        this.refreshSettingsSaveState();
        const discard = this.settingsDiscardContext;
        const editEpoch = this.settingsEditEpoch;
        const queuedBaseline = this.lastPublishedSettings ? copySettingsRecord(this.lastPublishedSettings) : undefined;
        // Freeze before joining the queue; automatic work must never capture a later manual edit.
        try { await queueSettingsSave(this.devices?.persistedSettings() ?? this.settings, options.automatic === true,
            task => this.queueSettingsOperation(task), async request => {
            // 其他设备同步过来的设备记录只存在于磁盘，先并回内存再整份写回。
            const recordsChanged = await this.devices?.mergeDeviceRecords();
            if (recordsChanged) this.managerModal?.refreshDevicePanelIfOpen();
            // 投影其他设备时，data.json 只写本机真实值；外域值留在 DEVICE_MANAGEMENT。
            // A request captured while Discard was waiting still contains the old UI values.
            // Preserve only its newer edits against the restored, committed baseline.
            let value = discard?.restored ? applySettingsEdit(discard.before, request.value, discard.restored) : request.value;
            if (!this.configProtection && !request.automatic) {
                const prior = this.pendingSettingsSnapshot ?? this.lastPublishedSettings;
                if (prior && !sameEditedContent(value, prior)) {
                    value = { ...value, _bpmEditedAt: this.configEditClock.next(editBaseTime, editRequestedAt) };
                } else if (prior && editTime(prior) !== undefined) value = { ...value, _bpmEditedAt: editTime(prior) };
            }
            const serialized = JSON.stringify(value);
            if (serialized === this.persistedSettingsJson && request.automatic) return;
            if (this.localOnlySettings) {
                const storage = this.localSettingsState ?? new LocalStateStore(this);
                this.localSettingsState = storage;
                storage.saveLocalStorage(LOCAL_ONLY_SETTINGS_DATA_KEY, value);
                this.persistedSettingsJson = serialized;
                this.lastPublishedSettings = copySettingsRecord(value);
                this.pendingSettingsSnapshot = undefined;
                return;
            }
            if (!this.configProtection && request.automatic && !this.syncServiceDetected && !this.syncServiceDetectionFailed) {
                try { this.syncServiceDetected = await this.hasEnabledSyncService(); }
                catch (error) {
                    this.syncServiceDetectionFailed = true;
                    this.reportError('Checking enabled sync services failed', error);
                }
            }
            if (!this.configProtection && (this.syncServiceDetected || this.syncServiceDetectionFailed) && request.automatic) {
                this.pendingSettingsSnapshot = value;
                this.persistedSettingsJson = serialized;
                return;
            }
            if (this.configProtection) await this.configProtection.save(value, request.automatic, editRequestedAt);
            else if (request.automatic) {
                // 编辑期间不提前写盘；本机模式的启动迁移等显式保存时再落盘。
                // View-state saves never publish early; local-mode startup changes wait for explicit Save.
                if (this.settingsEditors.size === 0 && !this.pendingSettingsSnapshot) {
                    // Rebase only this frozen request on previous completed writes, never capture later UI edits.
                    const currentValue = queuedBaseline && this.lastPublishedSettings
                        ? applySettingsEdit(queuedBaseline, value, this.lastPublishedSettings) : value;
                    const current = () => !this.isUnloaded && this.settingsEditEpoch === editEpoch
                        && this.settingsEditors.size === 0 && !this.pendingSettingsSnapshot;
                    const written = await this.writeLocalSettings(currentValue, current);
                    if (written) {
                        this.pendingSettingsSnapshot = undefined;
                        this.persistedSettingsJson = JSON.stringify(written);
                        // 合并了外部修改后必须同步到内存，否则下一次保存会把它们当成“本机未改”覆盖回去。
                        if (settingsFingerprint(written) !== settingsFingerprint(currentValue)) {
                            const latest = copySettingsRecord(this.devices?.persistedSettings() ?? this.settings);
                            this.adoptMergedLocalSettings(applySettingsEdit(currentValue, latest, written));
                        }
                    } else if (current()) this.pendingSettingsSnapshot = currentValue;
                }
            } else {
                this.pendingSettingsSnapshot = value;
                this.persistedSettingsJson = serialized;
            }
        }); } finally {
            this.pendingSettingsRequests--;
            this.refreshSettingsSaveState();
        }
    }

    /** 无保护模式写入前先合并外部修改，并读回校验。
     * The simple path merges external changes before writing, then verifies data.json.
     * 返回实际写入的值；本机与外部同时改动时返回值会包含外部改动。 */
    private async writeLocalSettings(value: Record<string, unknown>, current: () => boolean = () => true,
        allowCreate = false): Promise<Record<string, unknown> | undefined> {
        const previous: unknown = await this.loadData();
        if (!current()) return;
        const hasRemote = previous !== null && previous !== undefined
            && typeof previous === 'object' && !Array.isArray(previous) && Object.keys(previous).length > 0;
        const target = this.localMergeTarget(previous, value, allowCreate);
        if (target && this.settings.AUTO_KEEP_NEWEST_CONFIG !== false
            && timestampOrder(editTime(value), editTime(target)) !== undefined
            && (timestampOrder(editTime(value), editTime(target)) ?? 1) <= 0
            && previous !== null && typeof previous === 'object'
            && editTime(previous as Record<string, unknown>) !== undefined
            && sameEditedContent(target, this.normalizeSettings(previous))
            && !sameEditedContent(value, target)) {
            const backup = normalizePath(`${this.app.vault.configDir}/plugins/${this.manifest.id}/.bpm/overwritten-local-${editTime(value)}-${window.crypto.randomUUID()}.json`);
            const adapter = this.app.vault.adapter;
            const folder = backup.slice(0, backup.lastIndexOf('/'));
            const segments = folder.split('/');
            for (let i = 1; i <= segments.length; i++) {
                const directory = segments.slice(0, i).join('/');
                if (!await adapter.exists(directory)) await adapter.mkdir(directory);
            }
            if (!await adapter.exists(backup)) await adapter.write(backup, JSON.stringify(value));
        }
        if (!target) {
            if (allowCreate) throw new LocalSettingsUnavailable();
            return;
        }
        const remoteFingerprint = hasRemote ? settingsFingerprint(this.normalizeSettings(previous)) : undefined;
        // 格式与键序不同不算修改；但带修订标记的外部文件需要被覆盖以回到单机格式。
        if (hasRemote && settingsFingerprint(previous) === settingsFingerprint(target)) {
            this.rememberLocalBaseline(target);
            return target;
        }
        // 能用原子读写时把“合并 + 写入”压进一次操作，收窄写入窗口。
        // Use the atomic read-modify-write when the runtime provides it; new files use saveData.
        const adapter = this.app?.vault?.adapter as {
            process?: (path: string, fn: (text: string) => string) => Promise<string>;
            exists?: (path: string) => Promise<boolean>;
        } | undefined;
        const path = this.localDataPath();
        const processFile = adapter && typeof adapter.process === 'function' ? adapter.process.bind(adapter) : undefined;
        const existsFile = adapter && typeof adapter.exists === 'function' ? adapter.exists.bind(adapter) : undefined;
        let atomic = Boolean(processFile && existsFile);
        if (atomic && existsFile) {
            try { atomic = await existsFile(path); } catch { atomic = false; }
        }
        if (atomic && processFile && existsFile) {
            try {
                let written: Record<string, unknown> | undefined;
                await processFile(path, text => {
                    if (!current()) throw new Error('BPM settings changed before publication');
                    let raw: unknown;
                    try { raw = text.trim() ? JSON.parse(text) : undefined; }
                    catch { throw new Error('BPM configuration on disk is not valid JSON'); }
                    const next = this.localMergeTarget(raw, value, allowCreate);
                    if (!next) throw new LocalSettingsUnavailable();
                    written = next;
                    return JSON.stringify(next);
                });
                if (written) {
                    const check: unknown = await this.loadData();
                    if (settingsFingerprint(this.normalizeSettings(check)) !== settingsFingerprint(written)) {
                        throw new Error('BPM settings write verification failed');
                    }
                    this.rememberLocalBaseline(written);
                    return written;
                }
            } catch (error) {
                if (error instanceof LocalSettingsUnavailable) {
                    if (allowCreate) throw error;
                    return;
                }
                if (!current()) return;
                let missing = false;
                try { missing = !await existsFile(path); } catch { missing = false; }
                if (missing && !allowCreate) return;
                // A first explicit save may create a file when the adapter's atomic
                // operation loses an already-absent path between the existence check and call.
                if (!(missing && allowCreate && this.localSettingsFresh)) throw error;
            }
        }
        // 合并读取与写入之间如果再收到外部修改，宁可取消保存也不能把它覆盖掉。
        // If the disk moved after the merge read, cancel instead of overwriting the newer value.
        const confirmed: unknown = await this.loadData();
        const confirmedHasRemote = this.hasLocalSettingsRecord(confirmed);
        if (remoteFingerprint !== undefined && (!confirmedHasRemote
            || settingsFingerprint(this.normalizeSettings(confirmed)) !== remoteFingerprint)) {
            throw new Error('BPM configuration changed on disk before publication');
        }
        if (remoteFingerprint === undefined && confirmedHasRemote) {
            throw new Error('BPM configuration appeared on disk before publication');
        }
        if (remoteFingerprint === undefined && existsFile && await existsFile(path)) {
            // 首次安装或用户确认创建时，可以覆盖没有可用内容的空文件。
            if (!(allowCreate && this.localSettingsFresh && !confirmedHasRemote)) throw new LocalSettingsUnavailable();
        }
        if (remoteFingerprint !== undefined && existsFile && !await existsFile(path)) {
            throw new LocalSettingsUnavailable();
        }
        if (!current()) return;
        await this.saveData(target);
        const check: unknown = await this.loadData();
        if (!this.hasLocalSettingsRecord(check)
            || settingsFingerprint(this.normalizeSettings(check)) !== settingsFingerprint(target)) {
            throw new Error('BPM settings write verification failed');
        }
        this.rememberLocalBaseline(target);
        return target;
    }

    private hasLocalSettingsRecord(value: unknown): value is Record<string, unknown> {
        return value !== null && value !== undefined && typeof value === 'object' && !Array.isArray(value)
            && Object.keys(value).length > 0;
    }

    /**
     * 本机模式创建缺失或为空的 data.json；只有用户确认且文件仍不可用时才调用。
     * Create the missing or unusable local data.json after the user confirmed it.
     */
    public async createLocalSettingsFile(): Promise<boolean> {
        if (this.configProtection || this.isUnloaded) return false;
        // 写入前复核文件仍不可用，避免把刚被同步送达的配置当成首次安装覆盖。
        if (await this.localSettingsRecordAvailable()) return false;
        const value = copySettingsRecord(this.devices?.persistedSettings() ?? this.settings);
        // 用户已确认：允许本次写入建立文件；失败时恢复原状态，避免后台写入越权重建。
        const wasFresh = this.localSettingsFresh;
        this.localSettingsFresh = true;
        try {
            const written = await this.writeLocalSettings(value, () => !this.isUnloaded, true);
            if (!written) { this.localSettingsFresh = wasFresh; return false; }
            this.localSettingsMissing = false;
            this.pendingSettingsSnapshot = undefined;
            this.persistedSettingsJson = JSON.stringify(written);
            // 若写入时正好收到外部配置，写回的是合并结果，必须同步到内存，否则下次保存会把它覆盖掉。
            // If an external file arrived mid-write, adopt the merged result exactly like an automatic save.
            if (settingsFingerprint(written) !== settingsFingerprint(value)) {
                const latest = copySettingsRecord(this.devices?.persistedSettings() ?? this.settings);
                this.adoptMergedLocalSettings(applySettingsEdit(value, latest, written));
            }
            this.refreshSettingsSaveState();
            return true;
        } catch (error) {
            this.localSettingsFresh = wasFresh;
            this.reportError('Creating the local settings file failed', error);
            return false;
        }
    }

    /**
     * data.json 是否存在可用记录；缺失、空文件、空对象或无法解析都视为不可用。
     * Whether data.json holds a usable record; missing, empty or unreadable files are unusable.
     */
    private async localSettingsRecordAvailable(): Promise<boolean> {
        if (this.configProtection) return true;
        const adapter = this.app?.vault?.adapter;
        if (adapter && typeof adapter.exists === 'function') {
            try {
                if (!await adapter.exists(this.localDataPath())) { this.localSettingsMissing = true; return false; }
            } catch (error) {
                this.reportError('Checking the local settings file failed', error);
                return !this.localSettingsMissing;
            }
        }
        let raw: unknown;
        try { raw = await this.loadData(); }
        catch (error) { this.reportError('Reading the local settings file failed', error); raw = null; }
        const available = this.hasLocalSettingsRecord(raw);
        this.localSettingsMissing = !available;
        return available;
    }

    /**
     * 缺失处理窗口重新检查：文件已可用时继续保存（保留草稿并合并），否则保持窗口。
     * Recheck the resolver: finish the interrupted save when the file is usable again.
     */
    public async refreshMissingLocalSettings(): Promise<boolean> {
        if (this.configProtection || this.isUnloaded) return true;
        if (!await this.localSettingsRecordAvailable()) return false;
        // 草稿仍在时走正常保存入口，确保外部值与草稿合并后才关闭窗口。
        if (this.hasUnsavedSettings) return this.publishPendingSettings();
        await this.adoptExternalLocalSettings(true);
        this.refreshSettingsSaveState();
        return true;
    }

    /** 只在外部值上叠加本机改动；文件缺失或为空时不以默认值参与合并。 */
    private localMergeTarget(previous: unknown, value: Record<string, unknown>, allowCreate = false): Record<string, unknown> | undefined {
        const hasRemote = previous !== null && previous !== undefined
            && typeof previous === 'object' && !Array.isArray(previous) && Object.keys(previous).length > 0;
        if (!hasRemote) {
            if (!allowCreate || !this.localSettingsFresh) return;
            return value;
        }
        const remote = this.normalizeSettings(previous);
        const remoteFingerprint = settingsFingerprint(remote);
        return hasRemote && this.lastPublishedSettings && this.lastPublishedFingerprint
            && remoteFingerprint !== this.lastPublishedFingerprint
            ? mergeLocalSettings(this.lastPublishedSettings, value, remote, this.settings.AUTO_KEEP_NEWEST_CONFIG !== false)
            : value;
    }

    private localDataPath(): string {
        return normalizePath(`${this.app.vault.configDir}/plugins/${this.manifest.id}/data.json`);
    }

    private rememberLocalBaseline(value: Record<string, unknown>): void {
        this.localSettingsFresh = false;
        try { this.localSettingsState?.saveLocalStorage(CONFIG_LOCAL_ESTABLISHED_STORAGE_KEY, 'yes'); }
        catch (error) { this.reportError('Remembering the local settings state failed', error); }
        this.lastPublishedSettings = copySettingsRecord(value);
        this.lastPublishedFingerprint = settingsFingerprint(value);
    }

    /** 合并后同步内存；Adopt merged values so the next save keeps external changes. */
    private adoptMergedLocalSettings(value: Record<string, unknown>): void {
        const management = value.DEVICE_MANAGEMENT;
        const devices = management !== null && typeof management === 'object' && !Array.isArray(management)
            ? (management as Record<string, unknown>).devices : undefined;
        this.adoptSettings(value);
        // adoptSettings 会保留旧的内存设备列表；合并后的设备列表（含远端新增/改名）必须采用。
        // adoptSettings keeps the old device list; use the merged one so remote records survive.
        if (this.settings.DEVICE_MANAGEMENT && Array.isArray(devices)) {
            const copies: unknown[] = (devices as unknown[]).map(device => device !== null && typeof device === 'object' && !Array.isArray(device) ? { ...device } : device);
            this.settings.DEVICE_MANAGEMENT.devices = copies as NonNullable<ManagerSettings['DEVICE_MANAGEMENT']>['devices'];
        }
        this.devices?.reconcileAfterExplicitSave();
        this.refreshSettingsSaveState();
    }

    public get automaticSavesSuppressed(): boolean { return false; }

    /** The only shared settings publication entry point. It is safe to call from a DOM handler. */
    public async savePendingSettings(options: { notify?: boolean } = {}): Promise<boolean> {
        return this.publishPendingSettings(() => true, options.notify !== false);
    }

    /** 用户明确选择不保存后丢弃草稿；Discard the local draft after an explicit decline. */
    public async discardPendingSettings(): Promise<void> {
        if (!this.configProtection) { await this.discardLocalSettings(); return; }
        if (this.settingsDiscardPromise) return this.settingsDiscardPromise;
        const discard: { before: Record<string, unknown>; restored?: Record<string, unknown> } = {
            before: copySettingsRecord(this.devices?.persistedSettings() ?? this.settings),
        };
        const protection = this.configProtection, fileCutoff = protection?.mutationEpoch;
        this.settingsDiscardContext = discard;
        this.settingsEditEpoch++;
        const pending = this.queueSettingsOperation(async () => {
            const restored = await protection?.discardDraft(fileCutoff);
            this.pendingSettingsSnapshot = undefined;
            if (!restored) return;
            discard.restored = restored;
            const latest = copySettingsRecord(this.devices?.persistedSettings() ?? this.settings);
            const next = applySettingsEdit(discard.before, latest, restored);
            const beforeRuntime = this.devices?.boundRuntimeFingerprint() ?? '';
            const appearanceFingerprint = () => settingsFingerprint(this.devices?.presetById(this.devices.boundPresetId)?.preset.appearance);
            const beforeAppearance = appearanceFingerprint();
            const runtimeFingerprint = () => settingsFingerprint([
                this.settings.Plugins.map(plugin => [plugin.id, plugin.enabled, plugin.delay]),
                this.settings.RIBBON_SETTINGS, this.settings.RIBBON_GROUPS, this.settings.RIBBON_MANAGER_ENABLED, this.settings.DELAY,
                this.settings.DEVICE_MANAGEMENT?.enabled,
            ]);
            const beforePlugins = runtimeFingerprint();
            this.adoptSettings(next);
            this.devices?.reconcileAfterExplicitSave();
            // Requests started after this point already see the restored UI baseline.
            if (this.settingsDiscardContext === discard) this.settingsDiscardContext = undefined;
            if (settingsFingerprint(next) !== settingsFingerprint(restored)) await this.configProtection?.save(next);
            await this.devices?.restoreDiscardedRuntime({ restoreRuntime: beforeRuntime !== (this.devices?.boundRuntimeFingerprint() ?? '')
                || beforePlugins !== runtimeFingerprint(), restoreAppearance: beforeAppearance !== appearanceFingerprint() });
        });
        this.settingsDiscardPromise = pending;
        try { await pending; }
        finally {
            if (this.settingsDiscardContext === discard) this.settingsDiscardContext = undefined;
            if (this.settingsDiscardPromise === pending) this.settingsDiscardPromise = undefined;
            this.refreshSettingsSaveState();
        }
    }

    /** 无保护模式没有磁盘草稿：回到最后一次成功读写 data.json 的基线。
     * Discard returns to the last successful baseline; a failed or missing read never resets defaults. */
    private async discardLocalSettings(): Promise<void> {
        this.settingsEditEpoch++;
        this.pendingSettingsSnapshot = undefined;
        const baseline = this.lastPublishedSettings ? copySettingsRecord(this.lastPublishedSettings) : undefined;
        if (!baseline) { this.refreshSettingsSaveState(); return; }
        const published = this.normalizeSettings(baseline) as unknown as ManagerSettings;
        this.adoptSettings(published);
        // Discard must restore the whole device management block, including presets and device records.
        // 放弃修改时，设备管理（含预设与设备记录）必须整体还原。
        const management = baseline.DEVICE_MANAGEMENT;
        if (management && typeof management === 'object' && !Array.isArray(management)) {
            this.settings.DEVICE_MANAGEMENT = structuredClone(management as NonNullable<ManagerSettings['DEVICE_MANAGEMENT']>);
        }
        this.devices?.reconcileAfterExplicitSave();
        this.rememberLocalBaseline(baseline);
        this.persistedSettingsJson = JSON.stringify(this.devices?.persistedSettings() ?? this.settings);
        if (this.settings.DEVICE_MANAGEMENT?.enabled && this.devices) {
            await this.devices.apply({ refreshViews: false, persist: false });
        }
        this.refreshSettingsSaveState();
    }

    /** 同步保护是设备本地的选择，只写本机存储；重启后生效。
     * The switch is device-local and applies on the next start; it never writes data.json. */
    public async setConfigSyncProtection(enabled: boolean, deleteCache: boolean): Promise<boolean> {
        if (this.protectionPreference === enabled) return true;
        const storage = new LocalStateStore(this);
        this.protectionPreference = enabled;
        storage.saveLocalStorage(CONFIG_MODE_STORAGE_KEY, enabled ? 'on' : 'off');
        // 删除缓存的请求也只作用于本机，不能随 data.json 传播到其他设备。
        storage.saveLocalStorage(CONFIG_CLEANUP_STORAGE_KEY, !enabled && deleteCache);
        new Notice(protectionText(this, 'syncProtectionRestart'), 10_000);
        return true;
    }

    private clearConfigProtectionAnchors(): void {
        try {
            // 锚点由 LocalStateStore 保存（新版是库级本地存储，旧版带命名空间前缀）。
            // Anchors live in LocalStateStore: vault-scoped on new builds, prefixed on old ones.
            const storage = new LocalStateStore(this);
            const owner = storage.loadLocalStorage('bpm-settings-cache-owner');
            if (typeof owner === 'string' && /^[a-z0-9-]{8,80}$/.test(owner)) {
                storage.saveLocalStorage(`bpm-config-anchor-${owner}`, null);
            }
            const browser = window.localStorage;
            if (browser) {
                for (const key of Object.keys(browser)) {
                    if (key.includes('bpm-config-anchor-')) browser.removeItem(key);
                }
            }
        } catch (error) { this.reportError('Clearing configuration anchors failed', error); }
    }

    private async removeConfigRecoveryCache(): Promise<boolean> {
        // 只删除本机 owner 的目录；整个 .bpm 根可能还包含其他设备的缓存。
        // Delete only this device's owner directory; the root can contain other devices' caches.
        const owner = new LocalStateStore(this).loadLocalStorage('bpm-settings-cache-owner');
        if (typeof owner !== 'string' || !/^[a-z0-9-]{8,80}$/.test(owner)) return true;
        const adapter = this.app.vault.adapter;
        const path = normalizePath(`${this.app.vault.configDir}/plugins/${this.manifest.id}/.bpm/${owner}`);
        try {
            if (await adapter.exists(path)) await adapter.rmdir(path, true);
            return true;
        } catch (error) {
            this.reportError('Removing the recovery cache failed', error);
            new Notice(errorMessage(error), 10_000);
            return false;
        }
    }

    private async publishPendingSettings(allowed: () => boolean = () => true, notifySuccess = true): Promise<boolean> {
        if (this.settingsSaveRunning || this.isUnloaded || !allowed()) return false;
        this.settingsSaveRunning = true;
        this.refreshSettingsSaveState();
        try {
            // User mutations already captured their edited scope. Re-capturing runtime state
            // here would add unrelated appearance/Ribbon changes or cancel a reviewed choice.
            const discard = this.settingsDiscardContext;
            const staging = this.saveSettings({ captureDevice: false });
            let value = copySettingsRecord(this.devices?.persistedSettings() ?? this.settings);
            const epoch = this.settingsEditEpoch, protection = this.configProtection;
            const protectionEpoch = protection?.mutationEpoch;
            const current = () => !this.isUnloaded && allowed() && this.settingsEditEpoch === epoch
                && protection?.mutationEpoch === protectionEpoch && !protection?.hasPendingUserAction;
            await staging;
            if (discard?.restored) value = applySettingsEdit(discard.before, value, discard.restored);
            const result = await this.queueSettingsOperation(async () => {
                if (!current()) return { status: 'cancelled' as const };
                if (protection) return protection.publish(value, current);
                const stagedValue = this.pendingSettingsSnapshot ?? value;
                const written = await this.writeLocalSettings(stagedValue, current, true);
                if (!written) return { status: 'cancelled' as const };
                if (settingsFingerprint(written) !== settingsFingerprint(value)) {
                    new Notice(protectionText(this, 'syncProtectionMerged'), 7_000);
                }
                if (current()) this.pendingSettingsSnapshot = undefined;
                return { status: current() ? 'saved' as const : 'saved-pending' as const, value: written };
            });
            if (result.status === 'saved-pending' || (result.status === 'saved' || result.status === 'noop') && !current()) {
                // A committed choice and a newer edit can both be valid. Apply only the newer
                // UI delta to the committed result, never stage the old pre-choice UI wholesale.
                if (result.value) {
                    const latest = copySettingsRecord(this.devices?.persistedSettings() ?? this.settings);
                    const pending = applySettingsEdit(value, latest, result.value);
                    if (settingsFingerprint(latest) !== settingsFingerprint(pending)) {
                        this.adoptSettings(pending);
                        this.devices?.reconcileAfterExplicitSave();
                    }
                }
                await this.saveSettings({ captureDevice: false });
                new Notice(settingsSaveMessage(this.settings.LANGUAGE, 'savedPending'), 7000);
                return true;
            }
            if (result.status === 'saved' || result.status === 'noop') {
                if (current() && result.value) {
                    const before = this.devices?.boundRuntimeFingerprint() ?? '';
                    const adoptedSelection = settingsFingerprint(value) !== settingsFingerprint(result.value);
                    if (adoptedSelection) {
                        this.adoptSettings(result.value);
                        this.devices?.reconcileAfterExplicitSave();
                    }
                    this.persistedSettingsJson = JSON.stringify(this.devices?.persistedSettings() ?? this.settings);
                    if (adoptedSelection && this.settings.DEVICE_MANAGEMENT?.enabled) {
                        await this.devices?.applyAdoptedConfiguration({
                            runtime: before !== (this.devices?.boundRuntimeFingerprint() ?? ''),
                        });
                    }
                    if (adoptedSelection) {
                        await this.managerModal?.reloadShowData?.();
                        if (this.settingsTab?.isVisible) this.settingsTab.renderSettings();
                    }
                }
                if (notifySuccess) new Notice(settingsSaveMessage(this.settings.LANGUAGE, result.status === 'noop' ? 'unchanged' : 'saved'), 5000);
                return true;
            }
            if (result.status === 'incomplete') this.showIncompleteConfigNotice();
            else if (notifySuccess || result.status !== 'cancelled') new Notice(settingsSaveMessage(this.settings.LANGUAGE, result.status), 10_000);
            if (notifySuccess && result.status === 'conflict') this.openConfigConflict();
            return false;
        } catch (error) {
            if (error instanceof LocalSettingsUnavailable) {
                // 文件缺失或没有可用内容时给出可操作的处理窗口，而不是只有一句提醒。
                // An absent or unusable file opens a resolver instead of a dead-end notice.
                if (!await this.localSettingsRecordAvailable()) this.openLocalSettingsModal();
                else new Notice(settingsSaveMessage(this.settings.LANGUAGE, 'incomplete', [{ path: 'data.json', kind: 'missing' }]), 10_000);
                return false;
            }
            this.reportError("Saving settings failed", error);
            new Notice(`${settingsSaveMessage(this.settings.LANGUAGE, 'failed')}\n${errorMessage(error)}`, 10_000);
            return false;
        } finally {
            this.settingsSaveRunning = false;
            this.refreshConfigConflict();
        }
    }

    /** 打开管理器：命令、功能区图标共用，已打开时先关闭旧实例避免多个弹窗叠加。 */
    /** 仅升级时展示内嵌截图，关闭后不再提示；Show the bundled tour once after upgrading. */
    private async showReleaseHighlights(): Promise<void> {
        if (this.isUnloaded || this.releaseHighlightsModal || this.settings.RELEASE_HIGHLIGHTS_PENDING !== '1.2.0') return;
        try {
            const { ReleaseHighlightsModal } = await import('./modal/release-highlights-modal.js');
            if (this.isUnloaded) return;
            this.releaseHighlightsModal = new ReleaseHighlightsModal(this.app, this, () => { void this.dismissReleaseHighlights(); });
            this.releaseHighlightsModal.open();
        } catch (error) {
            this.reportError("Release highlights failed", error);
            if (!this.isUnloaded) new Notice(this.translator.t('更新介绍_错误'));
        }
    }

    private async dismissReleaseHighlights(): Promise<void> {
        this.releaseHighlightsModal = undefined;
        if (this.isUnloaded || this.settings.RELEASE_HIGHLIGHTS_PENDING !== '1.2.0') return;
        this.settings.RELEASE_HIGHLIGHTS_PENDING = '';
        try { await this.saveSettings(); }
        catch (error) {
            this.settings.RELEASE_HIGHLIGHTS_PENDING = '1.2.0';
            this.reportError("Saving release highlights state failed", error);
            new Notice(this.translator.t('更新介绍_保存失败'));
        }
    }

    public async openManagerModal(): Promise<void> {
        const { ManagerModal } = await import('./modal/manager-modal.js');
        if (this.isUnloaded) return;
        this.managerModal?.close();
        this.managerModal = new ManagerModal(this.app, this);
        this.managerModal.open();
        // 打开管理器时也检查一次共享文件，避免漏掉没有文件事件的同步写入。
        // Also check the shared file on open so a sync write without a file event is still picked up.
        void this.configProtection?.refreshShared({ openConflict: false }).catch(error => {
            if (!this.isUnloaded) this.reportError('Following the synced configuration failed', error);
        });
    }

    /** 设备切换仍使用原生启停与既有延迟队列；Reuse native lifecycle and delay scheduling. */
    public async applyDeviceConfiguration(options: { refreshViews?: boolean } = {}): Promise<void> {
        this.cancelDelayQueue();
        // 已启动的异步 onload 必须落定后才能换预设；Wait for an in-flight startup to settle.
        while (this.delayQueueRunning && !this.isUnloaded) await new Promise<void>(resolve => window.setTimeout(resolve, 10));
        const failures: string[] = [];
        for (const plugin of featureEnabled(this.settings, 'plugins') ? this.getDelayManagedPluginManifests() : []) {
            if (this.isUnloaded) return;
            const record = this.settings.Plugins.find(item => item.id === plugin.id);
            if (!record) continue;
            const enabled = record.enabled && !(Platform.isMobileApp && plugin.isDesktopOnly);
            const persisted = this.appPlugins.enabledPlugins.has(plugin.id);
            const running = Boolean(this.appPlugins.plugins?.[plugin.id]);
            try {
                if (this.onDemand?.configured(plugin.id)) {
                    await this.onDemand.apply(plugin.id, enabled);
                } else if (this.overview.pluginState(plugin.id, this.devices.boundPresetId)) {
                    if (enabled && !running) await this.appPlugins.enablePlugin(plugin.id);
                    else if (!enabled && running) await this.appPlugins.disablePlugin(plugin.id);
                } else if (!enabled) {
                    if (persisted || running) await this.appPlugins.disablePluginAndSave(plugin.id);
                } else if (this.settings.DELAY && record.delay !== BPM_INSTANT_DELAY_ID) {
                    if (persisted) await this.appPlugins.disablePluginAndSave(plugin.id);
                } else if (!persisted || !running) {
                    await this.appPlugins.enablePluginAndSave(plugin.id);
                }
            } catch (error) {
                failures.push(plugin.name);
                this.reportError(`Device preset plugin failed: ${plugin.id}`, error);
            }
        }
        if (this.isUnloaded) return;
        if (this.settings.DELAY) {
            this.lastDelayStartReport = [];
            this.delayQueue = this.buildDelayQueue(Date.now()).filter(item => !this.appPlugins.plugins?.[item.id]);
            await this.drainDelayQueue();
            failures.push(...this.lastDelayStartReport.filter(item => !item.ok).map(item => item.id));
        }
        await this.refreshRibbonManagerFeature(options);
        if (failures.length) throw new Error(this.translator.t('设备_插件失败', { names: failures.join(', ') }));
        this.devices?.noteRuntimeApplied();
    }

    private getSecretStorage(): SecretStorageLike | null {
        const storage: unknown = Reflect.get(this.app, 'secretStorage');
        return supportsSecretStorage(storage) ? storage : null;
    }

    public supportsSecretStorage(): boolean {
        return Boolean(this.getSecretStorage());
    }

    public async getGithubToken(): Promise<string | undefined> {
        if (githubProxyEnabled(this)) return undefined;

        const storage = this.getSecretStorage();
        const stored = storage?.getSecret?.(GITHUB_TOKEN_SECRET_ID)?.trim();
        if (stored) return stored;

        const legacy = this.settings.GITHUB_TOKEN?.trim();
        if (!legacy) return undefined;

        if (storage) {
            try {
                storage.setSecret?.(GITHUB_TOKEN_SECRET_ID, legacy);
                this.settings.GITHUB_TOKEN = "";
                await this.saveSettings({ automatic: true });
            } catch (error) {
                this.reportError("migrate GitHub token to secret storage failed", error);
            }
        }
        return legacy;
    }

    public hasGithubToken(): boolean {
        if (githubProxyEnabled(this)) return false;
        return Boolean(this.getSecretStorage()?.getSecret?.(GITHUB_TOKEN_SECRET_ID)?.trim() || this.settings.GITHUB_TOKEN?.trim());
    }

    public async setGithubToken(token: string): Promise<void> {
        if (githubProxyEnabled(this)) return;
        const nextToken = token.trim();
        const storage = this.getSecretStorage();
        if (storage) {
            storage.setSecret?.(GITHUB_TOKEN_SECRET_ID, nextToken);
            this.settings.GITHUB_TOKEN = "";
        } else {
            this.settings.GITHUB_TOKEN = nextToken;
        }
        await this.saveSettings();
    }

    public async clearGithubToken(): Promise<void> {
        const storage = this.getSecretStorage();
        try {
            storage?.deleteSecret?.(GITHUB_TOKEN_SECRET_ID);
            storage?.removeSecret?.(GITHUB_TOKEN_SECRET_ID);
            storage?.setSecret?.(GITHUB_TOKEN_SECRET_ID, "");
        } catch (error) {
            this.reportError("clear GitHub token secret failed", error);
        }
        this.settings.GITHUB_TOKEN = "";
        await this.saveSettings();
    }

    // 保存单个插件配置。保留方法名以兼容旧调用点。
    public async savePluginAndExport(pluginId: string) {
        await this.saveSettings();
    }

    public showUpdateProgress(total: number): { dispose: () => void; update: (processed: number, currentId?: string) => void; cancel: () => void; isCancelled: () => boolean } {
        if (this.updateProgressNotice) this.updateProgressNotice.hide();
        this.updateProgressTask?.done();
        const baseText = this.translator.t("通知_检测更新中文案");
        const taskTitle = this.translator.t("任务_检查更新");
        const totalCount = Math.max(total, 1);
        const notice = new Notice(baseText, 0);
        const task = this.tasks.start({ title: `${taskTitle} 0/${totalCount}` });
        this.updateProgressNotice = notice;
        this.updateProgressTask = task;
        let finished = false;
        const update = (p: number, currentId?: string) => {
            const processed = Math.min(p, total);
            notice.setMessage(`${baseText} ${processed}/${total}${currentId ? ` · ${currentId}` : ""}`);
            task.update({ title: `${taskTitle} ${processed}/${totalCount}`, progress: processed / totalCount });
            if (processed >= totalCount && !finished) {
                finished = true;
                task.done();
            }
        };
        update(0);
        return {
            dispose: () => {
                notice.hide();
                if (!finished) task.done();
                if (this.updateProgressNotice === notice) this.updateProgressNotice = null;
                if (this.updateProgressTask === task) this.updateProgressTask = null;
            },
            update,
            cancel: () => undefined,
            isCancelled: () => false
        };
    }

    public getPluginUpdateCheckOptions(): Required<PluginUpdateCheckOptions> {
        return {
            updateCheckMode: this.normalizePluginUpdateCheckMode(this.settings.PLUGIN_UPDATE_CHECK_MODE),
            compatibilityMode: this.normalizeReleaseCompatibilityMode(this.settings.PLUGIN_UPDATE_COMPATIBILITY_MODE),
            updateDelayDays: this.normalizePluginUpdateDelayDays(this.settings.PLUGIN_UPDATE_DELAY_DAYS),
        };
    }

    public async setPluginUpdateCheckOptions(options: PluginUpdateCheckOptions): Promise<void> {
        this.settings.PLUGIN_UPDATE_CHECK_MODE = this.normalizePluginUpdateCheckMode(options.updateCheckMode);
        this.settings.PLUGIN_UPDATE_COMPATIBILITY_MODE = this.normalizeReleaseCompatibilityMode(options.compatibilityMode);
        this.settings.PLUGIN_UPDATE_DELAY_DAYS = this.normalizePluginUpdateDelayDays(options.updateDelayDays);
        await this.saveSettings();
    }

    public async checkUpdatesWithNotice(options: PluginUpdateCheckNoticeOptions = {}): Promise<Record<string, UpdateStatus>> {
        const { onChecked, ...checkOptions } = options;
        const manifests = Object.values(this.appPlugins.manifests).filter((pm: PluginManifest) => pm.id !== this.manifest.id);
        const progress = this.showUpdateProgress(manifests.length);
        let processed = 0;
        try {
            const res = await this.checkUpdates({
                ...checkOptions,
                onProgress: (id?: string) => {
                    processed++;
                    progress.update(processed, id);
                    if (id) onChecked?.(id);
                },
                isCancelled: () => progress.isCancelled()
            });
            return res;
        } finally {
            progress.dispose();
        }
    }

    private async startupCheckForUpdates() {
        if (!featureEnabled(this.settings, 'plugins') || !toolEnabled(this.settings, 'updates') || !this.settings.STARTUP_CHECK_UPDATES) return;
        try {
            const status = await this.checkUpdates();
            if (this.isUnloaded) return;
            const count = Object.entries(status).filter(([id, item]) => item.hasUpdate && !this.updates.muted(id)).length;
            if (count) new Notice(this.translator.t('通知_可更新数量', { count }), 5000);
        } catch (error) { this.reportError("Startup updates failed", error); }
    }

    public async openPluginHistory(pluginId?: string): Promise<void> {
        if (!this.history.available) return;
        const { HistoryModal } = await import('./rollback/history-modal.js');
        if (this.isUnloaded) return;
        new HistoryModal(this.app, this, pluginId).open();
    }

    public async openUpdateRules(pluginId?: string): Promise<void> {
        const { UpdateRulesModal } = await import('./updates/update-rules-modal.js');
        if (this.isUnloaded) return;
        new UpdateRulesModal(this.app, this, pluginId).open();
    }

    public async openBatchUpdates(): Promise<void> {
        if (!featureEnabled(this.settings, 'plugins') || !toolEnabled(this.settings, 'updates')) return;
        const { BatchUpdateModal } = await import('./updates/batch-update-modal.js');
        if (this.isUnloaded) return;
        new BatchUpdateModal(this.app, this).open();
    }

    private sourceHasUpdate(source: BetaSource): boolean {
        return sourceHasConfiguredUpdate(source);
    }

    private getBetaSourcePluginId(source: BetaSource): string {
        const mappedId = Object.entries(this.settings.REPO_MAP || {})
            .find(([, repo]) => sanitizeRepo(repo) === sanitizeRepo(source.repo))?.[0];
        if (mappedId) source.id = mappedId;
        return mappedId || source.id;
    }

    private async refreshBetaSourceInstalledAt(source: BetaSource): Promise<void> {
        const folder = source.type === "plugin"
            ? normalizePath(`${this.app.vault.configDir}/plugins/${this.getBetaSourcePluginId(source)}`)
            : normalizePath(`${this.app.vault.configDir}/themes/${source.id}`);
        try {
            const stat = await this.app.vault.adapter.stat(folder);
            source.installedAt = stat ? (stat.ctime || stat.mtime || undefined) : undefined;
        } catch (error) {
            source.installedAt = undefined;
            this.reportError('Reading a source installation timestamp failed', error);
        }
    }

    private async checkBetaSource(source: BetaSource): Promise<void> {
        if (source.type === 'plugin') {
            this.getBetaSourcePluginId(source);
            await this.updates.checkTracked(source);
            await this.refreshBetaSourceInstalledAt(source);
            return;
        }
        try {
            const versions = await fetchReleaseVersions(this, source.repo);
            const check = syncSourceReleaseCheck(source, versions, source.localVersion);
            if (source.mode === 'frozen' && !source.frozenVersion) source.frozenVersion = check.target?.tag;
            source.lastChecked = Date.now();
            source.error = '';
            await this.refreshBetaSourceInstalledAt(source);
        } catch (error) {
            source.error = error instanceof Error ? error.message : 'Unknown error';
            this.reportError("Theme source check failed", error);
        }
    }

    private async startupCheckBetaSources() {
        if (!this.settings.SOURCE_STARTUP_CHECK_UPDATES) return;

        const sources = (this.settings.BETA_SOURCES || []).filter(s => s.enabled);
        if (sources.length === 0) return;

        for (const source of sources) {
            if (this.isUnloaded) return;
            await this.checkBetaSource(source);
        }

        if (this.isUnloaded) return;
        await this.saveSettings({ captureDevice: false, automatic: true });
        const count = sources.filter(source => this.sourceHasUpdate(source) && (source.type !== 'plugin' || !this.updates.muted(source.id))).length;
        if (count > 0) {
            new Notice(this.translator.t("通知_来源可更新数量", { count }), 5000);
        }
    }

    private async startupMaintainBetaSources() {
        if (!featureEnabled(this.settings, 'install')) return;
        await this.startupCheckBetaSources();
        if (this.isUnloaded) return;
        await this.startupUpdateBetaSources();
    }

    private async startupUpdateBetaSources() {
        if (!this.settings.SOURCE_AUTO_UPDATE) return;
        const sources = (this.settings.BETA_SOURCES || []).filter(source => source.enabled && source.autoUpdate);
        for (const source of sources) {
            if (this.isUnloaded) return;
            try {
                if (source.type === 'plugin') {
                    const id = this.getBetaSourcePluginId(source);
                    if (!this.updates.tracksInstallation(source)) { source.updatePolicyReason = 'source-unavailable'; continue; }
                    const status = await this.updates.check(id, { force: true });
                    if (this.isUnloaded) return;
                    if (status.hasUpdate && status.target && await this.updates.install(id, status, this.updates.muted(id), status.localVersion)) {
                        markSourceInstalledRelease(source, status.target.version, status.target.publishedAt, this.appPlugins.manifests[id]?.version);
                    }
                } else {
                    await this.checkBetaSource(source);
                    if (this.isUnloaded) return;
                    const tag = source.latestReleaseTag || source.latestVersion;
                    if (tag && sourceHasConfiguredUpdate(source) && await installThemeFromGithub(this, source.repo, tag)) markSourceInstalledRelease(source, tag, source.latestReleasePublishedAt, tag);
                }
                await this.refreshBetaSourceInstalledAt(source);
            } catch (error) {
                source.error = error instanceof Error ? error.message : 'Unknown error';
                this.reportError("Source auto update failed", error);
            }
        }
        if (this.isUnloaded) return;
        if (sources.length) await this.saveSettings({ captureDevice: false, automatic: true });
    }

    public ensureBpmTagAndRecords(): boolean {
        const previousStateJson = JSON.stringify({
            TAGS: this.settings.TAGS,
            Plugins: this.settings.Plugins,
        });
        ensureBpmTagExists(this);
        // 确保 BPM 安装的插件拥有标签
        this.settings.BPM_INSTALLED.forEach((id) => {
            const mp = this.settings.Plugins.find(p => p.id === id);
            if (mp) { if (!Array.isArray(mp.tags)) mp.tags = []; if (!mp.tags.includes(BPM_TAG_ID)) mp.tags.push(BPM_TAG_ID); }
        });
        this.settings.Plugins.forEach((plugin) => this.applySpecialPluginTags(plugin));
        const nextStateJson = JSON.stringify({
            TAGS: this.settings.TAGS,
            Plugins: this.settings.Plugins,
        });
        return previousStateJson !== nextStateJson;
    }

    private isEondrPlugin(pluginId: string): boolean {
        const normalizedId = pluginId.trim().toLowerCase();
        if (EONDR_PLUGIN_RULES.some((rule) => rule.id.toLowerCase() === normalizedId)) return true;

        const mappedRepo = sanitizeRepo(this.settings.REPO_MAP?.[pluginId] || "").toLowerCase();
        return Boolean(mappedRepo && (
            mappedRepo.startsWith(`${EONDR_REPO_OWNER}/`)
            || EONDR_PLUGIN_RULES.some((rule) => rule.repo.toLowerCase() === mappedRepo)
        ));
    }

    public applySpecialPluginTags(plugin: ManagerPlugin) {
        if (this.isEondrPlugin(plugin.id) && !plugin.tags.includes(EONDR_PLUGIN_TAG_ID)) {
            plugin.tags.push(EONDR_PLUGIN_TAG_ID);
        }
    }

    private normalizeBuiltinTagNames(): boolean {
        let changed = false;
        const normalize = (id: string, name: string, legacyNames: string[], color: string) => {
            const tag = this.settings.TAGS.find((item) => item.id === id);
            if (!tag) return;
            if (!tag.name || legacyNames.includes(tag.name)) {
                tag.name = name;
                changed = true;
            }
            if (!tag.color) {
                tag.color = color;
                changed = true;
            }
        };

        normalize(BPM_TAG_ID, this.translator.t("标签_BPM安装_名称") || "BPM 安装", [
            "bpm install",
            "bpm安装",
            "BPM Install",
            "BPM Installed",
        ], "#409EFF");
        normalize(BPM_IGNORE_TAG, this.translator.t("标签_BPM忽略_名称") || "BPM 忽略", [
            "BPM Ignore",
            "BPM Ignored",
        ], "#6c757d");
        normalize(EONDR_PLUGIN_TAG_ID, this.translator.t("标签_Eondr插件_名称") || "Eondr 出品", [
            "Eondr Plugin",
            "Eondr Plugins",
            "Eondr",
        ], "#B36BFF");
        return changed;
    }

    // 确保 BPM 自身也存在于插件记录中（用于面板显示）
    public ensureSelfPluginRecord(options: { save?: boolean } = {}): boolean {
        const shouldSave = options.save !== false;
        let changed = false;
        if (!Array.isArray(this.settings.Plugins)) {
            this.settings.Plugins = [];
            changed = true;
        }
        if (!Array.isArray(this.settings.HIDES)) {
            this.settings.HIDES = [];
            changed = true;
        }
        const id = this.manifest.id;
        const existing = this.settings.Plugins.find(p => p.id === id);
        if (this.settings.HIDES?.includes(id)) {
            this.settings.HIDES = this.settings.HIDES.filter(x => x !== id);
            changed = true;
        }
        if (!existing) {
            const record: ManagerPlugin = {
                id,
                name: this.manifest.name,
                desc: this.manifest.description,
                group: "",
                tags: [],
                enabled: true,
                delay: "",
                note: "",
            };
            this.applyManifestMetadata(record, this.manifest);
            this.settings.Plugins.push(record);
            if (shouldSave) void this.saveSettings({ automatic: true }).catch(error => this.reportError('Retaining a plugin record failed', error, true));
            return true;
        }
        const metadataBefore = JSON.stringify(existing);
        this.applyManifestMetadata(existing, this.manifest);
        if (JSON.stringify(existing) !== metadataBefore) changed = true;
        if (!existing.name) {
            existing.name = this.manifest.name;
            changed = true;
        }
        if (!existing.desc) {
            existing.desc = this.manifest.description;
            changed = true;
        }
        if (existing.enabled !== true) {
            existing.enabled = true;
            changed = true;
        }
        if (existing.delay !== "") {
            existing.delay = "";
            changed = true;
        }
        if (changed && shouldSave) void this.saveSettings({ automatic: true }).catch(error => this.reportError('Retaining plugin records failed', error, true));
        return changed;
    }

    private reloadIfCurrentModal() {
        void this.managerModal?.reloadShowData().catch(error => this.reportError('Refreshing the manager view failed', error));
        try {
            // 直接刷新 UI，不需要重新从文件加载，因为内存状态这一刻是最新的
            this.ribbonModal?.display();
        } catch (error) { this.reportError('Refreshing the Ribbon view failed', error); }
    }

    /**
     * 清理 Obsidian Ribbon 内部 items 数组中的 undefined/null 项
     * 防止原生方法遍历时 crash
     * 同时清理重复的 ID，修复切换语言时核心插件图标重复的问题
     * @returns 是否发生了清理（调用方据此决定是否让 Obsidian 重绘）
     */
    public cleanRibbonItems(): boolean {
        const ribbon = this.getLeftRibbon();
        if (!ribbon || !ribbon.items || !Array.isArray(ribbon.items)) return false;

        let cleaned = false;
        const seenIds = new Set<string>();

        // 倒序遍历删除
        for (let i = ribbon.items.length - 1; i >= 0; i--) {
            const item = ribbon.items[i];

            // 删除 null/undefined 项
            if (!item) {
                ribbon.items.splice(i, 1);
                cleaned = true;
                continue;
            }

            // 删除重复 ID 项（保留第一次出现的）
            if (item.id && seenIds.has(item.id)) {
                ribbon.items.splice(i, 1);
                cleaned = true;
                continue;
            }

            if (item.id) {
                seenIds.add(item.id);
            }
        }

        return cleaned;
    }

    // 关闭延时 调用
    public disableDelay(options: { save?: boolean } = {}): boolean {
        const plugins = Object.values(this.appPlugins.manifests).filter((pm: PluginManifest) => pm.id !== this.manifest.id);
        return this.synchronizePlugins(plugins, options);
    }

    // 开启延时 调用
    private isBpmIgnoredPlugin(pluginId: string): boolean {
        return Boolean(this.settings.Plugins.find(plugin => plugin.id === pluginId)?.tags?.includes(BPM_IGNORE_TAG));
    }

    private isInstantLoadPlugin(pluginId: string): boolean {
        return this.settings.Plugins.find(plugin => plugin.id === pluginId)?.delay === BPM_INSTANT_DELAY_ID;
    }

    private getDelayManagedPluginManifests(): PluginManifest[] {
        return Object.values(this.appPlugins.manifests)
            .filter((pm: PluginManifest) => pm.id !== this.manifest.id && !this.isBpmIgnoredPlugin(pm.id));
    }

    public enableDelay(options: { save?: boolean } = {}): boolean {
        const plugins = Object.values(this.appPlugins.manifests).filter((pm: PluginManifest) => pm.id !== this.manifest.id);
        // 同步插件
        const changed = this.synchronizePlugins(plugins, options);
        // 先算清「谁、最早何时」，再由 drainDelayQueue 串行排空、逐个确认启动结果
        this.lastDelayStartReport = [];
        this.delayQueue = this.buildDelayQueue(Date.now());
        // onload schedules draining only after initialization and its final settings save.
        return changed;
    }

    // 为所有插件启动延迟
    public async enableDelaysForAllPlugins() {
        // 获取所有插件
        const plugins = Object.values(this.appPlugins.manifests).filter((pm: PluginManifest) => pm.id !== this.manifest.id);
        // 同步插件
        this.synchronizePlugins(plugins);

        for (const plugin of this.getDelayManagedPluginManifests()) {
            if (this.onDemand?.configured(plugin.id) || this.isInstantLoadPlugin(plugin.id)) continue;
            // 插件状态
            const isEnabled = this.appPlugins.enabledPlugins.has(plugin.id);
            if (isEnabled) {
                // 1. 关闭插件
                await this.appPlugins.disablePluginAndSave(plugin.id);
                // 2. 开启插件
                await this.appPlugins.enablePlugin(plugin.id);
                // 3. 切换配置状态
                const mp = this.settings.Plugins.find(p => p.id === plugin.id);
                if (mp) mp.enabled = true;
                // 4. 保存状态
                await this.saveSettings();
            } else {
                // 1. 切换配置文件
                const mp = this.settings.Plugins.find(p => p.id === plugin.id);
                if (mp) mp.enabled = false;
                // 2. 保存状态
                await this.saveSettings();
            }
        }

        // 批量启停后可能出现新图标，登记一次（显隐与顺序由原生状态自行维持）
        if (this.isRibbonManagerEnabled()) this.applyRibbonSettings();
    }

    /**
     * 关闭延时启动：把被延迟的插件交回 Obsidian 本体托管
     * （disable 再 enableAndSave，使它们进入 community-plugins.json 并由 Obsidian 负责启动）
     *
     * 这是延时开关「关闭」时的专用交接路径，**只允许由设置里的延时开关调用**。
     * 绝不可在 onunload 中调用：卸载分不清「退出 App / 重载插件 / 用户停用 BPM」，
     * 会把用户配置改写掉并让延时启动失效（历史缺陷，详见 onunload 注释）。
     *
     * 与之对称的是 enableDelaysForAllPlugins（开关「开启」时把插件移出该文件并改用运行时延迟启动），
     * 二者共同维持不变量：community-plugins.json 的内容 ↔ 延时开关状态。
     */
    public async disableDelaysForAllPlugins() {
        const plugins = this.getDelayManagedPluginManifests();
        for (const pm of plugins) {
            if (this.onDemand?.configured(pm.id) || this.isInstantLoadPlugin(pm.id)) continue;
            const plugin = this.settings.Plugins.find(p => p.id === pm.id)
            if (plugin) {
                if (plugin.enabled) {
                    await this.appPlugins.disablePlugin(pm.id);
                    await this.appPlugins.enablePluginAndSave(pm.id);
                }
            }
        }

        if (this.isRibbonManagerEnabled()) this.applyRibbonSettings();
    }

    // ==================== 延时启动：建队列 → 串行排空 ====================

    /**
     * 构建延时启动队列
     *
     * 取代旧的「每个插件一个独立 setTimeout」。旧写法下延迟档位只是三波惊群：
     * 同档的插件在同一宏任务批次里全部 `enablePlugin()`，0 秒档实测 18 个插件
     * 共 24 MB 的 main.js 要在启动窗口内连续编译求值，中间不让出主线程。
     *
     * 这里只负责把「要启动谁、最早何时启动」算清楚并排序，
     * 真正的启动与节奏交给 drainDelayQueue。
     *
     * @param now 建队列的基准时刻，各档 earliestAt 由此换算
     */
    private buildDelayQueue(now: number): DelayQueueItem[] {
        const items: DelayQueueItem[] = [];
        for (const plugin of this.getDelayManagedPluginManifests()) {
            if (plugin.id === this.manifest.id || (Platform.isMobileApp && plugin.isDesktopOnly)) continue;
            const record = this.settings.Plugins.find(p => p.id === plugin.id);
            if (!record || !record.enabled || record.delay === BPM_INSTANT_DELAY_ID || this.onDemand?.configured(plugin.id)) continue;

            const delay = this.settings.DELAYS.find(item => item.id === record.delay);
            // delay 为空档或指向不存在的档位时回落 0（与旧行为一致，档位语义归配置层）
            const seconds = delay ? delay.time : 0;
            items.push({ id: plugin.id, earliestAt: now + seconds * 1000 });
        }
        // 按最早启动时刻升序；同刻保持 manifest 原有顺序（Array.sort 是稳定的）
        items.sort((a, b) => a.earliestAt - b.earliestAt);
        return items;
    }

    /** 队列中尚未启动的插件还需要的最大秒数；用于倒计时提示。 */
    private delayWaitSeconds(): number {
        const now = Date.now();
        let max = 0;
        for (const item of this.delayQueue) {
            if (this.appPlugins.plugins?.[item.id]) continue;
            max = Math.max(max, Math.ceil(Math.max(0, item.earliestAt - now) / 1000));
        }
        return max;
    }

    /**
     * 显示延迟启动倒计时。默认关闭：延迟启动或提示开关任一关闭都不显示。
     * info 可含 {seconds}，秒数由提示模板统一替换。
     */
    public showDelayWaitNotice(seconds: number, info?: string, template?: string): void {
        if (!this.settings.DELAY || !this.settings.DELAY_WAIT_MESSAGE || seconds <= 0) return;
        this.delayWaitNotice ??= new DelayWaitNotice((key, vars) => this.translator.t(key, vars));
        this.delayWaitNotice.start(seconds, info ?? this.delayWaitMessageInfo(), template ?? '');
    }
    private delayWaitMessageInfo(): string {
        const custom = (this.settings.DELAY_WAIT_MESSAGE_TEXT || "").trim();
        return custom || this.translator.t('延迟_等待_名称');
    }
    /** 自定义文案含 {seconds} 时作为完整模板使用。 */
    private delayWaitTemplate(): string {
        const custom = (this.settings.DELAY_WAIT_MESSAGE_TEXT || "").trim();
        return custom.includes('{seconds}') ? custom : '';
    }
    private delayWaitExtraSeconds(): number {
        const value = Number(this.settings.DELAY_WAIT_MESSAGE_EXTRA_SECONDS);
        return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
    }
    public hideDelayWaitNotice(): void { this.delayWaitNotice?.finish(); }

    /**
     * 串行排空延时启动队列（严格串行 + 帧让出）
     *
     * 每次只启动一个插件，等它真正落定（成功 / 跳过 / 失败）后让出一帧，
     * 再取下一个。这样主线程不会同时面对十几个 multi-MB 包的编译求值，
     * Obsidian 在整个加载过程里保持可交互。
     *
     * 延迟档位仍是 earliestAt（保住「按延迟配置在指定秒数后启用」的语义），
     * 队列只负责节奏与确认。
     */
    private collectSidebarLeafCounts(): Map<string, number> {
        const counts = new Map<string, number>();
        const workspace = this.app?.workspace;
        if (!workspace) return counts;
        workspace.iterateAllLeaves((leaf) => {
            const root = leaf.getRoot();
            if (root !== workspace.leftSplit && root !== workspace.rightSplit) return;
            const viewType = leaf.getViewState()?.type;
            if (!viewType || viewType === 'empty' || viewType === 'markdown') return;
            const key = `${root === workspace.leftSplit ? 'left' : 'right'}:${viewType}`;
            counts.set(key, (counts.get(key) ?? 0) + 1);
        });
        return counts;
    }

    private deduplicateSidebarLeaves(beforeCounts: Map<string, number>): void {
        const workspace = this.app?.workspace;
        if (!workspace) return;
        const leavesByKey = new Map<string, WorkspaceLeaf[]>();
        workspace.iterateAllLeaves((leaf) => {
            const root = leaf.getRoot();
            if (root !== workspace.leftSplit && root !== workspace.rightSplit) return;
            const viewType = leaf.getViewState()?.type;
            if (!viewType || viewType === 'empty' || viewType === 'markdown') return;
            const key = `${root === workspace.leftSplit ? 'left' : 'right'}:${viewType}`;
            const list = leavesByKey.get(key) ?? [];
            list.push(leaf);
            leavesByKey.set(key, list);
        });
        for (const [key, leaves] of leavesByKey) {
            const prior = beforeCounts.get(key) ?? 0;
            // 仅当延迟启动前该侧边栏已存在同类型标签页，且启动后数量增加时，移除多余的重复标签页。
            if (prior > 0 && leaves.length > prior) {
                for (let i = prior; i < leaves.length; i++) {
                    leaves[i].detach();
                }
            }
        }
    }

    private async drainDelayQueue(): Promise<void> {
        if (this.delayQueueRunning) return;
        this.delayQueueRunning = true;
        const sidebarBefore = this.collectSidebarLeafCounts();

        try {
            while (this.delayQueue.length > 0) {
                if (this.isUnloaded) return;

                const item = this.delayQueue[0];
                const wait = item.earliestAt - Date.now();
                if (wait > 0) {
                    await this.delaySleep(wait);
                    if (this.isUnloaded) return;
                }

                if (this.isUnloaded || this.delayQueue[0] !== item) continue;
                this.delayQueue.shift();
                const record = this.settings.Plugins.find(plugin => plugin.id === item.id);
                if (!record?.enabled || this.isBpmIgnoredPlugin(item.id) || this.onDemand?.configured(item.id)) continue;
                const result = await this.startPluginQueued(item.id);
                this.lastDelayStartReport.push(result);

                if (this.isUnloaded) return;
                if (result.ok) {
                    this.deduplicateSidebarLeaves(sidebarBefore);
                }
                // 插件的 onload 里才注册 ribbon 图标，等它落定再补一次登记；
                // 走防抖器，避免几十个插件连打 ribbon 重绘与 workspace.json 落盘
                if (result.ok && this.isRibbonManagerEnabled()) {
                    this.scheduleRibbonApply("plugin-enabled:" + item.id);
                }

                // 帧让出：把下一帧交还给渲染与输入，再开始下一个插件
                await this.yieldToMainThread();
            }
        } finally {
            this.delayQueueRunning = false;
        }

        if (!this.isUnloaded) {
            this.deduplicateSidebarLeaves(sidebarBefore);
        }
        this.reportDelayStartSummary();
    }

    /**
     * 单个插件的延时启动：算清「是否真的起来了」，失败隔离并留痕
     *
     * 判定成功的唯一标准：实例在，且 Obsidian 原生加载标记 `_loaded` 没说它没加载完。
     * `enablePlugin` 的 boolean 返回值单独记录 —— false 只表示「已在运行 / manifest 缺失」，
     * 不等于失败。
     */
    private async startPluginQueued(id: string): Promise<DelayStartResult> {
        try {
            const started = await this.appPlugins.enablePlugin(id);
            const instance = this.appPlugins.plugins?.[id];
            const loaded = instance?._loaded;
            const ok = Boolean(instance) && loaded !== false;
            return { id, ok, started: Boolean(started), loaded: loaded ?? null, error: "" };
        } catch (error) {
            const message = errorMessage(error);
            // 严禁静默吞异常：单个插件失败必须留痕，且不能拖垮整条队列
            this.reportError(`Delayed plugin start failed: ${id}`, error);
            return { id, ok: false, started: false, loaded: null, error: message };
        }
    }

    /**
     * 睡到指定时刻；可被 cancelDelayQueue 打断。
     * 打断时必须 resolve 而不是只清定时器 —— 否则 await 永不返回，
     * 排空循环会挂在 `delayQueueRunning = true` 上泄漏。
     */
    private delaySleep(ms: number): Promise<void> {
        return new Promise((resolve) => {
            const finish = () => {
                this.delaySleepTimer = null;
                this.delaySleepResolve = null;
                resolve();
            };
            this.delaySleepResolve = finish;
            this.delaySleepTimer = window.setTimeout(finish, ms);
        });
    }

    /**
     * 让出主线程一帧（带兜底）
     * requestAnimationFrame 在窗口最小化 / 离屏时不触发（无帧即无回调），
     * 没有兜底会把整个启动队列卡死，所以超时后直接放行。
     * 同样支持 cancelDelayQueue 打断（打断即放行，不阻塞卸载）。
     */
    private yieldToMainThread(): Promise<void> {
        return new Promise((resolve) => {
            let settled = false;
            const finish = () => {
                if (settled) return;
                settled = true;
                if (this.delayYieldTimer !== null) {
                    window.clearTimeout(this.delayYieldTimer);
                    this.delayYieldTimer = null;
                }
                if (this.delayYieldFrame !== null) {
                    window.cancelAnimationFrame(this.delayYieldFrame);
                    this.delayYieldFrame = null;
                }
                this.delayYieldResolve = null;
                resolve();
            };
            this.delayYieldResolve = finish;
            this.delayYieldTimer = window.setTimeout(finish, DELAY_YIELD_TIMEOUT_MS);
            if (typeof window.requestAnimationFrame === "function") {
                this.delayYieldFrame = window.requestAnimationFrame(finish);
            } else {
                finish();
            }
        });
    }

    /**
     * 打断队列：放行挂起的休眠/让出，清空待启动项，让排空循环尽快退出。
     * 只放行不悬置 —— 排空循环靠 `isUnloaded` 决定是否继续取下一项。
     */
    private cancelDelayQueue(): void {
        const sleep = this.delaySleepResolve;
        const yieldNext = this.delayYieldResolve;
        this.delaySleepResolve = null;
        this.delayYieldResolve = null;
        if (this.delaySleepTimer !== null) {
            window.clearTimeout(this.delaySleepTimer);
            this.delaySleepTimer = null;
        }
        if (this.delayYieldTimer !== null) {
            window.clearTimeout(this.delayYieldTimer);
            this.delayYieldTimer = null;
        }
        if (this.delayYieldFrame !== null) {
            window.cancelAnimationFrame(this.delayYieldFrame);
            this.delayYieldFrame = null;
        }
        this.delayQueue = [];
        sleep?.();
        yieldNext?.();
    }

    /** 失败集中提示；诊断细节仅在调试模式输出 / Summarize failures without noisy progress logs. */
    private reportDelayStartSummary(): void {
        const failed = this.lastDelayStartReport.filter(result => !result.ok);
        if (!failed.length || this.isUnloaded) return;
        this.reportError('Some delayed plugins did not start', failed.map(result => ({ id: result.id, error: result.error, loaded: result.loaded })));
        new Notice(this.translator.t('设备_插件失败', { names: failed.map(result => result.id).join(', ') }), 10_000);
    }

    // 同步插件到配置文件
    /** 名称与描述默认跟随清单；用户改过则保留，并把最新清单值记为来源。
     * Names and descriptions follow the manifest unless the user edited them. */
    private applyManifestMetadata(record: ManagerPlugin, manifest: PluginManifest): void {
        const name = manifest.name || manifest.id;
        const description = manifest.description || '';
        // 旧记录没有来源标记，无法分辨别名与旧缓存；按清单名优先迁移一次。
        // Legacy records cannot distinguish an alias from stale cache, so adopt once.
        if (record.manifestName === undefined || record.name === record.manifestName) record.name = name;
        record.manifestName = name;
        if (record.manifestDescription === undefined || record.desc === record.manifestDescription) record.desc = description;
        record.manifestDescription = description;
    }

    public synchronizePlugins(p1: PluginManifest[], options: { save?: boolean; prune?: boolean } = {}): boolean {
        const previousStateJson = JSON.stringify({
            Plugins: this.settings.Plugins,
            HIDES: this.settings.HIDES,
        });
        const shouldSave = options.save !== false;
        const manifestIds = new Set(p1.map((plugin) => plugin.id));
        const bpmInstalledIds = new Set(this.settings.BPM_INSTALLED || []);
        // 清单可能只是暂时不完整（移动端同步/目录尚未就绪）；默认保留孤立记录，
        // 只有显式卸载才裁剪，避免把整张插件配置当作“已卸载”清空。
        // A manifest list can be temporarily partial; keep orphan records unless explicitly pruning.
        const nextPlugins = options.prune
            ? this.settings.Plugins.filter((plugin) => plugin.id === this.manifest.id || manifestIds.has(plugin.id))
            : [...this.settings.Plugins];
        const pluginSettingsById = new Map(nextPlugins.map((plugin) => [plugin.id, plugin]));

        p1.forEach(p1Item => {
            let mp = pluginSettingsById.get(p1Item.id);
            if (!mp) {
                const isEnabled = this.appPlugins.enabledPlugins.has(p1Item.id);
                mp = {
                    'id': p1Item.id,
                    'name': p1Item.name,
                    'desc': p1Item.description,
                    'group': '',
                    'tags': [],
                    'enabled': isEnabled,
                    'delay': '',
                    'note': ''
                };
                nextPlugins.push(mp);
                pluginSettingsById.set(p1Item.id, mp);
            }
            // 同步文件可能只写入了部分字段；补齐后再参与投影与延迟队列。
            // Partially synced records must be repaired before projection or delay scheduling.
            if (typeof mp.name !== 'string' || !mp.name) mp.name = p1Item.name || p1Item.id;
            if (typeof mp.desc !== 'string') mp.desc = p1Item.description || '';
            for (const key of ['group', 'delay', 'note'] as const) if (typeof mp[key] !== 'string') mp[key] = '';
            if (!Array.isArray(mp.tags)) mp.tags = [];
            if (typeof mp.enabled !== 'boolean') mp.enabled = this.appPlugins.enabledPlugins.has(p1Item.id);
            this.applyManifestMetadata(mp, p1Item);
            if (bpmInstalledIds.has(p1Item.id) && !mp.tags.includes(BPM_TAG_ID)) {
                mp.tags.push(BPM_TAG_ID);
            }
            this.applySpecialPluginTags(mp);
        });
        this.settings.Plugins = nextPlugins;
        // BPM 自身保持启用且不允许延迟
        this.ensureSelfPluginRecord({ save: false });
        const nextStateJson = JSON.stringify({
            Plugins: this.settings.Plugins,
            HIDES: this.settings.HIDES,
        });
        const changed = previousStateJson !== nextStateJson;
        if (changed && shouldSave) void this.saveSettings({ automatic: true }).catch(error => this.reportError('Retaining plugin records failed', error, true));
        return changed;
    }

    // 工具函数
    public createTag(text: string, color: string, type: string) {
        const tag = createSpan({
            text: text,
            cls: 'manager-tag',
        })
        this.applyTagStyle(tag, color, type);
        return tag;
    }
    public applyTagStyle(element: HTMLElement, color: string, type: string): void {
        applyTagStyle(element, color, type);
    }
    public hexToRgbArray(hex: string) {
        const rgb = parseInt(hex.slice(1), 16);
        const r = (rgb >> 16);
        const g = ((rgb >> 8) & 0x00FF);
        const b = (rgb & 0x0000FF);
        return [r, g, b];
    }

    // 获取 Obsidian 当前语言（兼容旧版类型定义）
    public getAppLanguage(): string {
        // Obsidian 1.8.7+ 的官方 getLanguage() 返回界面语言；旧版本没有该 API，
        // 按内部状态与浏览器语言依次回退。
        // Obsidian 1.8.7+ exposes getLanguage(); older versions fall back through internals.
        const official = requireApiVersion('1.8.7') ? getLanguage() : undefined;
        const appWithInternals = this.app as ObsidianAppWithInternals;
        const langCandidates: (string | undefined)[] = [
            official,
            appWithInternals.i18n?.locale,
            appWithInternals.i18n?.lang,
            appWithInternals.i18n?.language,
            (window as WindowWithMoment).moment?.locale?.(),
            window.navigator.language,
        ];
        const picked = langCandidates.find((l) => typeof l === "string" && l.length > 0) || "en";
        const lower = picked.toLowerCase().replace('_', '-');
        const map: Record<string, string> = {
            'en': 'en',
            'en-gb': 'en',
            'zh': 'zh-cn',
            'zh-cn': 'zh-cn',
            'zh-tw': 'zh-cn',
            'ru': 'ru',
            'ja': 'ja',
            'ko': 'ko',
            'fr': 'fr',
            'es': 'es',
        };
        return map[lower] || map[lower.split('-')[0]] || 'en';
    }

    // 版本比较：>0 表示 a>b
    private compareVersions(a = "0.0.0", b = "0.0.0"): number {
        const normalize = (value: string) => value
            .trim()
            .replace(/^v(?=\d)/i, "")
            .split(/[.+-]/)
            .map((part) => {
                const parsed = Number.parseInt(part, 10);
                return Number.isFinite(parsed) ? parsed : 0;
            });
        const pa = normalize(a);
        const pb = normalize(b);
        const len = Math.max(pa.length, pb.length);
        for (let i = 0; i < len; i++) {
            const ai = pa[i] || 0;
            const bi = pb[i] || 0;
            if (ai > bi) return 1;
            if (ai < bi) return -1;
        }
        return 0;
    }

    private normalizePluginUpdateCheckMode(value?: string | null): PluginUpdateCheckMode {
        return value === "version" ? "version" : "release";
    }

    private normalizeReleaseCompatibilityMode(value?: string | null): ReleaseCompatibilityMode {
        return value === "all" ? "all" : "compatible";
    }

    private normalizePluginUpdateDelayDays(value: unknown): number {
        const days = Math.floor(Number(value));
        return Number.isFinite(days) && days > 0 ? days : 0;
    }

    public async checkUpdates(opts?: PluginUpdateCheckRunOptions): Promise<Record<string, UpdateStatus>> {
        return this.updates.checkAll(opts);
    }

    public async checkUpdateForPlugin(pluginId: string, options?: PluginUpdateCheckOptions): Promise<UpdateStatus | null> {
        return this.appPlugins.manifests[pluginId] ? this.updates.check(pluginId, options) : null;
    }

    public async fetchOfficialStats(): Promise<Record<string, string>> {
        const entries = await this.fetchOfficialStatsEntries();
        const result: Record<string, string> = {};
        for (const [id, entry] of Object.entries(entries)) { const version = this.getLatestVersionFromStats(entry); if (version) result[id] = version; }
        return result;
    }

    private async fetchOfficialStatsEntries(): Promise<Record<string, CommunityPluginStatsEntry>> {
        if (this.officialStatsCache && Date.now() - this.officialStatsCache.at < 5 * 60 * 1000) return this.officialStatsCache.entries;
        const url = "https://raw.githubusercontent.com/obsidianmd/obsidian-releases/master/community-plugin-stats.json";
        try {
            const res = await requestUrl({ url: resolveGithubUrl(this, url), throw: false });
            assertHttpSuccess(res);
            const json: unknown = res.json;
            if (!isRecord(json)) throw new Error('Invalid community plugin statistics');
            const entries: Record<string, CommunityPluginStatsEntry> = {};
            for (const [id, candidate] of Object.entries(json)) {
                if (!isRecord(candidate)) continue;
                const entry: CommunityPluginStatsEntry = {};
                for (const [version, count] of Object.entries(candidate)) {
                    if (typeof count === 'string' || typeof count === 'number' && Number.isFinite(count)) entry[version] = count;
                }
                entries[id] = entry;
            }
            this.officialStatsCache = { at: Date.now(), entries };
            return entries;
        } catch (e) {
            this.reportError('Fetching community plugin statistics failed', e);
            return {};
        }
    }

    public async fetchOfficialReleaseVersions(id: string, repo: string): Promise<ReleaseVersion[]> {
        const entries = await this.fetchOfficialStatsEntries();
        return entries[id] ? enrichStatisticsVersions(this, repo, this.releaseVersionsFromStats(entries[id])) : [];
    }

    private releaseVersionsFromStats(entry: CommunityPluginStatsEntry): ReleaseVersion[] {
        const versions = Object.keys(entry || {})
            .filter(key => key !== "downloads" && key !== "updated" && typeof entry[key] !== "undefined")
            .sort((a, b) => this.compareVersions(b, a));
        const updated = Number(entry.updated);
        const publishedAt = Number.isFinite(updated) && updated > 0 ? new Date(updated).toISOString() : undefined;
        return versions.map((version, index) => ({
            version,
            prerelease: false,
            publishedAt: index === 0 ? publishedAt : undefined,
            isGithubLatest: index === 0,
            compatibilityChecked: false,
        }));
    }

    private getLatestVersionFromStats(entry: CommunityPluginStatsEntry): string | null {
        const versions = Object.keys(entry || {}).filter(k => k !== "downloads" && k !== "updated");
        if (versions.length === 0) return null;
        let latest = versions[0];
        for (const v of versions) {
            if (this.compareVersions(v, latest) > 0) latest = v;
        }
        return latest;
    }

    public async downloadUpdate(pluginId: string, version?: string): Promise<boolean> {
        try {
            const status = await this.updates.check(pluginId);
            if (version) {
                const release = status.versions?.find(item => item.version === version);
                if (!release) throw new Error(this.updates.reasonText(status.reason || 'metadata-unavailable'));
                status.target = release;
            }
            const ok = await this.updates.install(pluginId, status);
            if (ok) {
                this.managerModal?.refreshPluginCard(pluginId, { allowReload: true });
                void this.updates.check(pluginId).then(() => this.managerModal?.refreshPluginCard(pluginId, { allowReload: false }))
                    .catch(error => { this.reportError("Post-install check failed", error); });
            }
            return ok;
        } catch (error) {
            this.reportError("Plugin update failed", error);
            new Notice(error instanceof Error ? error.message : this.translator.t('安装_错误_通用'));
            return false;
        }
    }

    /**
     * 生成自动配色，使用“黄金角”分布避免颜色过于接近。
     * existingColors: 已存在的颜色列表，用于避免重复/过近。
     */
    public generateAutoColor(existingColors: string[] = []): string {
        const baseHue = (existingColors.length * 137.508) % 360;
        let hue = baseHue;
        const saturation = 68;
        const lightness = 60;

        const isClose = (hex: string) => {
            const [r, g, b] = this.hexToRgbArray(hex);
            for (const c of existingColors) {
                const [cr, cg, cb] = this.hexToRgbArray(c);
                const dist = Math.sqrt(
                    Math.pow(r - cr, 2) + Math.pow(g - cg, 2) + Math.pow(b - cb, 2)
                );
                if (dist < 60) return true; // 阈值越小，颜色越分散
            }
            return false;
        };

        for (let i = 0; i < Math.max(existingColors.length + 6, 12); i++) {
            const hex = this.hslToHex(hue, saturation, lightness);
            if (!isClose(hex)) return hex;
            hue = (hue + 27) % 360; // 继续偏移尝试
        }
        // 兜底
        return '#A079FF';
    }

    private hslToHex(h: number, s: number, l: number): string {
        s /= 100;
        l /= 100;
        const k = (n: number) => (n + h / 30) % 12;
        const a = s * Math.min(l, 1 - l);
        const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
        const r = Math.round(255 * f(0));
        const g = Math.round(255 * f(8));
        const b = Math.round(255 * f(4));
        return `#${((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1).toUpperCase()}`;
    }

}
