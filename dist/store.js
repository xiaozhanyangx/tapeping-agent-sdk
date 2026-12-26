import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
export function emptyPersistedState() {
    return {
        allowedVisitors: [],
        seenIds: [],
        historyByVisitor: {},
        mutedUntilByVisitor: {},
    };
}
export class MemoryStateStore {
    data = emptyPersistedState();
    load() {
        return {
            allowedVisitors: [...this.data.allowedVisitors],
            seenIds: [...this.data.seenIds],
            historyByVisitor: Object.fromEntries(Object.entries(this.data.historyByVisitor).map(([k, v]) => [k, [...v]])),
            mutedUntilByVisitor: { ...this.data.mutedUntilByVisitor },
        };
    }
    save(state) {
        this.data = {
            allowedVisitors: [...state.allowedVisitors],
            seenIds: state.seenIds.slice(-5000),
            historyByVisitor: Object.fromEntries(Object.entries(state.historyByVisitor).map(([k, v]) => [k, v.slice(-40)])),
            mutedUntilByVisitor: { ...state.mutedUntilByVisitor },
        };
    }
}
export class FileStateStore {
    filePath;
    constructor(filePath) {
        this.filePath = filePath;
    }
    load() {
        try {
            if (!existsSync(this.filePath))
                return emptyPersistedState();
            const parsed = JSON.parse(readFileSync(this.filePath, 'utf8'));
            return {
                allowedVisitors: Array.isArray(parsed.allowedVisitors) ? parsed.allowedVisitors : [],
                seenIds: Array.isArray(parsed.seenIds) ? parsed.seenIds.slice(-5000) : [],
                historyByVisitor: parsed.historyByVisitor && typeof parsed.historyByVisitor === 'object'
                    ? parsed.historyByVisitor
                    : {},
                mutedUntilByVisitor: parsed.mutedUntilByVisitor && typeof parsed.mutedUntilByVisitor === 'object'
                    ? parsed.mutedUntilByVisitor
                    : {},
            };
        }
        catch {
            return emptyPersistedState();
        }
    }
    save(state) {
        mkdirSync(dirname(this.filePath), { recursive: true });
        const compact = {
            allowedVisitors: state.allowedVisitors.slice(-5000),
            seenIds: state.seenIds.slice(-5000),
            historyByVisitor: Object.fromEntries(Object.entries(state.historyByVisitor)
                .slice(-200)
                .map(([k, v]) => [k, v.slice(-40)])),
            mutedUntilByVisitor: state.mutedUntilByVisitor,
        };
        writeFileSync(this.filePath, JSON.stringify(compact, null, 2) + '\n', { mode: 0o600 });
    }
}
