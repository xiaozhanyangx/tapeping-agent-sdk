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
export declare function emptyPersistedState(): AgentPersistedState;
export declare class MemoryStateStore implements AgentStateStore {
    private data;
    load(): AgentPersistedState;
    save(state: AgentPersistedState): void;
}
export declare class FileStateStore implements AgentStateStore {
    private readonly filePath;
    constructor(filePath: string);
    load(): AgentPersistedState;
    save(state: AgentPersistedState): void;
}
