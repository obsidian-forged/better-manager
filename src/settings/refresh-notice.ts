import { Notice } from 'obsidian';
import type Manager from '../main';
import { protectionText } from './protection-text';
import type { ProtectionMessage } from './protection-text';

const refreshMessages = {
    refreshed: 'refreshApplied',
    unchanged: 'refreshUnchanged',
    conflict: 'refreshConflict',
    incomplete: 'refreshIncomplete',
    busy: 'refreshBusy',
    'local-changes': 'refreshLocalChanges',
} satisfies Record<string, ProtectionMessage>;

export function notifySettingsRefresh(manager: Manager, { status }: { status: keyof typeof refreshMessages }): void {
    new Notice(protectionText(manager, refreshMessages[status]), status === 'refreshed' ? 3000 : 7000);
}
