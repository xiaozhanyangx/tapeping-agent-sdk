import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface ConversationTurn {
  direction: 'incoming' | 'outgoing';
  text: string;
  createdAt: number;
}

export interface AgentPersistedState {
  allowedVisitors: string[];
  seenIds: string[];
  historyByVisitor: Record<string, ConversationTurn[]>;
  mutedUntilByVisitor: Record<string, number>;
}

export interface AgentStateStore {
  load(): AgentPersistedState;
  save(state: AgentPersistedState): void;
}

export function emptyPersistedState(): AgentPersistedState {
  return {
    allowedVisitors: [],
    seenIds: [],
    historyByVisitor: {},
    mutedUntilByVisitor: {},
  };
}

export class MemoryStateStore implements AgentStateStore {
  private data: AgentPersistedState = emptyPersistedState();

  load(): AgentPersistedState {
    return {
      allowedVisitors: [...this.data.allowedVisitors],
      seenIds: [...this.data.seenIds],
      historyByVisitor: Object.fromEntries(
        Object.entries(this.data.historyByVisitor).map(([k, v]) => [k, [...v]])
      ),
      mutedUntilByVisitor: { ...this.data.mutedUntilByVisitor },
    };
  }

  save(state: AgentPersistedState): void {
    this.data = {
      allowedVisitors: [...state.allowedVisitors],
      seenIds: state.seenIds.slice(-5000),
      historyByVisitor: Object.fromEntries(
        Object.entries(state.historyByVisitor).map(([k, v]) => [k, v.slice(-40)])
      ),
      mutedUntilByVisitor: { ...state.mutedUntilByVisitor },
    };
  }
}

export class FileStateStore implements AgentStateStore {
  constructor(private readonly filePath: string) {}

  load(): AgentPersistedState {
    try {
      if (!existsSync(this.filePath)) return emptyPersistedState();
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<AgentPersistedState>;
      return {
        allowedVisitors: Array.isArray(parsed.allowedVisitors) ? parsed.allowedVisitors : [],
        seenIds: Array.isArray(parsed.seenIds) ? parsed.seenIds.slice(-5000) : [],
        historyByVisitor:
          parsed.historyByVisitor && typeof parsed.historyByVisitor === 'object'
            ? parsed.historyByVisitor
            : {},
        mutedUntilByVisitor:
          parsed.mutedUntilByVisitor && typeof parsed.mutedUntilByVisitor === 'object'
            ? parsed.mutedUntilByVisitor
            : {},
      };
    } catch {
      return emptyPersistedState();
    }
  }

  save(state: AgentPersistedState): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const compact: AgentPersistedState = {
      allowedVisitors: state.allowedVisitors.slice(-5000),
      seenIds: state.seenIds.slice(-5000),
      historyByVisitor: Object.fromEntries(
        Object.entries(state.historyByVisitor)
          .slice(-200)
          .map(([k, v]) => [k, v.slice(-40)])
      ),
      mutedUntilByVisitor: state.mutedUntilByVisitor,
    };
    writeFileSync(this.filePath, JSON.stringify(compact, null, 2) + '\n', { mode: 0o600 });
  }
}
