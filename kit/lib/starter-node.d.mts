// Types for starter-node.mjs: the starter's store in a Node directory.
import type { StarterStore, StoreUnlock } from './starter.mjs';

export interface FileStore extends StarterStore {
  readonly durable: true;
  readonly directory: string;
  readLog(): Promise<string[]>;
  appendLog(line: string): Promise<void>;
  acquireLock(): Promise<StoreUnlock>;
  readRunnerState(): Promise<string | null>;
  writeRunnerState(text: string): Promise<void>;
}

/**
 * checkpoint.json (replaced through a synced temporary file and rename),
 * archive.jsonl (appended and synced), and, when opened with `log: true`,
 * events.jsonl (appended and synced) and store.lock (single-writer loopback
 * lock). Opening or reading cuts off a torn last line.
 */
export declare function fileStore(directory: string): Promise<FileStore>;
