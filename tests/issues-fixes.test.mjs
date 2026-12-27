import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

async function loadTs(entryCode) {
    const built = await build({
        stdin: { contents: entryCode, resolveDir: process.cwd(), loader: 'ts' },
        bundle: true,
        format: 'cjs',
        platform: 'node',
        external: ['obsidian'],
        write: false,
        logLevel: 'silent',
    });
    const mod = { exports: {} };
    const req = (id) => {
        if (id === 'obsidian') {
            return {
                Platform: { isMobileApp: false },
                normalizePath: (p) => String(p).replace(/\\/g, '/').replace(/\/+/g, '/'),
                Notice: class {},
                Modal: class {},
                ButtonComponent: class {},
                setIcon: () => {},
            };
        }
        throw new Error(`Unexpected require: ${id}`);
    };
    new Function('module', 'exports', 'require', built.outputFiles[0].text)(mod, mod.exports, req);
    return mod.exports;
}

test('#98 OverviewState uses enablePluginAndSave/disablePluginAndSave for BPM_INSTANT_DELAY_ID under DELAY mode', async () => {
    const { OverviewState } = await loadTs("export * from './src/overview-state';");
    const { BPM_INSTANT_DELAY_ID } = await loadTs("export * from './src/data/types';");
    const calls = [];
    const manager = {
        manifest: { id: 'better-plugins-manager' },
        settings: {
            DELAY: true,
            Plugins: [
                { id: 'alpha', enabled: false, delay: BPM_INSTANT_DELAY_ID, tags: [] },
                { id: 'beta', enabled: true, delay: 'd1', tags: [] },
            ],
        },
        devices: {
            data: { enabled: false },
            boundPresetId: 'desktop',
            isProjectingForeign: () => false,
        },
        appPlugins: {
            manifests: { alpha: { id: 'alpha' }, beta: { id: 'beta' } },
            enablePlugin: async (id) => { calls.push(['enable', id]); },
            disablePlugin: async (id) => { calls.push(['disable', id]); },
            enablePluginAndSave: async (id) => { calls.push(['enableAndSave', id]); },
            disablePluginAndSave: async (id) => { calls.push(['disableAndSave', id]); },
        },
        translator: { t: (k) => k },
        saveSettings: async () => { calls.push(['saveSettings']); },
    };
    const overview = new OverviewState(manager);

    // Enabling an instant-load plugin under DELAY mode writes to community-plugins.json
    await overview.setPluginState('alpha', { enabled: true });
    assert.deepEqual(calls, [['enableAndSave', 'alpha'], ['saveSettings']]);

    // Switching an already-enabled delayed plugin to instant-load adds it to community-plugins.json
    calls.length = 0;
    await overview.setPluginState('beta', { delay: BPM_INSTANT_DELAY_ID });
    assert.deepEqual(calls, [['enableAndSave', 'beta'], ['saveSettings']]);

    // Switching back from instant-load to delayed removes it from community-plugins.json and keeps it running
    calls.length = 0;
    await overview.setPluginState('beta', { delay: 'd1' });
    assert.deepEqual(calls, [['disableAndSave', 'beta'], ['enable', 'beta'], ['saveSettings']]);
});

test('#84 TroubleshootAlgorithm keeps pinnedPlugins enabled during initial disable and bisect steps', async () => {
    const { TroubleshootAlgorithm } = await loadTs("export * from './src/troubleshoot/troubleshoot-algorithm';");
    const enabledSet = new Set(['pinned-a', 'suspect-1', 'suspect-2', 'suspect-3']);
    const manager = {
        manifest: { id: 'better-plugins-manager' },
        settings: {
            DELAY: false,
            Plugins: Array.from(enabledSet).map((id) => ({ id, enabled: true })),
        },
        appPlugins: {
            manifests: Object.fromEntries(Array.from(enabledSet).map((id) => [id, { id, name: id }])),
            enabledPlugins: enabledSet,
            enablePluginAndSave: async (id) => { enabledSet.add(id); },
            disablePluginAndSave: async (id) => { enabledSet.delete(id); },
        },
        translator: { t: (k) => k },
        saveSettings: async () => {},
        isRibbonManagerEnabled: () => false,
        applyRibbonSettings: () => {},
    };
    const algo = new TroubleshootAlgorithm({}, manager);
    const state = algo.initState(['pinned-a']);
    assert.deepEqual(state.pinnedPlugins, ['pinned-a']);
    assert.deepEqual(state.suspectPool, ['suspect-1', 'suspect-2', 'suspect-3']);

    // Initial confirm disables all suspects, but pinned-a MUST remain enabled
    await algo.startTroubleshoot(state);
    assert.equal(enabledSet.has('pinned-a'), true);
    assert.equal(enabledSet.has('suspect-1'), false);
    assert.equal(enabledSet.has('suspect-2'), false);
    assert.equal(enabledSet.has('suspect-3'), false);

    // Next step (problem gone -> test first half) keeps pinned-a enabled alongside first half
    await algo.executeNextStep(state, false);
    assert.equal(enabledSet.has('pinned-a'), true);
    assert.equal(enabledSet.has('suspect-1'), true);
});

test('#56 LocalStateStore isolates local-only BPM settings per vault', async () => {
    const { LocalStateStore } = await loadTs("export * from './src/storage/local-state';");
    const { LOCAL_ONLY_STORAGE_KEY, LOCAL_ONLY_SETTINGS_DATA_KEY } = await loadTs("export * from './src/settings/config-mode';");
    const backing = new Map();
    const browserStorage = () => ({
        getItem: (k) => (backing.has(k) ? backing.get(k) : null),
        setItem: (k, v) => { backing.set(k, v); },
        removeItem: (k) => { backing.delete(k); },
    });
    const vaultA = new LocalStateStore({ app: { vault: { getName: () => 'VaultA', configDir: '.obsidian' } }, manifest: { id: 'bpm' } }, browserStorage);
    const vaultB = new LocalStateStore({ app: { vault: { getName: () => 'VaultB', configDir: '.obsidian' } }, manifest: { id: 'bpm' } }, browserStorage);

    vaultA.saveLocalStorage(LOCAL_ONLY_STORAGE_KEY, 'on');
    vaultA.saveLocalStorage(LOCAL_ONLY_SETTINGS_DATA_KEY, { LANGUAGE: 'zh_cn', DELAY: true });
    vaultB.saveLocalStorage(LOCAL_ONLY_STORAGE_KEY, 'off');

    assert.equal(vaultA.loadLocalStorage(LOCAL_ONLY_STORAGE_KEY), 'on');
    assert.equal(vaultB.loadLocalStorage(LOCAL_ONLY_STORAGE_KEY), 'off');
    assert.deepEqual(vaultA.loadLocalStorage(LOCAL_ONLY_SETTINGS_DATA_KEY), { LANGUAGE: 'zh_cn', DELAY: true });
    assert.equal(vaultB.loadLocalStorage(LOCAL_ONLY_SETTINGS_DATA_KEY), null);
});

test('#65 ProjectPluginRuntime enables/disables bound plugin groups when switching project folders', async () => {
    const { ProjectPluginRuntime, normalizeFolderPath, findSubfolderConflict, matchProjectBinding } = await loadTs("export * from './src/project-plugins';");
    assert.equal(normalizeFolderPath('/Archived\\Folder A/'), 'Archived/Folder A');

    const bindings = [
        { id: 'b1', folder: 'Archived/Folder A', groupId: 'g1' },
        { id: 'b2', folder: 'Work/Code', groupId: 'g2' },
    ];
    assert.equal(findSubfolderConflict(bindings, 'Archived/Folder A/Sub')?.id, 'b1');
    assert.equal(findSubfolderConflict(bindings, 'Archived')?.id, 'b1');
    assert.equal(findSubfolderConflict(bindings, 'Personal/Notes'), undefined);
    assert.equal(matchProjectBinding(bindings, 'Archived/Folder A/note.md')?.id, 'b1');

    const running = {};
    const events = [];
    const manager = {
        manifest: { id: 'better-plugins-manager' },
        settings: {
            DEBUG: false,
            PROJECT_PLUGINS: { enabled: true, bindings },
            Plugins: [
                { id: 'csv-viz', group: 'g1', tags: [] },
                { id: 'git-tool', group: 'g2', tags: [] },
            ],
        },
        appPlugins: {
            manifests: { 'csv-viz': { id: 'csv-viz' }, 'git-tool': { id: 'git-tool' } },
            plugins: running,
            enablePlugin: async (id) => { running[id] = {}; events.push(['enable', id]); },
            disablePlugin: async (id) => { delete running[id]; events.push(['disable', id]); },
        },
    };
    const runtime = new ProjectPluginRuntime(manager);
    await runtime.handleFilePath('Archived/Folder A/report.md');
    assert.deepEqual(events, [['enable', 'csv-viz']]);

    events.length = 0;
    await runtime.handleFilePath('Work/Code/index.md');
    assert.deepEqual(events, [['disable', 'csv-viz'], ['enable', 'git-tool']]);

    events.length = 0;
    await runtime.handleFilePath('Daily/2026-12-27.md');
    assert.deepEqual(events, [['disable', 'git-tool']]);
});

test('#90 discover extras: author browsing, download history snapshots, trend analysis, and filter presets', async () => {
    const {
        collectAuthors,
        filterByAuthor,
        recordDownloadSnapshots,
        computeDownloadTrend,
        upsertFilterPreset,
        removeFilterPreset,
    } = await loadTs("export * from './src/catalog/discover-extras';");

    const entries = [
        { id: 'p1', author: 'Alice', stats: { downloads: 1000 } },
        { id: 'p2', author: 'Alice', stats: { downloads: 500 } },
        { id: 'p3', author: 'Bob', stats: { downloads: 2000 } },
    ];

    const authors = collectAuthors(entries);
    assert.equal(authors[0].author, 'Alice');
    assert.equal(authors[0].count, 2);
    assert.equal(authors[0].totalDownloads, 1500);
    assert.equal(filterByAuthor(entries, 'alice').length, 2);

    const day1 = Date.UTC(2026, 0, 1);
    const day8 = Date.UTC(2026, 0, 8);
    let history = recordDownloadSnapshots({}, entries, day1);
    history = recordDownloadSnapshots(history, [{ id: 'p1', author: 'Alice', stats: { downloads: 1250 } }], day8);
    const trend = computeDownloadTrend(history, 'p1', 7, day8);
    assert.ok(trend);
    assert.equal(trend.delta, 250);
    assert.equal(trend.growthRate, 0.25);

    let presets = upsertFilterPreset([], { id: 'pr1', name: 'Popular', minimumDownloads: 1000, recentDays: 30 });
    assert.equal(presets.length, 1);
    presets = removeFilterPreset(presets, 'pr1');
    assert.equal(presets.length, 0);
});
