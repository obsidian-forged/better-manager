import type { Setting } from 'obsidian';

interface PreviewBinding {
    preview: (value: unknown) => void;
    reset?: () => void;
}

const previews = new WeakMap<HTMLElement, PreviewBinding>();
const locks = new WeakMap<HTMLElement, () => void>();

/** Register display updates for an existing control without invoking its change handler. */
export function bindConflictPreview(row: HTMLElement, preview: (value: unknown) => void, reset?: () => void): void {
    previews.set(row, { preview, reset });
}

export function previewConflictItem(row: HTMLElement, value: unknown): void {
    const control = row.querySelector<HTMLElement>('.setting-item-control');
    if (control && !locks.has(row)) {
        const wasInert = control.inert;
        control.inert = true;
        locks.set(row, () => { control.inert = wasInert; });
    }
    previews.get(row)?.preview(value);
}

export function resetConflictPreview(row: HTMLElement): void {
    locks.get(row)?.();
    locks.delete(row);
    previews.get(row)?.reset?.();
}

/** Use the same scope and identity as the existing BPM row. */
export function markConflictPath(row: HTMLElement, path: readonly string[], section = 'settings'): void {
    row.setAttribute('data-bpm-conflict-section', section);
    row.setAttribute('data-bpm-conflict-path', JSON.stringify(path));
}

/** Standard settings can preview in their existing toggle, dropdown, or input. */
export function conflictRow<T extends Setting>(setting: T, path: readonly string[], section = 'settings'): T {
    const row = setting.settingEl;
    markConflictPath(row, path, section);
    // Credentials are never copied into a visible control by the conflict preview.
    if (path.some(key => /token|secret|password|credential|authorization|api.?key/i.test(key))) return setting;
    const control = setting.controlEl;
    const originals = new Map<HTMLElement, () => void>();
    function update(element: HTMLElement | null, restore: () => void, apply: () => void): void {
        if (!element) return;
        if (!originals.has(element)) originals.set(element, restore);
        apply();
    }
    bindConflictPreview(row, value => {
        const toggle = control.querySelector<HTMLElement>('.checkbox-container');
        if (typeof value === 'boolean' && toggle) {
            const original = toggle.classList.contains('is-enabled');
            const set = (next: boolean): void => {
                toggle.toggleClass('is-enabled', next);
                toggle.setAttribute('aria-checked', `${next}`);
            };
            update(toggle, () => set(original), () => set(value));
            return;
        }
        const input = control.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
            'input:not([type=password]), select, textarea');
        if (input && (typeof value === 'number' || typeof value === 'string')) {
            const original = input.value;
            update(input, () => { input.value = original; }, () => { input.value = `${value}`; });
        }
    }, () => {
        for (const restore of originals.values()) restore();
        originals.clear();
    });
    return setting;
}
