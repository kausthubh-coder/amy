import assert from "node:assert/strict";
import { test } from "node:test";

import { entriesWithoutLines, undoRemovedLines } from "../src/domain/lines";
import { applyNoteChange, judgeLineEdit, noLineEdits } from "../src/domain/noteEdits";
import { FoodEntry } from "../src/domain/types";

const DAY = "2026-12-24";

function entry(id: string, rawInput: string, calories: number, extra: Partial<FoodEntry> = {}): FoodEntry {
  const createdAt = `2026-12-24T08:00:0${id.length}Z`;
  return { id, day: DAY, rawInput, title: rawInput, servingLabel: "1 serving", macros: { calories, carbs: 0, protein: 0, fat: 0 }, source: "manual", confidence: 1, createdAt, updatedAt: createdAt, ...extra };
}

/** Feeds the editor one text event at a time and checks after each that no food is counted without its line. */
function editor(text: string, entries: FoodEntry[]) {
  const state = { text, entries, edits: noLineEdits(), removed: [] as FoodEntry[], undoText: "" };
  const set = (next: string) => {
    const change = applyNoteChange(state.text, next, state.entries, state.edits);
    Object.assign(state, { text: next, entries: change.entries, edits: change.edits });
    if (change.removed.length) Object.assign(state, { removed: change.removed, undoText: change.undoText });
    assert.deepEqual(entriesWithoutLines(next, change.entries), [], `a food lost its line at ${JSON.stringify(next)}`);
  };
  return {
    state,
    type: (at: number, typed: string) => [...typed].forEach((char, index) => set(state.text.slice(0, at + index) + char + state.text.slice(at + index))),
    backspace: (from: number, count: number) => {
      for (let index = 0; index < count; index += 1) set(state.text.slice(0, from - index - 1) + state.text.slice(from - index));
    },
    logged: () => Object.fromEntries(state.entries.map((item) => [item.rawInput, item.macros.calories]))
  };
}

test("a new line typed in front of a logged food leaves that food alone", () => {
  const note = editor("2 tacos", [entry("a", "2 tacos", 777, { userEdited: true })]);
  note.type(0, "tea 2 cal\n");
  assert.equal(note.state.text, "tea 2 cal\n2 tacos");
  assert.deepEqual(note.logged(), { "2 tacos": 777 });
});

test("a forgotten Enter gives the food back to its half of the line", () => {
  const note = editor("coffee", [entry("a", "coffee", 5)]);
  note.type(6, "eggs");
  note.type(6, "\n");
  assert.deepEqual(note.logged(), { coffee: 5 });
});

test("undo after deleting a line letter by letter brings the whole line back", () => {
  const note = editor("toast\nchicken salad", [entry("a", "toast", 90), entry("bb", "chicken salad", 420)]);
  note.backspace(19, 13);
  assert.equal(note.state.undoText, "toast\nchicken salad");
  assert.deepEqual(note.state.removed.map((item) => [item.rawInput, item.macros.calories]), [["chicken salad", 420]]);
  assert.deepEqual(note.logged(), { toast: 90 });
});

test("typing through another line's text does not swap their calories", () => {
  const note = editor("coffee\ncoffee x", [entry("bb", "coffee", 5), entry("a", "coffee x", 250)]);
  note.backspace(15, 1);
  note.type(14, "mocha");
  assert.deepEqual(note.logged(), { coffee: 5, "coffee mocha": 250 });
});

test("calories typed on the way to something else do not stick", () => {
  const note = editor("latte", [entry("a", "latte", 190)]);
  note.type(5, " 20 cal");
  assert.deepEqual(note.logged(), { "latte 20 cal": 20 });
  note.backspace(12, 7);
  assert.deepEqual(note.logged(), { latte: 190 });
});

test("a finished edit is judged against the line before the first keystroke", () => {
  const coffee = entry("a", "coffee", 5);
  const tacos = entry("a", "2 tacos", 300, { source: "ai_text" });
  assert.equal(judgeLineEdit(coffee, "cheeseburger and fries", null), "replace");
  assert.equal(judgeLineEdit(coffee, "cofee", null), "keep", "a typo fix keeps typed numbers");
  assert.equal(judgeLineEdit(coffee, "coffee with oat milk and sugar", null), "keep", "added detail keeps typed numbers");
  assert.equal(judgeLineEdit(entry("a", "tea", 2), "steak and potatoes", null), "replace", "tea inside steak is not added detail");
  assert.equal(judgeLineEdit(tacos, "8 tacos", null), "reestimate");
  assert.equal(judgeLineEdit(tacos, "2 Tacos ", null), "keep");
  assert.equal(judgeLineEdit(coffee, "coffee with milk", { kind: "correction" }), "known");
  assert.equal(judgeLineEdit(coffee, "coffee 80 cal", { kind: "inline" }), "keep");
});

test("undo never hides a food logged after the removal", () => {
  const tacos = entry("a", "2 tacos", 777);
  const tea = entry("bb", "tea 2 cal", 2);
  const now = "tea 2 cal\n2 tacos";
  // The line is still there waiting for a food, so the food returns to it and nothing is added.
  assert.equal(undoRemovedLines(DAY, now, "tea 2 cal2 tacos", now, [tacos], [tea]).next, now);
  // The line was rewritten and logged as something else: the old one is added below.
  assert.equal(undoRemovedLines(DAY, "tea 2 cal", "2 tacos", "tea 2 cal", [tacos], [tea]).next, "tea 2 cal\n2 tacos");
});

test("undo swaps the old foods back in when their lines were split and logged again", () => {
  const removedAt = Date.parse("2026-12-24T09:00:00Z");
  const old = [entry("a", "eggs", 140), entry("bb", "toast", 90)];
  const again = [entry("c", "eggs", 122, { createdAt: "2026-12-24T09:00:03Z" }), entry("dd", "toast", 255, { createdAt: "2026-12-24T09:00:03Z" })];
  const undone = undoRemovedLines(DAY, "eggs\ntoast\n", "eggs\ntoast", "eggstoast", old, again, removedAt);
  assert.equal(undone.next, "eggs\ntoast");
  assert.deepEqual(undone.replaced.map((item) => item.id), ["c", "dd"]);
  // A line that was there all along keeps its own food.
  const older = [entry("e", "eggs", 70, { createdAt: "2026-12-24T07:00:00Z" })];
  assert.deepEqual(undoRemovedLines(DAY, "eggs\ntea", "eggs\neggs", "eggs", [old[0]!], older, removedAt).replaced, []);
});
