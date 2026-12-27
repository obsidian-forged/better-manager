import type { CatalogEntry } from './catalog';

export interface AuthorSummary {
    author: string;
    count: number;
    totalDownloads: number;
    entryIds: string[];
}

export interface StoreFilterPreset {
    id: string;
    name: string;
    query?: string;
    author?: string;
    minimumDownloads: number;
    recentDays: number;
    sort?: string;
}

export interface DownloadSnapshot {
    timestamp: number;
    downloads: number;
}

export type DownloadHistoryMap = Record<string, DownloadSnapshot[]>;

export interface DownloadTrend {
    entryId: string;
    currentDownloads: number;
    delta: number;
    growthRate: number;
    snapshots: DownloadSnapshot[];
}

const DAY_MS = 86_400_000;

/** 汇总作者目录，支持独立作者浏览（#90）。 */
export function collectAuthors(entries: CatalogEntry[]): AuthorSummary[] {
    const map = new Map<string, AuthorSummary>();
    for (const entry of entries) {
        const author = (entry.author || '').trim();
        if (!author) continue;
        const key = author.toLowerCase();
        const existing = map.get(key);
        const downloads = entry.stats?.downloads ?? 0;
        if (existing) {
            existing.count += 1;
            existing.totalDownloads += downloads;
            existing.entryIds.push(entry.id);
        } else {
            map.set(key, {
                author,
                count: 1,
                totalDownloads: downloads,
                entryIds: [entry.id],
            });
        }
    }
    return Array.from(map.values()).sort((a, b) =>
        b.count - a.count || b.totalDownloads - a.totalDownloads || a.author.localeCompare(b.author),
    );
}

/** 按作者筛选插件条目（大小写不敏感）。 */
export function filterByAuthor(entries: CatalogEntry[], author: string): CatalogEntry[] {
    const target = author.trim().toLowerCase();
    if (!target) return entries;
    return entries.filter((entry) => (entry.author || '').trim().toLowerCase() === target);
}

/** 记录下载量历史快照（每个插件每天最多记一条，最多保留 maxPoints 条）。 */
export function recordDownloadSnapshots(
    history: DownloadHistoryMap,
    entries: CatalogEntry[],
    now = Date.now(),
    maxPoints = 90,
): DownloadHistoryMap {
    const next: DownloadHistoryMap = {};
    for (const [id, list] of Object.entries(history)) {
        if (Array.isArray(list)) next[id] = list.map((item) => ({ ...item }));
    }
    const today = Math.floor(now / DAY_MS);
    for (const entry of entries) {
        const downloads = entry.stats?.downloads;
        if (typeof downloads !== 'number' || !Number.isFinite(downloads) || downloads < 0) continue;
        const list = next[entry.id] ?? [];
        const last = list[list.length - 1];
        if (last && Math.floor(last.timestamp / DAY_MS) === today) {
            last.timestamp = now;
            last.downloads = downloads;
        } else {
            list.push({ timestamp: now, downloads });
        }
        next[entry.id] = list.length > maxPoints ? list.slice(list.length - maxPoints) : list;
    }
    return next;
}

/** 计算指定时间窗口内的下载增量与增长率（趋势分析）。 */
export function computeDownloadTrend(
    history: DownloadHistoryMap,
    entryId: string,
    windowDays = 7,
    now = Date.now(),
): DownloadTrend | undefined {
    const snapshots = history[entryId];
    if (!Array.isArray(snapshots) || snapshots.length < 2) return undefined;
    const sorted = [...snapshots].sort((a, b) => a.timestamp - b.timestamp);
    const latest = sorted[sorted.length - 1];
    const cutoff = now - Math.max(1, windowDays) * DAY_MS;
    let baseline = sorted[0];
    for (const snap of sorted) {
        if (snap.timestamp <= cutoff) baseline = snap;
        else break;
    }
    const delta = latest.downloads - baseline.downloads;
    const growthRate = baseline.downloads > 0 ? delta / baseline.downloads : (delta > 0 ? 1 : 0);
    return {
        entryId,
        currentDownloads: latest.downloads,
        delta,
        growthRate,
        snapshots: sorted,
    };
}

export function upsertFilterPreset(
    presets: StoreFilterPreset[],
    preset: StoreFilterPreset,
): StoreFilterPreset[] {
    const idx = presets.findIndex((p) => p.id === preset.id || p.name.trim().toLowerCase() === preset.name.trim().toLowerCase());
    if (idx >= 0) {
        const next = [...presets];
        next[idx] = { ...preset };
        return next;
    }
    return [...presets, { ...preset }];
}

export function removeFilterPreset(presets: StoreFilterPreset[], id: string): StoreFilterPreset[] {
    return presets.filter((p) => p.id !== id);
}
