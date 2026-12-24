import AsyncStorage from "@react-native-async-storage/async-storage";

import { AmyExportBundle, AmyLocalData } from "../domain/types";
import { seedLocalData } from "../domain/seed";
import { toDateKey } from "../utils/date";
import { mark } from "../perf";
import { isRecord, joinShards, migrateLocalData, migrateWithReport, MigrationReport, monthOf, MonthShard, SCHEMA_VERSION, splitIntoShards } from "./migrate";

export { migrateLocalData } from "./migrate";

// Storage layout (v2): one small meta record plus one record per calendar month. The original
// single-blob key would eventually exceed Android's ~2 MB per-row read limit and brick the app.
const LEGACY_KEY = "@amy/local-data";
const META_KEY = "@amy/v2/meta";
const MONTH_PREFIX = "@amy/v2/month/";
const QUARANTINE_PREFIX = "@amy/quarantine/";

export class StorageLoadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StorageLoadError";
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

// Last value written per key, so a save only touches the shards that changed.
const written = new Map<string, string>();

function parseOrThrow(key: string, value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    throw new StorageLoadError(`Saved data under ${key} is damaged and could not be read.`);
  }
}

// Asked for together with meta, so a start needs one trip to storage instead of two. Months missing
// here are normal; `meta.months` stays the only authority on what must exist.
const GUESSED_MONTHS = 60;

function recentMonthKeys(): string[] {
  const now = new Date();
  return Array.from({ length: GUESSED_MONTHS }, (_, back) => `${MONTH_PREFIX}${toDateKey(new Date(now.getFullYear(), now.getMonth() - back, 1)).slice(0, 7)}`);
}

async function loadSharded(metaText: string, guessed: Map<string, string | null>): Promise<AmyLocalData> {
  const meta = parseOrThrow(META_KEY, metaText);
  if (
    !isRecord(meta) || meta.kind !== "amy-local-data" || !isRecord(meta.goal) || !isRecord(meta.settings) ||
    !Array.isArray(meta.drafts) || !Array.isArray(meta.savedMeals) || !Array.isArray(meta.weightLogs) ||
    !Array.isArray(meta.streakRepairs) || !Array.isArray(meta.corrections) ||
    !Array.isArray(meta.months) || !meta.months.every((month) => typeof month === "string" && /^(?:\d{4}-\d{2}|undated)$/.test(month))
  ) {
    throw new StorageLoadError("The saved diary index is damaged and could not be read.");
  }
  const monthNames: string[] = meta.months;
  const missing = monthNames.map((month) => `${MONTH_PREFIX}${month}`).filter((key) => guessed.get(key) == null);
  const pairs = missing.length ? await AsyncStorage.multiGet(missing) : [];
  mark("multiGetDone");
  const rows = new Map([...guessed, ...pairs]);
  const months = monthNames.map((month) => {
    const key = `${MONTH_PREFIX}${month}`;
    const value = rows.get(key);
    if (value == null) throw new StorageLoadError(`Saved data under ${key} is missing. Nothing has been overwritten.`);
    const shard = parseOrThrow(key, value);
    if (!isRecord(shard) || !Array.isArray(shard.entries) || !Array.isArray(shard.dayNotes)) {
      throw new StorageLoadError(`Saved data under ${key} is damaged and could not be read.`);
    }
    written.set(key, value);
    return shard as { entries: unknown[]; dayNotes: unknown[] };
  });
  written.set(META_KEY, metaText);
  mark("parsed");
  const joined = joinShards(meta, months).data;
  mark("sanitized");
  // Remember what is already on disk, so the first save after a start only writes the months that
  // changed. Only when every record in the diary came through intact and in its own month: one dropped
  // duplicate and one misfiled entry can cancel out in a count, so a damaged diary is saved in full.
  const clean = splitIntoShards(joined).months;
  const intact = monthNames.every((month, index) => {
    const raw = months[index]!;
    const atHome = (item: unknown) => isRecord(item) && typeof item.day === "string" && monthOf(item.day) === month;
    return (
      raw.entries.every((entry) => atHome(entry) && typeof (entry as Record<string, unknown>).createdAt === "string") &&
      raw.dayNotes.every(atHome) &&
      raw.entries.length === (clean[month]?.entries.length ?? 0) &&
      raw.dayNotes.length === (clean[month]?.dayNotes.length ?? 0)
    );
  });
  if (intact) Object.entries(clean).forEach(([month, shard]) => serializedShards.set(`${MONTH_PREFIX}${month}`, shard));
  mark("primed");
  return joined;
}

/**
 * Loads the diary. Never replaces unreadable data with a fresh seed: damaged storage raises
 * StorageLoadError so the UI can offer a raw export before anything is overwritten.
 */
export function loadLocalData(): Promise<AmyLocalData> {
  const early = earlyLoad;
  earlyLoad = null;
  return early ?? readLocalData();
}

let earlyLoad: Promise<AmyLocalData> | null = null;

/** Starts the first read while the rest of the app is still loading; the next `loadLocalData` gets its result. */
export function startLoadingEarly() {
  earlyLoad = readLocalData();
  // The provider reports a failure; this only stops an "unhandled rejection" before it is listening.
  earlyLoad.catch(() => undefined);
}

async function readLocalData(): Promise<AmyLocalData> {
  mark("loadStart");
  const guessed = new Map(await AsyncStorage.multiGet([META_KEY, ...recentMonthKeys()]));
  const metaText = guessed.get(META_KEY) ?? null;
  mark("metaDone");
  if (metaText !== null) return loadSharded(metaText, guessed);

  const legacy = await AsyncStorage.getItem(LEGACY_KEY);
  if (legacy !== null) {
    const raw = parseOrThrow(LEGACY_KEY, legacy);
    if (
      !isRecord(raw) || raw.kind !== "amy-local-data" || !isRecord(raw.goal) || !isRecord(raw.settings) ||
      !Array.isArray(raw.entries) || !Array.isArray(raw.dayNotes)
    ) {
      throw new StorageLoadError("The old diary is damaged and could not be migrated. It has not been deleted.");
    }
    const migrated = migrateLocalData(raw);
    if (!(await saveLocalData(migrated))) {
      throw new StorageLoadError("The old diary could not be copied to the new storage layout. It has not been deleted.");
    }
    await AsyncStorage.removeItem(LEGACY_KEY);
    return migrated;
  }

  const fresh = seedLocalData();
  if (!(await saveLocalData(fresh))) throw new StorageLoadError("Amy could not save a new diary. Free up storage and try again.");
  return fresh;
}

// The shard objects behind the last serialization. Untouched entries keep their identity across
// commits, so a month whose records are all the same objects as last time is not stringified again.
const serializedShards = new Map<string, MonthShard>();

function sameShard(a: MonthShard, b: MonthShard) {
  return a.entries.length === b.entries.length && a.dayNotes.length === b.dayNotes.length && a.entries.every((entry, index) => entry === b.entries[index]) && a.dayNotes.every((note, index) => note === b.dayNotes[index]);
}

function serializeShard(key: string, shard: MonthShard): string {
  const previous = serializedShards.get(key);
  const cached = written.get(key);
  if (previous && cached !== undefined && sameShard(previous, shard)) return cached;
  return JSON.stringify(shard);
}

async function writeShards(data: AmyLocalData): Promise<void> {
  mark("saveStart");
  const { meta, months } = splitIntoShards(data);
  mark("saveSplit");
  const next = new Map<string, string>();
  const shards = new Map<string, MonthShard>();
  Object.entries(months).forEach(([month, shard]) => {
    const key = `${MONTH_PREFIX}${month}`;
    next.set(key, serializeShard(key, shard));
    shards.set(key, shard);
  });

  const changed: [string, string][] = [];
  next.forEach((value, key) => {
    if (written.get(key) !== value) changed.push([key, value]);
  });
  mark("saveSerialized", `${changed.length} shards ${changed.reduce((a, [, v]) => a + v.length, 0)} chars`);
  const removed = Array.from(written.keys()).filter((key) => key.startsWith(MONTH_PREFIX) && !next.has(key));

  // Months first, meta last: meta lists the months, so a crash mid-save never points at missing rows.
  if (changed.length) await AsyncStorage.multiSet(changed);
  mark("saveMonthsWritten");
  const metaOut = JSON.stringify(meta);
  mark("saveMetaSerialized", `${metaOut.length} chars`);
  await AsyncStorage.setItem(META_KEY, metaOut);
  mark("saveDone");
  if (removed.length) await AsyncStorage.multiRemove(removed);

  changed.forEach(([key, value]) => written.set(key, value));
  removed.forEach((key) => {
    written.delete(key);
    serializedShards.delete(key);
  });
  shards.forEach((shard, key) => serializedShards.set(key, shard));
}

type SaveListener = (error: Error | null) => void;
const saveListeners = new Set<SaveListener>();
let pending: AmyLocalData | null = null;
let flushing: Promise<boolean> | null = null;

export function onSaveResult(listener: SaveListener) {
  saveListeners.add(listener);
  return () => {
    saveListeners.delete(listener);
  };
}

async function flush(): Promise<boolean> {
  // Saves coalesce, so the last write holds the newest state; its outcome is the one callers get.
  let saved = true;
  while (pending) {
    const data = pending;
    pending = null;
    try {
      await writeShards(data);
      saved = true;
      saveListeners.forEach((listener) => listener(null));
    } catch (error) {
      saved = false;
      const failure = error instanceof Error ? error : new Error("Saving failed.");
      // Failures surface through listeners (the UI shows a banner); the next edit retries the save.
      saveListeners.forEach((listener) => listener(failure));
    }
  }
  return saved;
}

/** Queues a save. Writes are serialized and coalesced, so rapid edits only persist the latest state. */
export function saveLocalData(data: AmyLocalData): Promise<boolean> {
  pending = data;
  if (!flushing) {
    flushing = flush().finally(() => {
      flushing = null;
    });
  }
  return flushing;
}

/** Blanks the OpenRouter key (and the Android folder grant) inside one stored record, for copies that leave the app. */
export function redactSecrets(value: string | null): string | null {
  if (value == null || !value.includes("openRouterKey")) return value;
  try {
    const parsed: unknown = JSON.parse(value);
    if (isRecord(parsed) && isRecord(parsed.settings)) {
      parsed.settings.openRouterKey = "";
      delete parsed.settings.androidExportDirectoryUri;
      return JSON.stringify(parsed);
    }
  } catch {
    // Damaged JSON: blank the key wherever it appears in the text instead.
  }
  return value.replace(/"openRouterKey"\s*:\s*"(?:[^"\\]|\\.)*(?:"|$)/g, '"openRouterKey":""');
}

/** Everything Amy has stored, as text, for the recovery screen. The OpenRouter key is left out. */
export async function readRawStorage(): Promise<string> {
  const keys = (await AsyncStorage.getAllKeys()).filter((key) => key.startsWith("@amy/"));
  const pairs = await AsyncStorage.multiGet(keys);
  return JSON.stringify(Object.fromEntries(pairs.map(([key, value]) => [key, redactSecrets(value)])), null, 2);
}

/** Moves damaged records aside (never deletes them) and starts a fresh diary. */
export async function quarantineAndReset(): Promise<AmyLocalData> {
  const keys = (await AsyncStorage.getAllKeys()).filter((key) => key.startsWith("@amy/") && !key.startsWith(QUARANTINE_PREFIX));
  const pairs = await AsyncStorage.multiGet(keys);
  const originals = new Map(pairs);
  if (keys.some((key) => originals.get(key) == null)) {
    throw new StorageLoadError("Amy could not read every original record, so the diary was left in place.");
  }
  const stamp = Date.now().toString(36);
  const moved = keys.map((key): [string, string] => [`${QUARANTINE_PREFIX}${stamp}/${key}`, originals.get(key)!]);
  if (moved.length) {
    await AsyncStorage.multiSet(moved);
    const copies = new Map(await AsyncStorage.multiGet(moved.map(([key]) => key)));
    if (moved.some(([key, value]) => copies.get(key) !== value)) {
      throw new StorageLoadError("Amy could not verify the backup copy, so the original diary was left in place.");
    }
  }
  await AsyncStorage.multiRemove(keys);
  written.clear();
  serializedShards.clear();
  const fresh = seedLocalData();
  if (!(await saveLocalData(fresh))) throw new StorageLoadError("The old diary was quarantined, but Amy could not save a new one. Free up storage and try again.");
  return fresh;
}

function exportableData(data: AmyLocalData): AmyLocalData {
  return {
    ...data,
    settings: {
      ...data.settings,
      openRouterKey: "",
      androidExportDirectoryUri: undefined
    }
  };
}

export function buildExportBundle(data: AmyLocalData): AmyExportBundle {
  return {
    kind: "amy-local-export",
    schemaVersion: SCHEMA_VERSION,
    exportedAt: nowIso(),
    data: { ...exportableData(data), schemaVersion: SCHEMA_VERSION, updatedAt: nowIso() }
  };
}

export function serializeExport(data: AmyLocalData): string {
  return JSON.stringify(buildExportBundle(data), null, 2);
}

export function parseImportText(text: string): MigrationReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("That is not valid JSON. Paste a full Amy export.");
  }
  if (!isRecord(parsed) || parsed.kind !== "amy-local-export") {
    throw new Error("Import must be an Amy JSON export.");
  }
  // Without a data section the import would be an empty diary that sends the user back to onboarding.
  if (!isRecord(parsed.data)) {
    throw new Error("This file has no Amy data section. Use a full Amy JSON export.");
  }
  return migrateWithReport(parsed);
}
