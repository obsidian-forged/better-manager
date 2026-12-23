/** 差异由警告色下边框标示，文字说明只保留在 title 与 aria-label，不再插入可见徽标。
 * Mark a feature with the warning underline; the description stays in title/aria-label only. */
export function describeFeatureConflict(control: HTMLElement, changed: boolean,
    message: string, details?: string): void {
    control.toggleClass('bpm-has-feature-conflict', changed);
    if (!changed) {
        for (const [attribute, key] of [['title', 'conflictNavTitle'], ['aria-label', 'conflictNavAria']] as const) {
            const original = control.dataset[key];
            if (original === undefined) continue;
            if (original) control.setAttribute(attribute, original);
            else control.removeAttribute(attribute);
            delete control.dataset[key];
        }
        return;
    }
    control.dataset.conflictNavTitle ??= control.getAttribute('title') ?? '';
    control.dataset.conflictNavAria ??= control.getAttribute('aria-label') ?? control.dataset.label ?? '';
    const text = `${message}${details ? `: ${details}` : ''}`;
    const title = control.dataset.conflictNavTitle;
    const aria = control.dataset.conflictNavAria;
    control.setAttribute('title', `${title ? `${title} · ` : ''}${text}`);
    control.setAttribute('aria-label', `${aria ? `${aria} · ` : ''}${text}`);
}
