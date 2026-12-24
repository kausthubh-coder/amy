import { buildLineRows, entriesWithoutLines, entryLineNorm, isSmallLineEdit, normalizeMealLine, parseInlineCalories, singleLineEdit, splitLogLines } from "./lines";
import { FoodEntry } from "./types";

// An entry is paired with its line by text, so it is renamed on every keystroke. What the edit adds
// up to can only be judged against the entry as it was before the first keystroke.
export type LineEdits = {
  /** Entries whose line is being edited, as they were before the edit, by id. */
  originals: Map<string, FoodEntry>;
  /** The line the last keystroke was in. Its entry stays the same while the text passes through another line's. */
  active: { index: number; id: string } | null;
};

export type EntryPatch = Pick<FoodEntry, "rawInput" | "title" | "macros" | "source" | "sourceLabel" | "confidence" | "portion" | "items">;

export function noLineEdits(): LineEdits {
  return { originals: new Map(), active: null };
}

function loggedLine(entry: FoodEntry) {
  return (entry.rawInput?.trim() || entry.title).replace(/[\r\n]+/g, " ");
}

/** The original numbers under the new text. Calories typed inline ("latte 190 cal") count at once. */
function followText(original: FoodEntry, text: string): EntryPatch {
  const { title, macros, source, sourceLabel, confidence, portion, items } = original;
  const kept = { rawInput: text, title, macros, source, sourceLabel, confidence, portion, items };
  const inline = normalizeMealLine(text) === entryLineNorm(original) ? null : parseInlineCalories(text);
  if (!inline) return kept;
  return { ...kept, title: inline.title, macros: { calories: inline.calories, carbs: 0, protein: 0, fat: 0 }, source: "manual", sourceLabel: "Typed calories", confidence: 1, portion: undefined, items: undefined };
}

/**
 * One text event in the editor. Typing inside a logged line keeps its entry, splitting the line gives
 * the entry back to the half it came from, and an entry whose line is gone is removed. `removed` holds
 * those entries as they were before the edit, and `undoText` the note with their lines whole again.
 */
export function applyNoteChange(previous: string, next: string, entries: FoodEntry[], edits: LineEdits) {
  const originals = new Map(edits.originals);
  const patches: Array<{ id: string; patch: EntryPatch }> = [];
  const rowsBefore = buildLineRows(previous, entries, {});
  const orphanedBefore = new Set(entriesWithoutLines(previous, entries).map((entry) => entry.id));
  let active: LineEdits["active"] = null;
  let current = entries;

  const follow = (entry: FoodEntry, original: FoodEntry, text: string) => {
    const patch = followText(original, text);
    patches.push({ id: entry.id, patch });
    current = current.map((item) => (item.id === entry.id ? { ...item, ...patch } : item));
  };

  const edit = singleLineEdit(previous, next);
  if (edit) {
    const sameLine = edits.active?.index === edit.index ? entries.find((entry) => entry.id === edits.active?.id && entryLineNorm(entry) === normalizeMealLine(edit.before)) : undefined;
    const entry = sameLine ?? rowsBefore[edit.index]?.entry;
    if (entry) {
      const original = originals.get(entry.id) ?? entry;
      originals.set(entry.id, original);
      active = { index: edit.index, id: entry.id };
      follow(entry, original, edit.after.trim());
    }
  } else {
    const linesBefore = new Set(rowsBefore.map((row) => row.norm));
    const newRows = buildLineRows(next, entries, {}).filter((row) => row.norm && !row.entry && !linesBefore.has(row.norm));
    entriesWithoutLines(next, entries).forEach((entry) => {
      const original = originals.get(entry.id);
      if (!original || orphanedBefore.has(entry.id)) return;
      const line = loggedLine(original);
      const home = newRows.find((row) => row.norm === normalizeMealLine(line)) ?? newRows.find((row) => isSmallLineEdit(line, row.text));
      if (!home) return;
      newRows.splice(newRows.indexOf(home), 1);
      follow(entry, original, home.text.trim());
    });
  }

  const gone = entriesWithoutLines(next, current).filter((entry) => !orphanedBefore.has(entry.id));
  const goneIds = new Set(gone.map((entry) => entry.id));
  const undoLines = splitLogLines(previous);
  rowsBefore.forEach((row) => {
    const original = row.entry && goneIds.has(row.entry.id) ? originals.get(row.entry.id) : undefined;
    if (original) undoLines[row.index] = loggedLine(original);
  });
  const removed = gone.map((entry) => originals.get(entry.id) ?? entry);
  gone.forEach((entry) => originals.delete(entry.id));

  return {
    entries: gone.length ? current.filter((entry) => !goneIds.has(entry.id)) : current,
    patches,
    removed,
    undoText: undoLines.join("\n"),
    edits: { originals, active } satisfies LineEdits
  };
}

/**
 * What a finished edit means for the line's numbers. "keep" leaves them, "known" takes a remembered
 * food or saved meal, "reestimate" asks again, and "replace" treats the line as a new food.
 * Adding detail ("toast" to "toast with ham") keeps numbers a person typed.
 */
export function judgeLineEdit(original: FoodEntry, text: string, match: { kind: string } | null): "keep" | "known" | "reestimate" | "replace" {
  const before = normalizeMealLine(loggedLine(original));
  const after = normalizeMealLine(text);
  if (before === after) return "keep";
  if (match) return match.kind === "inline" ? "keep" : "known";
  if (!isSmallLineEdit(before, after) && !` ${after} `.includes(` ${before} `)) return "replace";
  return original.source === "ai_text" && !original.userEdited ? "reestimate" : "keep";
}

/** The note with this entry's line as it read before the edit. */
export function withOriginalLine(text: string, entries: FoodEntry[], original: FoodEntry) {
  const lines = splitLogLines(text);
  const index = buildLineRows(text, entries, {}).findIndex((row) => row.entry?.id === original.id);
  if (index !== -1) lines[index] = loggedLine(original);
  return lines.join("\n");
}
