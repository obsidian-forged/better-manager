import type { App, WorkspaceLeaf } from 'obsidian';

type RegistryApp = App & { viewRegistry?: { viewByType?: Record<string, unknown> } };
type TabLeaf = WorkspaceLeaf & { tabHeaderEl?: HTMLElement };

/** Obsidian removes a plugin's registered view factories synchronously during unload.
 * Compare only that call, never the async save interval where other plugins may stop. */
export function observeViewRemoval(app: App, disable: () => Promise<void>): {
    stopped: Promise<void>;
    removed: string[];
} {
    const registry = (app as RegistryApp).viewRegistry?.viewByType;
    const types = registry ? Object.keys(registry) : [];
    const stopped = disable();
    const removed = types.filter(type => !Object.prototype.hasOwnProperty.call(registry, type));
    return { stopped, removed };
}

/** A sleeping tab can already be active, in which case clicking it emits no
 * active-leaf-change. Bind to the actual tab, including tabs in popouts. */
export class ViewTriggers {
    private readonly tabs = new Map<HTMLElement, (event: MouseEvent) => void>();
    private readonly previous = new WeakMap<WorkspaceLeaf, string>();

    constructor(private readonly app: App, private readonly activate: (type: string) => void) {}

    sync(detectOpen: boolean): void {
        const present = new Set<HTMLElement>();
        this.app.workspace.iterateAllLeaves((leaf: TabLeaf) => {
            const header = leaf.tabHeaderEl;
            if (header) {
                present.add(header);
                if (!this.tabs.has(header)) {
                    const click = (event: MouseEvent) => {
                        const close = header.querySelector('.workspace-tab-header-inner-close-button');
                        if (close && event.composedPath().includes(close)) return;
                        this.activate(leaf.getViewState().type);
                    };
                    this.tabs.set(header, click);
                    header.addEventListener('click', click);
                }
            }
            const type = leaf.getViewState().type;
            // Unregistration passes through an empty view before restoring the
            // original type as an unknown view. It isn't a new open.
            if (!type || type === 'empty') return;
            const previous = this.previous.get(leaf);
            this.previous.set(leaf, type);
            if (detectOpen && previous !== type) this.activate(type);
        });
        for (const [header, click] of this.tabs) {
            if (present.has(header)) continue;
            header.removeEventListener('click', click);
            this.tabs.delete(header);
        }
    }

    dispose(): void {
        for (const [header, click] of this.tabs) header.removeEventListener('click', click);
        this.tabs.clear();
    }
}
