import { ExpoSpeechRecognitionModule, useSpeechRecognitionEvent } from "expo-speech-recognition";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AccessibilityInfo,
  Animated,
  AppState,
  Dimensions,
  GestureResponderEvent,
  Image,
  Keyboard,
  KeyboardAvoidingView,
  LayoutAnimation,
  PanResponder,
  Platform,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  UIManager,
  View
} from "react-native";
import type { KeyboardEvent, NativeSyntheticEvent, TextLayoutEventData } from "react-native";
import { Barcode, Camera, Flame, Mic, Plus, Settings } from "lucide-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AgentError } from "../agent/client";
import { estimateTextLines } from "../agent/estimate";
import { findLocalMatch, relevantKnownFoods, rowsKnownOnEnter } from "../agent/match";
import { DraftParts } from "../agent/parse";
import { shouldUseWebSearch } from "../agent/prompt";
import { InteractivePressable } from "../components/InteractivePressable";
import { MacroRing, ProgressBar } from "../components/NutritionBits";
import { ToastViewport, useToast } from "../components/Toast";
import { buildLineRows, entriesWithoutLines, isLoggableLine, LineRow as GenericLineRow, renderedRowHeight, sanitizePrefill, undoRemovedLines, withFreshLine, withoutUnsentLine } from "../domain/lines";
import { applyNoteChange, judgeLineEdit, LineEdits, noLineEdits, withOriginalLine } from "../domain/noteEdits";
import { totalsForDay } from "../domain/nutrition";
import { createId } from "../domain/seed";
import { currentStreakDays } from "../domain/streaks";
import { FoodDraft, FoodEntry, FoodSource } from "../domain/types";
import { prefersReducedMotion, useReducedMotion } from "../hooks/useReducedMotion";
import { feedback } from "../services/feedback";
import { getLocationContext } from "../services/location";
import { useAppData } from "../store/AppDataContext";
import { colors } from "../theme";
import { labelForDay } from "../utils/date";
import { FoodEditModal, FoodFields } from "./FoodEditModal";

export type CaptureMode = "type" | "barcode" | "photo" | "label" | "mic";
export type AppModal = "stats" | "settings" | "saved" | "capture" | null;

type LinePhase = "estimating" | "searching" | "error" | "needs-calories" | "not-food";
type LineStatus = {
  phase: LinePhase;
  runId: number;
  message?: string;
};
type LineRow = GenericLineRow<LineStatus>;

const activePhaseText: Record<"estimating" | "searching", string> = {
  estimating: "Estimating",
  searching: "Searching"
};

const animatedNativeDriver = Platform.OS !== "web";
const NOTE_LINE_HEIGHT = 32;
const CALORIE_HIT_TARGET = 48;
const LINE_RAIL_WIDTH = 104;
const NOTE_ROW_GAP = 10;
const FLOATING_HEADER_HEIGHT = 52;
const FLOATING_HEADER_GUARD = 20;
const FLOATING_PANEL_BG = "rgba(32, 32, 34, 0.72)";
const FLOATING_PANEL_ACTIVE_BG = "rgba(42, 42, 46, 0.84)";
const FLOATING_PANEL_LINE = "rgba(255, 255, 255, 0.16)";
const ANALYZE_DEBOUNCE_MS = 350;
const REESTIMATE_SETTLE_MS = 1500;
const MAX_LINES_PER_REQUEST = 8;

// Lines the agent already judged "not food" this session, so notes like "felt tired" are not re-sent.
const notFoodLines = new Set<string>();

if (Platform.OS === "android") {
  UIManager.setLayoutAnimationEnabledExperimental?.(true);
}

// Short and ease-out: it runs when rows arrive from outside the editor, never on keystrokes.
function animateLayout() {
  if (Platform.OS === "web" || prefersReducedMotion()) return;
  LayoutAnimation.configureNext(LayoutAnimation.create(150, LayoutAnimation.Types.easeOut, LayoutAnimation.Properties.opacity));
}

function isDaySwipeGesture(gesture: { dx: number; dy: number }) {
  return Math.abs(gesture.dx) > 24 && Math.abs(gesture.dx) > Math.abs(gesture.dy) * 1.1;
}

function announce(message: string) {
  AccessibilityInfo.announceForAccessibility?.(message);
}

// Errors another attempt cannot fix: the line goes straight to manual entry and the toast offers Settings.
function needsSettings(error: AgentError) {
  return error.kind === "auth" || error.kind === "credits" || error.kind === "model" || error.kind === "no-key";
}

function deviceLocale() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale || "en-US";
  } catch {
    return "en-US";
  }
}

function draftFromParts(parts: DraftParts | FoodFields, rawInput: string, day: string, source: FoodSource, extra: { confidence: number; sourceLabel: string; assumptions?: string }): FoodDraft {
  return {
    id: createId("draft_line"),
    day,
    rawInput,
    title: parts.title.trim() || rawInput,
    servingLabel: parts.servingLabel,
    macros: parts.macros,
    source,
    confidence: extra.confidence,
    sourceLabel: extra.sourceLabel,
    portion: parts.portion,
    items: parts.items,
    assumptions: extra.assumptions,
    createdAt: new Date().toISOString()
  };
}

function isLowConfidence(entry: FoodEntry) {
  return !entry.userEdited && entry.confidence < 0.6 && (entry.source === "ai_text" || entry.source === "ai_photo");
}

function PhaseIndicator({ label }: { label: string }) {
  const [dotCount, setDotCount] = useState(1);
  const opacity = useRef(new Animated.Value(0.65)).current;
  const reducedMotion = useReducedMotion();

  useEffect(() => {
    const dotTimer = setInterval(() => setDotCount((count) => (count % 3) + 1), 280);
    if (reducedMotion) {
      opacity.setValue(1);
      return () => clearInterval(dotTimer);
    }
    const pulse = Animated.loop(
      Animated.sequence([
        Animated.timing(opacity, { toValue: 1, duration: 420, useNativeDriver: animatedNativeDriver }),
        Animated.timing(opacity, { toValue: 0.62, duration: 420, useNativeDriver: animatedNativeDriver })
      ])
    );
    pulse.start();
    return () => {
      clearInterval(dotTimer);
      pulse.stop();
    };
  }, [opacity, reducedMotion]);

  return (
    <Animated.View accessible accessibilityLabel={label} style={[styles.phasePill, { opacity }]}>
      <Text style={styles.linePhaseText}>
        {label}
        {".".repeat(dotCount)}
      </Text>
    </Animated.View>
  );
}

export function TodayScreen({
  openModal,
  focusSignal,
  dictationSignal,
  prefillText
}: {
  openModal: (modal: AppModal, captureMode?: CaptureMode) => void;
  focusSignal: number;
  dictationSignal?: number;
  prefillText?: string;
}) {
  const { data, today, selectedDay, generation, saveError, shiftDay, goToToday, updateDayNote, addEntryFromDraft, updateEntry, deleteEntry, restoreEntry, rememberFood, forgetFood, addSavedMeal } =
    useAppData();
  const { showToast } = useToast();
  const [workingText, setWorkingText] = useState("");
  const [commitLast, setCommitLast] = useState(false);
  const [lineStatuses, setLineStatuses] = useState<Record<string, LineStatus>>({});
  const [retryTick, setRetryTick] = useState(0);
  const [listening, setListening] = useState(false);
  const [inputFocused, setInputFocused] = useState(false);
  const [keyboardOpen, setKeyboardOpen] = useState(false);
  const [keyboardHeight, setKeyboardHeight] = useState(0);
  const [editingEntryId, setEditingEntryId] = useState<string | null>(null);
  const [manualLine, setManualLine] = useState<{ key: string; text: string } | null>(null);
  const [calorieOverlayVisible, setCalorieOverlayVisible] = useState(false);
  const [lineHeights, setLineHeights] = useState<Record<string, number>>({});
  const [sampleLineHeight, setSampleLineHeight] = useState<number | null>(null);
  // Scroll offset lives in an Animated value: the rail follows the note without re-rendering the screen.
  const noteScrollY = useRef(new Animated.Value(0)).current;
  const inputRef = useRef<TextInput>(null);
  const errorCountRef = useRef<Record<string, number>>({});
  const previousDayRef = useRef<string | null>(null);
  const lastPrefillRef = useRef("");
  const lastDictationSignalRef = useRef(0);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const lastDaySwipeAtRef = useRef(0);
  const skipNextBlurSaveRef = useRef(false);
  const dockBlurTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const acceptingSpeechRef = useRef(false);
  const dictationRequestedRef = useRef(false);
  const speechBaseTextRef = useRef("");
  const workingTextRef = useRef("");
  const commitLastRef = useRef(false);
  const selectedDayRef = useRef(selectedDay);
  const entriesRef = useRef<FoodEntry[]>([]);
  const statusRef = useRef<Record<string, LineStatus>>({});
  const lineRunRef = useRef<Record<string, number>>({});
  // The note as the estimate effect last saw it, to tell a finished line from typing inside one.
  const analyzedTextRef = useRef("");
  const lineEditsRef = useRef<LineEdits>(noLineEdits());
  const removalRef = useRef<{ removed: FoodEntry[]; undoText: string; text: string; at: number } | null>(null);
  const externalNoteRef = useRef("");
  // The line a link filled in, until the person edits it or presses Enter. It is neither logged nor saved.
  const unsentPrefillRef = useRef("");
  const dataRef = useRef(data);
  const insets = useSafeAreaInsets();
  const { width: windowWidth, fontScale } = useWindowDimensions();

  const note = data?.dayNotes.find((item) => item.day === selectedDay)?.text ?? "";
  const entries = useMemo(() => data?.entries.filter((entry) => entry.day === selectedDay) ?? [], [data?.entries, selectedDay]);
  const totals = useMemo(() => (data ? totalsForDay(data.entries, selectedDay) : { calories: 0, carbs: 0, protein: 0, fat: 0 }), [data, selectedDay]);
  const streakCount = useMemo(() => currentStreakDays(data?.entries ?? [], today), [data?.entries, today]);
  const lineRows = useMemo(() => buildLineRows(workingText, entries, lineStatuses, commitLast), [commitLast, entries, lineStatuses, workingText]);
  const editingEntry = useMemo(() => entries.find((entry) => entry.id === editingEntryId), [editingEntryId, entries]);
  const hasKey = Boolean(data?.settings.openRouterKey.trim());
  const compactChrome = windowWidth < 390;
  const dockSideInset = windowWidth >= 720 ? Math.max(18, (windowWidth - 720) / 2) : compactChrome ? 14 : 18;
  const floatingHeaderTop = Math.max(insets.top + (compactChrome ? 4 : 8), compactChrome ? 38 : 40);
  const contentTopInset = floatingHeaderTop + FLOATING_HEADER_HEIGHT + (compactChrome ? 16 : FLOATING_HEADER_GUARD) + (saveError ? 44 : 0);
  const keyboardDockOffset =
    inputFocused && keyboardOpen && keyboardHeight > 0
      ? Platform.OS === "ios"
        ? Math.max(insets.bottom + 18, 24)
        : keyboardHeight + 16
      : 0;
  const dockBottom = keyboardDockOffset || Math.max(insets.bottom + 10, 18);
  const dockReserve = dockBottom + 92;
  // The note text scales with the system font; the rail's row pitch and hit boxes scale with it.
  // Android 14 and later enlarge big text less than fontScale says, so a rendered line decides.
  const noteLineHeight = sampleLineHeight ?? NOTE_LINE_HEIGHT * fontScale;
  const railWidth = Math.round(LINE_RAIL_WIDTH * Math.min(fontScale, 1.3));
  const calorieHitHeight = Math.max(CALORIE_HIT_TARGET, noteLineHeight);
  const calorieHitStyle = { top: -(calorieHitHeight - noteLineHeight) / 2, height: calorieHitHeight };
  const measuredTextWidth = Math.max(80, windowWidth - 36 - railWidth - NOTE_ROW_GAP);

  commitLastRef.current = commitLast;
  selectedDayRef.current = selectedDay;
  entriesRef.current = entries;
  statusRef.current = lineStatuses;
  dataRef.current = data;

  // Every text change goes through here. Android can deliver several keystrokes before React renders,
  // and each one has to be compared with the text right before it, not with the last rendered text.
  const applyText = useCallback((text: string) => {
    workingTextRef.current = text;
    setWorkingText(text);
  }, []);

  // Same for entries: one logged between two renders must be visible to the next keystroke.
  const logEntry = useCallback(
    (draft: FoodDraft, rawInput: string) => {
      const entry = addEntryFromDraft(draft, rawInput, { appendNoteLine: false });
      if (entry.day === selectedDayRef.current) entriesRef.current = [entry, ...entriesRef.current];
    },
    [addEntryFromDraft]
  );

  const persistNote = useCallback(
    (day: string, text: string) => {
      const saved = withoutUnsentLine(text, unsentPrefillRef.current).trimEnd();
      updateDayNote(day, saved);
      externalNoteRef.current = saved;
    },
    [updateDayNote]
  );

  // Leaving the editor finishes the line being typed. Text that came from a link still waits for Enter.
  const commitTypedLine = useCallback(() => {
    const text = workingTextRef.current;
    if (text.trim() && withoutUnsentLine(text, unsentPrefillRef.current) === text) setCommitLast(true);
  }, []);

  // Day change: load that day's note. Entries that somehow lost their line get one back, so
  // nothing can count toward the total while being invisible in the log.
  useEffect(() => {
    // Whatever was being typed on the old day is saved first. Swipes and taps already did this;
    // the automatic midnight rollover did not.
    const previousDay = previousDayRef.current;
    previousDayRef.current = selectedDay;
    if (previousDay && previousDay !== selectedDay && workingTextRef.current.trimEnd() !== externalNoteRef.current) {
      updateDayNote(previousDay, withoutUnsentLine(workingTextRef.current, unsentPrefillRef.current).trimEnd());
    }
    unsentPrefillRef.current = "";
    const dayEntries = dataRef.current?.entries.filter((entry) => entry.day === selectedDay) ?? [];
    const orphans = entriesWithoutLines(note, dayEntries);
    const repaired = orphans.length ? [note.trimEnd(), ...orphans.map((entry) => (entry.rawInput ?? entry.title).replace(/[\r\n]+/g, " "))].filter(Boolean).join("\n") : note;
    externalNoteRef.current = repaired;
    if (repaired !== note) updateDayNote(selectedDay, repaired);
    applyText(withFreshLine(repaired));
    setCommitLast(Boolean(repaired.trim()));
    setLineStatuses({});
    noteScrollY.setValue(0);
    setEditingEntryId(null);
    setManualLine(null);
    setCalorieOverlayVisible(false);
    lineEditsRef.current = noLineEdits();
    errorCountRef.current = {};
    // `generation` changes when an import or a reset replaces the diary underneath the editor.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedDay, generation]);

  // Lines appended outside the editor (photo, barcode, saved meal) merge into what is being typed.
  useEffect(() => {
    if (note === externalNoteRef.current) return;
    const previousExternalNote = externalNoteRef.current;
    if (note === workingTextRef.current) return;

    // An unsent link line stays last, so an appended meal does not finish it.
    const sent = withoutUnsentLine(workingTextRef.current, unsentPrefillRef.current);
    const unsent = sent === workingTextRef.current ? "" : unsentPrefillRef.current;
    let nextText = note;
    if (inputFocused || listening) {
      const current = sent.trimEnd();
      const previous = previousExternalNote.trimEnd();
      const appended = previous && note.startsWith(`${previous}\n`) ? note.slice(previous.length + 1).trimEnd() : !previous ? note.trimEnd() : "";
      if (!appended) return;
      nextText = current ? `${current}\n${appended}` : appended;
    }

    externalNoteRef.current = nextText;
    if (nextText === workingTextRef.current.trimEnd()) return;
    animateLayout();
    applyText(unsent ? `${nextText}\n${unsent}` : withFreshLine(nextText));
    setCommitLast(!unsent);
  }, [applyText, inputFocused, listening, note]);

  useEffect(() => {
    const activeKeys = new Set(buildLineRows(workingText, entriesRef.current, {}).map((row) => row.key));
    const prune = <T,>(current: Record<string, T>) => {
      const next = Object.fromEntries(Object.entries(current).filter(([key]) => activeKeys.has(key)));
      return Object.keys(next).length === Object.keys(current).length ? current : next;
    };
    setLineStatuses(prune);
    setLineHeights(prune);
  }, [workingText]);

  const rememberLineHeight = useCallback(
    (key: string, event: NativeSyntheticEvent<TextLayoutEventData>) => {
      const nextHeight = renderedRowHeight(event.nativeEvent.lines, noteLineHeight);
      setLineHeights((current) => (current[key] === nextHeight ? current : { ...current, [key]: nextHeight }));
    },
    [noteLineHeight]
  );

  useEffect(() => {
    const timer = setTimeout(() => {
      if (externalNoteRef.current === workingTextRef.current.trimEnd()) return;
      persistNote(selectedDay, workingTextRef.current);
    }, 500);
    return () => clearTimeout(timer);
  }, [persistNote, selectedDay, workingText]);

  // Leaving the app commits the line being typed and flushes the note.
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") return;
      persistNote(selectedDayRef.current, workingTextRef.current);
      commitTypedLine();
    });
    return () => subscription.remove();
  }, [commitTypedLine, persistNote]);

  const setStatus = useCallback((key: string, status: LineStatus | null) => {
    animateLayout();
    setLineStatuses((current) => {
      if (!status) {
        if (!(key in current)) return current;
        const { [key]: _removed, ...rest } = current;
        return rest;
      }
      return { ...current, [key]: status };
    });
  }, []);

  const agentContext = useCallback(async (lines: string[]) => {
    const current = dataRef.current;
    const location = current?.settings.locationForRestaurants ? await getLocationContext() : {};
    const batch = new Set(lines.map((line) => line.trim().toLowerCase()));
    const earlierLines = buildLineRows(workingTextRef.current, entriesRef.current, {})
      .filter((row) => row.entry && !batch.has(row.text.trim().toLowerCase()))
      .map((row) => `${row.text.trim()} (${row.entry?.macros.calories ?? 0} kcal)`);
    return {
      location,
      context: {
        now: new Date(),
        locale: deviceLocale(),
        locationLabel: location.label,
        countryCode: location.countryCode,
        earlierLines,
        knownFoods: relevantKnownFoods(lines, current?.corrections ?? [], current?.savedMeals ?? [])
      }
    };
  }, []);

  // The attempt count survives a toast Retry, so a second failure still unlocks manual entry.
  const retryFailedLines = useCallback(() => {
    setLineStatuses((current) => {
      const next = Object.fromEntries(Object.entries(current).filter(([, status]) => status.phase !== "error" && !(status.phase === "needs-calories" && status.message)));
      return Object.keys(next).length === Object.keys(current).length ? current : next;
    });
    setRetryTick((tick) => tick + 1);
  }, []);

  const reportAgentError = useCallback(
    (error: AgentError) => {
      const settings = needsSettings(error);
      showToast({
        kind: "error",
        message: error.message,
        actionLabel: settings ? "Settings" : "Retry",
        onAction: settings ? () => openModal("settings") : retryFailedLines
      });
    },
    [openModal, retryFailedLines, showToast]
  );

  // A failed line shows Retry once. A second failure, or an error a retry cannot fix, shows "+ cal"
  // so the line can always be finished by hand.
  const failLine = useCallback(
    (row: LineRow, runId: number, message: string, manualNow: boolean) => {
      const attempts = (errorCountRef.current[row.key] ?? 0) + 1;
      errorCountRef.current[row.key] = attempts;
      setStatus(row.key, { phase: manualNow || attempts >= 2 ? "needs-calories" : "error", runId, message });
      announce(`${row.text.trim()}: ${message}`);
    },
    [setStatus]
  );

  const analyzeRows = useCallback(
    async (rows: LineRow[]) => {
      const current = dataRef.current;
      if (!current || !rows.length) return;
      const day = selectedDayRef.current;
      const onThisDay = () => selectedDayRef.current === day;
      const currentRun = (row: LineRow, runId: number) => lineRunRef.current[`${day} ${row.key}`] === runId;
      // The line may have moved, or the person may be looking at another day by the time the reply
      // comes. It is still logged where it was typed, as long as that day has the line without a food.
      const stillWanted = (row: LineRow) => {
        const rows = onThisDay()
          ? buildLineRows(workingTextRef.current, entriesRef.current, {}, commitLastRef.current)
          : buildLineRows(
              dataRef.current?.dayNotes.find((item) => item.day === day)?.text ?? "",
              dataRef.current?.entries.filter((entry) => entry.day === day) ?? [],
              {},
              true
            );
        return rows.some((latest) => latest.norm === row.norm && latest.completed && !latest.entry);
      };

      const remote: Array<{ row: LineRow; runId: number }> = [];
      rows.forEach((row) => {
        const runKey = `${day} ${row.key}`;
        const runId = (lineRunRef.current[runKey] ?? 0) + 1;
        lineRunRef.current[runKey] = runId;
        const text = row.text.trim();
        const local = findLocalMatch(text, current.corrections, current.savedMeals);
        if (local) {
          logEntry(draftFromParts(local, text, day, local.source, { confidence: local.confidence, sourceLabel: local.sourceLabel }), text);
          announce(`${text}: ${local.macros.calories.toLocaleString()} calories`);
          void feedback("log");
          return;
        }
        if (!current.settings.openRouterKey.trim()) {
          setStatus(row.key, { phase: "needs-calories", runId });
          return;
        }
        setStatus(row.key, { phase: shouldUseWebSearch(text) ? "searching" : "estimating", runId });
        remote.push({ row, runId });
      });

      for (let start = 0; start < remote.length; start += MAX_LINES_PER_REQUEST) {
        const chunk = remote.slice(start, start + MAX_LINES_PER_REQUEST);
        const lines = chunk.map(({ row }) => row.text.trim());
        try {
          const { location, context } = await agentContext(lines);
          const results = await estimateTextLines(
            lines,
            { apiKey: current.settings.openRouterKey, model: current.settings.openRouterModel, bias: current.settings.calorieBias },
            context
          );
          let logged = 0;
          chunk.forEach(({ row, runId }, index) => {
            if (!currentRun(row, runId)) return;
            const result = results[index];
            if (!stillWanted(row) || (!onThisDay() && result?.status !== "ok")) {
              if (onThisDay()) setStatus(row.key, null);
              return;
            }
            const text = row.text.trim();
            if (!result || result.status === "error") {
              failLine(row, runId, result?.error.message ?? "No estimate came back for this line.", false);
            } else if (result.status === "not-food") {
              notFoodLines.add(row.norm);
              setStatus(row.key, { phase: "not-food", runId, message: result.note });
              announce(`${text}: not logged. ${result.note ?? "Amy does not think this is food."}`);
            } else {
              const { draft } = result;
              logEntry(draftFromParts(draft, text, day, "ai_text", { confidence: draft.confidence, sourceLabel: draft.sourceLabel, assumptions: draft.assumptions }), text);
              delete errorCountRef.current[row.key];
              setStatus(row.key, null);
              announce(`${text}: ${draft.macros.calories.toLocaleString()} calories`);
              logged += 1;
            }
          });
          if (logged) void feedback("log");
          if (location.error && logged) showToast({ kind: "info", message: location.error });
        } catch (error) {
          const agentError = error instanceof AgentError ? error : new AgentError("network", error instanceof Error ? error.message : "The estimate failed.");
          const manualNow = needsSettings(agentError);
          // These lines are tried again when the person comes back to their day.
          if (!onThisDay()) return;
          chunk.forEach(({ row, runId }) => {
            if (currentRun(row, runId)) failLine(row, runId, agentError.message, manualNow);
          });
          reportAgentError(agentError);
          if (agentError.fatal) {
            remote.slice(start + MAX_LINES_PER_REQUEST).forEach(({ row, runId }) => failLine(row, runId, agentError.message, manualNow));
            return;
          }
        }
      }
    },
    [agentContext, failLine, logEntry, reportAgentError, setStatus, showToast]
  );

  const reestimateEntry = useCallback(
    async (entry: FoodEntry, options: { manual?: boolean } = {}) => {
      const current = dataRef.current;
      if (!current) return;
      const row = buildLineRows(workingTextRef.current, entriesRef.current, {}, true).find((item) => item.entry?.id === entry.id);
      const text = (row?.text ?? entry.rawInput ?? entry.title).trim();
      if (!text) return;
      if (!current.settings.openRouterKey.trim()) {
        if (options.manual) showToast({ kind: "info", message: "Add an OpenRouter key in Settings to re-estimate.", actionLabel: "Settings", onAction: () => openModal("settings") });
        return;
      }
      const key = row?.key ?? "";
      const runKey = `${entry.day} ${key}`;
      const finished = () => {
        if (key && selectedDayRef.current === entry.day) setStatus(key, null);
      };
      // The line already reads differently, so a refresh that failed must say the calories are old.
      const reportStale = (reason: string) =>
        showToast({ kind: "error", message: `"${text}" still shows ${entry.macros.calories.toLocaleString()} cal from before your edit. ${reason}`, actionLabel: "Retry", onAction: () => void reestimateRef.current(entry) });
      const runId = (lineRunRef.current[runKey] ?? 0) + 1;
      if (key) {
        lineRunRef.current[runKey] = runId;
        setStatus(key, { phase: shouldUseWebSearch(text) ? "searching" : "estimating", runId });
      }
      try {
        const { context } = await agentContext([text]);
        const [result] = await estimateTextLines(
          [text],
          { apiKey: current.settings.openRouterKey, model: current.settings.openRouterModel, bias: current.settings.calorieBias },
          context
        );
        finished();
        const latest = dataRef.current?.entries.find((item) => item.id === entry.id);
        if (!latest) return;
        // A newer run for this line, or numbers the user confirmed meanwhile, win over this reply.
        if (key && lineRunRef.current[runKey] !== runId) return;
        if (!options.manual && (latest.userEdited || latest.source !== "ai_text")) return;
        if (result?.status === "ok") {
          const { draft } = result;
          // Only a successful manual re-estimate replaces what was remembered for this line.
          if (options.manual) forgetFood(text);
          updateEntry(entry.id, {
            title: draft.title.trim() || text,
            servingLabel: draft.servingLabel,
            macros: draft.macros,
            portion: draft.portion,
            items: draft.items,
            assumptions: draft.assumptions,
            confidence: draft.confidence,
            sourceLabel: draft.sourceLabel,
            source: "ai_text",
            userEdited: undefined
          });
          if (options.manual) showToast({ kind: "success", message: `Re-estimated: ${draft.macros.calories.toLocaleString()} cal` });
        } else if (options.manual) {
          showToast({ kind: "error", message: result?.status === "error" ? result.error.message : "Amy does not think this line is food." });
        } else {
          reportStale(result?.status === "error" ? result.error.message : "Amy does not think this line is food.");
        }
      } catch (error) {
        finished();
        const agentError = error instanceof AgentError ? error : new AgentError("network", "The estimate failed.");
        if (options.manual) reportAgentError(agentError);
        else reportStale(agentError.message);
      }
    },
    [agentContext, forgetFood, openModal, reportAgentError, setStatus, showToast, updateEntry]
  );
  const reestimateRef = useRef(reestimateEntry);
  reestimateRef.current = reestimateEntry;

  // Undo puts the old text back only if nothing changed since; otherwise the lines are appended to
  // what is there now, so newer typing survives. Entries from another day go back to that day's note.
  const undoRemoval = useCallback(
    (removed: FoodEntry[], textBefore: string, textAfter: string) => {
      const { here, elsewhere, next } = undoRemovedLines(selectedDayRef.current, workingTextRef.current, textBefore, textAfter, removed, entriesRef.current);
      elsewhere.forEach((entry) => restoreEntry(entry));
      if (next === null) return;
      here.forEach((entry) => restoreEntry(entry, next.trimEnd()));
      entriesRef.current = [...here, ...entriesRef.current];
      externalNoteRef.current = next.trimEnd();
      animateLayout();
      applyText(next);
      setCommitLast(true);
    },
    [applyText, restoreEntry]
  );

  // Once an edited line is finished, its numbers follow what it now says.
  const settleLineEdits = useCallback(
    (leaving = false) => {
      const { originals } = lineEditsRef.current;
      if (!originals.size) return;
      const text = workingTextRef.current;
      const rows = buildLineRows(text, entriesRef.current, {}, leaving || commitLastRef.current);
      Array.from(originals.values()).forEach((original) => {
        const row = rows.find((item) => item.entry?.id === original.id);
        if (row && !row.completed) return;
        originals.delete(original.id);
        if (!row?.entry) return;
        const match = findLocalMatch(row.text, dataRef.current?.corrections ?? [], dataRef.current?.savedMeals ?? []);
        const verdict = judgeLineEdit(original, row.text, match);
        if (verdict === "known" && match) {
          const { kind: _kind, ...food } = match;
          const patch = { ...food, portion: food.portion, items: food.items, assumptions: undefined, userEdited: undefined };
          updateEntry(original.id, patch);
          entriesRef.current = entriesRef.current.map((entry) => (entry.id === original.id ? { ...entry, ...patch } : entry));
        } else if (verdict === "reestimate") {
          void reestimateEntry(row.entry);
        } else if (verdict === "replace") {
          const undoText = withOriginalLine(text, entriesRef.current, original);
          deleteEntry(original.id);
          entriesRef.current = entriesRef.current.filter((entry) => entry.id !== original.id);
          showToast({
            kind: "info",
            message: `Removed ${original.title} (${original.macros.calories.toLocaleString()} cal). The line is a new food now.`,
            actionLabel: "Undo",
            onAction: () => undoRemoval([original], undoText, text)
          });
        }
      });
    },
    [deleteEntry, reestimateEntry, showToast, undoRemoval, updateEntry]
  );

  const pendingRows = useCallback(
    (finishLast: boolean) =>
      buildLineRows(workingTextRef.current, entriesRef.current, statusRef.current, finishLast).filter(
        (row) => row.completed && !row.entry && !row.status && isLoggableLine(row.text) && !notFoodLines.has(row.norm)
      ),
    []
  );

  const analyzePending = useCallback(
    (finishLast: boolean) => {
      const pending = pendingRows(finishLast);
      if (pending.length) void analyzeRows(pending);
    },
    [analyzeRows, pendingRows]
  );

  // Before another day is shown: save the note and finish its lines, so none stays unlogged or stale there.
  const leaveDay = useCallback(() => {
    persistNote(selectedDayRef.current, workingTextRef.current);
    settleLineEdits(true);
    analyzePending(withoutUnsentLine(workingTextRef.current, unsentPrefillRef.current) === workingTextRef.current);
  }, [analyzePending, persistNote, settleLineEdits]);

  // Estimate completed lines that have no entry yet. Everything pending goes out as one batch.
  // Nothing is estimated while dictation is still producing interim text.
  useEffect(() => {
    const previousText = analyzedTextRef.current;
    analyzedTextRef.current = workingText;
    if (!data || listening) return;
    // The pause below batches lines for the AI and lets half-typed ones settle. Known food needs neither.
    const known = rowsKnownOnEnter(previousText, workingText, pendingRows(commitLastRef.current), data.corrections, data.savedMeals);
    if (known.length) void analyzeRows(known);
    const timer = setTimeout(() => analyzePending(commitLastRef.current), ANALYZE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [analyzePending, analyzeRows, commitLast, data, entries, listening, pendingRows, retryTick, selectedDay, workingText]);

  // A line edited in place keeps its entry until typing settles.
  useEffect(() => {
    if (!lineEditsRef.current.originals.size) return;
    const timer = setTimeout(() => settleLineEdits(), REESTIMATE_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [commitLast, settleLineEdits, workingText]);

  // An edit left behind in the background is settled at once: Android may never bring Amy back.
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "background") settleLineEdits(true);
    });
    return () => subscription.remove();
  }, [settleLineEdits]);

  // Adding a key later turns the "+ cal" placeholders back into estimates.
  useEffect(() => {
    if (!hasKey) return;
    setLineStatuses((current) => {
      const next = Object.fromEntries(Object.entries(current).filter(([, status]) => status.phase !== "needs-calories"));
      return Object.keys(next).length === Object.keys(current).length ? current : next;
    });
  }, [hasKey]);

  useEffect(() => {
    if (!focusSignal) return;
    inputRef.current?.focus();
  }, [focusSignal]);

  useEffect(() => {
    const clean = sanitizePrefill(prefillText);
    if (!clean) return;
    const key = `${focusSignal}:${clean}`;
    if (lastPrefillRef.current === key) return;
    lastPrefillRef.current = key;
    // Prefilled text is never auto-submitted: it lands on the last line and waits for Enter. A second
    // link replaces the first one's unsent line, because a line that is no longer last counts as finished.
    const current = withoutUnsentLine(workingTextRef.current, unsentPrefillRef.current);
    unsentPrefillRef.current = clean;
    animateLayout();
    applyText(current.trim() ? `${current.trimEnd()}\n${clean}` : clean);
    setCommitLast(false);
    inputRef.current?.focus();
  }, [applyText, focusSignal, prefillText]);

  const abortDictation = useCallback(() => {
    dictationRequestedRef.current = false;
    acceptingSpeechRef.current = false;
    setListening(false);
    try {
      ExpoSpeechRecognitionModule.abort();
    } catch {
      // Dictation may already be inactive when Android sends a late end/error event.
    }
  }, []);

  useEffect(() => {
    return () => {
      if (dockBlurTimerRef.current) clearTimeout(dockBlurTimerRef.current);
      dictationRequestedRef.current = false;
      acceptingSpeechRef.current = false;
      try {
        ExpoSpeechRecognitionModule.abort();
      } catch {
        // Ignore cleanup races with native recognition teardown.
      }
    };
  }, []);

  useEffect(() => {
    const show = Keyboard.addListener("keyboardDidShow", (event: KeyboardEvent) => {
      setKeyboardOpen(true);
      const windowHeight = Dimensions.get("window").height;
      setKeyboardHeight(Math.max(0, windowHeight - event.endCoordinates.screenY));
    });
    const hide = Keyboard.addListener("keyboardDidHide", () => {
      setKeyboardOpen(false);
      setKeyboardHeight(0);
    });
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);

  useEffect(() => {
    if (keyboardOpen) setCalorieOverlayVisible(false);
  }, [keyboardOpen]);

  useSpeechRecognitionEvent("start", () => {
    if (!dictationRequestedRef.current) {
      abortDictation();
      return;
    }
    acceptingSpeechRef.current = true;
    setListening(true);
  });
  useSpeechRecognitionEvent("end", () => abortDictation());
  useSpeechRecognitionEvent("error", (event) => {
    dictationRequestedRef.current = false;
    acceptingSpeechRef.current = false;
    setListening(false);
    if (event.error === "no-speech" || event.error === "speech-timeout") {
      showToast({ kind: "info", message: "Amy did not hear anything. Tap the mic to try again." });
    } else if (event.error !== "aborted") {
      showToast({ kind: "error", message: event.message || "Dictation stopped." });
    }
  });
  useSpeechRecognitionEvent("result", (event) => {
    if (!acceptingSpeechRef.current) return;
    const transcript = event.results[0]?.transcript?.trim();
    if (!transcript) return;
    const base = speechBaseTextRef.current;
    const nextText = base ? `${base}\n${transcript}` : transcript;
    animateLayout();
    unsentPrefillRef.current = "";
    applyText(nextText);
    // Interim transcripts are not finished lines; only the final one may be logged.
    setCommitLast(Boolean(event.isFinal));
    if (event.isFinal) {
      // A finished dictation is a finished line: log it without needing the keyboard's Enter.
      persistNote(selectedDay, nextText);
      abortDictation();
    }
  });

  const performDaySwipe = useCallback(
    (dx: number, dy: number) => {
      if (!isDaySwipeGesture({ dx, dy })) return false;
      const now = Date.now();
      if (now - lastDaySwipeAtRef.current < 300) return true;
      lastDaySwipeAtRef.current = now;
      leaveDay();
      // Only a real blur consumes this flag; blurring an unfocused input fires no blur event.
      skipNextBlurSaveRef.current = inputRef.current?.isFocused() === true;
      Keyboard.dismiss();
      inputRef.current?.blur();
      animateLayout();
      void feedback("swipe");
      shiftDay(dx < 0 ? 1 : -1);
      return true;
    },
    [leaveDay, shiftDay]
  );

  const rememberTouchStart = (event: GestureResponderEvent) => {
    const touch = event.nativeEvent.touches?.[0] ?? event.nativeEvent.changedTouches?.[0];
    if (!touch) return;
    touchStartRef.current = { x: touch.pageX, y: touch.pageY };
  };

  const finishTouchSwipe = (event: GestureResponderEvent) => {
    const touch = event.nativeEvent.changedTouches?.[0] ?? event.nativeEvent.touches?.[0];
    const start = touchStartRef.current;
    touchStartRef.current = null;
    if (!touch || !start) return;
    performDaySwipe(touch.pageX - start.x, touch.pageY - start.y);
  };

  const panResponder = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponder: (_, gesture) => isDaySwipeGesture(gesture),
        onMoveShouldSetPanResponderCapture: (_, gesture) => isDaySwipeGesture(gesture),
        onPanResponderRelease: (_, gesture) => {
          performDaySwipe(gesture.dx, gesture.dy);
        },
        onPanResponderTerminationRequest: () => false,
        onShouldBlockNativeResponder: () => true
      }),
    [performDaySwipe]
  );

  const toggleDictation = useCallback(async () => {
    const recognitionState = await ExpoSpeechRecognitionModule.getStateAsync().catch(() => "inactive");
    if (listening || acceptingSpeechRef.current || recognitionState === "starting" || recognitionState === "recognizing" || recognitionState === "stopping") {
      persistNote(selectedDay, workingTextRef.current);
      commitTypedLine();
      abortDictation();
      return;
    }
    if (!ExpoSpeechRecognitionModule.isRecognitionAvailable()) {
      showToast({ kind: "error", message: "Speech recognition is not available on this device." });
      return;
    }
    const permission = await ExpoSpeechRecognitionModule.requestPermissionsAsync();
    if (!permission.granted) {
      showToast({ kind: "error", message: "Microphone permission is needed for dictation." });
      return;
    }
    speechBaseTextRef.current = workingTextRef.current.trim();
    dictationRequestedRef.current = true;
    acceptingSpeechRef.current = true;
    setListening(true);
    const language = dataRef.current?.settings.dictationLanguage;
    try {
      ExpoSpeechRecognitionModule.start({
        lang: !language || language === "auto" ? deviceLocale() : language,
        interimResults: true,
        maxAlternatives: 1,
        continuous: false,
        addsPunctuation: false,
        contextualStrings: ["calories", "protein", "chicken", "rice", "toast", "grams", "ounces", "sauce"]
      });
      showToast({ kind: "info", message: "Listening. Say what you ate.", durationMs: 1800 });
    } catch {
      dictationRequestedRef.current = false;
      acceptingSpeechRef.current = false;
      setListening(false);
      showToast({ kind: "error", message: "Dictation could not start on this device." });
    }
  }, [abortDictation, commitTypedLine, listening, persistNote, selectedDay, showToast]);

  useEffect(() => {
    if (!dictationSignal || lastDictationSignalRef.current === dictationSignal) return;
    lastDictationSignalRef.current = dictationSignal;
    inputRef.current?.focus();
    const timer = setTimeout(() => {
      void toggleDictation();
    }, 220);
    return () => clearTimeout(timer);
  }, [dictationSignal, toggleDictation]);

  const handleTextChange = (value: string) => {
    const previous = workingTextRef.current;
    const change = applyNoteChange(previous, value, entriesRef.current, lineEditsRef.current);
    entriesRef.current = change.entries;
    lineEditsRef.current = change.edits;
    change.patches.forEach(({ id, patch }) => updateEntry(id, patch));
    change.removed.forEach((entry) => deleteEntry(entry.id));

    // Held Backspace takes several foods one after another; one Undo brings them all back.
    const earlier = removalRef.current?.text === previous && value.length < previous.length && Date.now() - removalRef.current.at < 8000 ? removalRef.current : null;
    if (earlier) earlier.text = value;
    if (change.removed.length) {
      const removal = {
        removed: [...(earlier?.removed ?? []), ...change.removed],
        undoText: earlier?.undoText ?? change.undoText,
        text: value,
        at: Date.now()
      };
      removalRef.current = removal;
      const removedCalories = removal.removed.reduce((sum, entry) => sum + entry.macros.calories, 0);
      showToast({
        kind: "info",
        message: removal.removed.length === 1 ? `Removed ${removal.removed[0]?.title ?? "food"} (${removedCalories.toLocaleString()} cal)` : `Removed ${removal.removed.length} foods (${removedCalories.toLocaleString()} cal)`,
        actionLabel: "Undo",
        onAction: () => undoRemoval(removal.removed, removal.undoText, removal.text)
      });
    }

    applyText(value);
    unsentPrefillRef.current = "";
    setCommitLast(false);
    if (calorieOverlayVisible) setCalorieOverlayVisible(false);
  };

  const replaceLineForEntry = (entry: FoodEntry, replacement: string | null) => {
    const rows = buildLineRows(workingTextRef.current, entriesRef.current, {});
    const index = rows.find((row) => row.entry?.id === entry.id)?.index;
    if (index === undefined) return workingTextRef.current;
    const lines = rows.map((row) => row.text);
    if (replacement === null) lines.splice(index, 1);
    else lines[index] = replacement.replace(/[\r\n]+/g, " ");
    const next = lines.join("\n");
    animateLayout();
    applyText(next);
    persistNote(selectedDay, next);
    return next;
  };

  const saveEntry = (entry: FoodEntry, patch: Partial<FoodEntry>) => {
    // Numbers saved by hand are not replaced by a re-estimate that was queued by an earlier edit.
    lineEditsRef.current.originals.delete(entry.id);
    const titleChanged = typeof patch.title === "string" && patch.title.trim() && patch.title !== entry.title;
    const rawInput = titleChanged ? (patch.title ?? entry.title) : (entry.rawInput ?? entry.title);
    updateEntry(entry.id, titleChanged ? { ...patch, rawInput } : patch);
    if (titleChanged) replaceLineForEntry(entry, rawInput);
    const merged = { ...entry, ...patch };
    // Confirmed numbers are remembered, so typing this line again is instant and consistent.
    if (patch.userEdited) rememberFood(rawInput, merged);
    setEditingEntryId(null);
    showToast({ kind: "success", message: patch.userEdited ? `Saved. Amy will reuse this for "${rawInput.trim()}".` : "Food updated." });
  };

  const removeEntry = (entry: FoodEntry) => {
    const previousText = workingTextRef.current;
    deleteEntry(entry.id);
    const afterText = replaceLineForEntry(entry, null);
    entriesRef.current = entriesRef.current.filter((item) => item.id !== entry.id);
    setEditingEntryId(null);
    showToast({
      kind: "info",
      message: `Removed ${entry.title}`,
      actionLabel: "Undo",
      onAction: () => undoRemoval([entry], previousText, afterText)
    });
  };

  const createManualEntry = (line: string, fields: FoodFields) => {
    const text = line.trim();
    logEntry(draftFromParts(fields, text, selectedDay, "manual", { confidence: 1, sourceLabel: "Manual" }), text);
    rememberFood(text, fields);
    if (manualLine) setStatus(manualLine.key, null);
    setManualLine(null);
    void feedback("log");
    showToast({ kind: "success", message: `Logged ${fields.macros.calories.toLocaleString()} cal. Amy will remember "${text}".` });
  };

  const saveAsMeal = (fields: FoodFields) => {
    addSavedMeal({ title: fields.title, servingLabel: fields.servingLabel, macros: fields.macros, portion: fields.portion });
    showToast({ kind: "success", message: `"${fields.title}" added to saved meals.` });
  };

  const retryLine = (row: LineRow) => {
    setStatus(row.key, null);
    setRetryTick((tick) => tick + 1);
  };

  if (!data) return null;

  const calorieProgress = data.goal.dailyCalories > 0 ? totals.calories / data.goal.dailyCalories : 0;
  const remaining = data.goal.dailyCalories - totals.calories;
  const onToday = selectedDay === today;
  const lastRow = lineRows[lineRows.length - 1];
  const showEnterHint = inputFocused && lastRow && !lastRow.completed && !lastRow.entry && isLoggableLine(lastRow.text);

  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === "ios" ? "padding" : undefined}
      style={styles.screen}
      onTouchStart={rememberTouchStart}
      onTouchEnd={finishTouchSwipe}
      {...panResponder.panHandlers}
    >
      <View style={[styles.top, compactChrome && styles.topCompact, { top: floatingHeaderTop }]}>
        <Image source={require("../../assets/logo.png")} style={[styles.logo, compactChrome && styles.logoCompact]} />
        <InteractivePressable
          accessibilityRole="button"
          accessibilityLabel={onToday ? "Today" : `${labelForDay(selectedDay)}. Jump to today`}
          accessibilityHint={onToday ? "Swipe left or right on the log, or use the actions menu, to change days." : "Returns the log to today's date."}
          accessibilityActions={[
            { name: "increment", label: "Next day" },
            { name: "decrement", label: "Previous day" }
          ]}
          onAccessibilityAction={(event) => {
            leaveDay();
            shiftDay(event.nativeEvent.actionName === "increment" ? 1 : -1);
          }}
          onPress={() => {
            if (onToday) {
              showToast({ kind: "info", message: "Swipe left or right to change days.", durationMs: 1800 });
              return;
            }
            leaveDay();
            goToToday();
          }}
          style={[styles.todayPill, compactChrome && styles.todayPillCompact, !onToday && styles.todayPillAway]}
        >
          <Text style={[styles.todayText, compactChrome && styles.todayTextCompact]}>{labelForDay(selectedDay)}</Text>
          {onToday ? null : <Text style={styles.todayHint}>Tap for today</Text>}
        </InteractivePressable>
        <View style={[styles.topActions, compactChrome && styles.topActionsCompact]}>
          <InteractivePressable
            accessibilityRole="button"
            accessibilityLabel={`${streakCount} day streak`}
            accessibilityHint="Opens stats and streak details."
            onPress={() => openModal("stats")}
            style={[styles.streakPill, compactChrome && styles.streakPillCompact]}
          >
            <Flame size={compactChrome ? 18 : 20} color={colors.orange} fill={colors.orange} strokeWidth={2.2} />
            <Text style={[styles.streakText, compactChrome && styles.streakTextCompact]}>{streakCount}</Text>
          </InteractivePressable>
          <InteractivePressable
            accessibilityRole="button"
            accessibilityLabel="Open settings"
            accessibilityHint="Edit goals, AI settings, import, export, and app preferences."
            onPress={() => openModal("settings")}
            style={[styles.settingsPill, compactChrome && styles.settingsPillCompact]}
          >
            <Settings size={compactChrome ? 20 : 22} color={colors.ink} strokeWidth={2.5} />
          </InteractivePressable>
        </View>
      </View>

      {saveError ? (
        <View accessibilityRole="alert" accessibilityLiveRegion="assertive" style={[styles.saveBanner, { top: floatingHeaderTop + FLOATING_HEADER_HEIGHT + 8 }]}>
          <Text style={styles.saveBannerText}>{saveError}</Text>
        </View>
      ) : null}

      <View style={styles.body}>
        <View style={styles.logArea}>
          <View style={styles.noteColumn}>
            <TextInput
              ref={inputRef}
              value={workingText}
              onChangeText={handleTextChange}
              onFocus={() => {
                if (dockBlurTimerRef.current) clearTimeout(dockBlurTimerRef.current);
                setInputFocused(true);
              }}
              onBlur={() => {
                if (skipNextBlurSaveRef.current) skipNextBlurSaveRef.current = false;
                else {
                  persistNote(selectedDay, workingTextRef.current);
                  commitTypedLine();
                }
                if (dockBlurTimerRef.current) clearTimeout(dockBlurTimerRef.current);
                dockBlurTimerRef.current = setTimeout(() => setInputFocused(false), 180);
              }}
              multiline
              scrollEnabled
              onScroll={(event) => noteScrollY.setValue(event.nativeEvent.contentOffset.y)}
              placeholder={hasKey ? "Start logging your meals…\nOne food per line, then Enter." : "Start logging your meals…\nTry: protein shake 160 cal"}
              placeholderTextColor={colors.dim}
              accessibilityLabel={`Food log for ${labelForDay(selectedDay)}`}
              style={[styles.noteInput, { paddingTop: contentTopInset, paddingBottom: dockReserve }]}
            />

            <View importantForAccessibility="no-hide-descendants" accessibilityElementsHidden style={styles.measureLayer}>
              <Text onTextLayout={(event) => setSampleLineHeight(event.nativeEvent.lines[0]?.height || null)} style={styles.measureText}>
                M
              </Text>
              {lineRows.map((row) => (
                <Text
                  key={`measure-${row.key}`}
                  onTextLayout={(event) => rememberLineHeight(row.key, event)}
                  style={[styles.measureText, { width: measuredTextWidth }]}
                >
                  {row.text || " "}
                </Text>
              ))}
            </View>
          </View>

          <View style={[styles.lineRailViewport, { width: railWidth }]}>
            <View style={[styles.lineRailClip, { marginTop: contentTopInset, marginBottom: dockReserve }]}>
              <Animated.View style={[styles.lineRail, { width: railWidth, transform: [{ translateY: Animated.multiply(noteScrollY, -1) }] }]}>
                {lineRows.map((row) => {
                  const rowHeight = lineHeights[row.key] ?? noteLineHeight;
                  // The verdict outlives the status, which is dropped when the line moves or the day changes.
                  const phase = row.status?.phase ?? (row.completed && !row.entry && notFoodLines.has(row.norm) ? "not-food" : undefined);
                  let content: React.ReactNode = null;

                  if (phase === "estimating" || phase === "searching") {
                    content = <PhaseIndicator label={activePhaseText[phase]} />;
                  } else if (row.entry) {
                    const entry = row.entry;
                    const low = isLowConfidence(entry);
                    const label = `${low ? "~" : ""}${entry.macros.calories.toLocaleString()} cal`;
                    content = (
                      <InteractivePressable
                        accessibilityRole="button"
                        accessibilityLabel={`Edit ${entry.title}, ${entry.macros.calories} calories${low ? ", low confidence estimate" : ""}`}
                        accessibilityHint="Opens the nutrition editor for this log line."
                        feedbackKind="edit"
                        onPress={() => setEditingEntryId(entry.id)}
                        style={[styles.lineCalorieHit, calorieHitStyle]}
                      >
                        <Text numberOfLines={1} maxFontSizeMultiplier={1.3} style={[styles.sideCalories, low && styles.sideCaloriesLow]}>
                          {label}
                        </Text>
                      </InteractivePressable>
                    );
                  } else if (phase === "error") {
                    content = (
                      <InteractivePressable
                        accessibilityRole="button"
                        accessibilityLabel={`Estimate failed for ${row.text.trim()}. Retry`}
                        accessibilityHint={row.status?.message}
                        accessibilityActions={[{ name: "longpress", label: "Enter calories manually" }]}
                        onAccessibilityAction={() => setManualLine({ key: row.key, text: row.text })}
                        onPress={() => retryLine(row)}
                        onLongPress={() => setManualLine({ key: row.key, text: row.text })}
                        style={[styles.lineCalorieHit, calorieHitStyle]}
                      >
                        <View style={[styles.lineChip, styles.lineChipError]}>
                          <Text style={[styles.lineChipText, styles.lineChipErrorText]}>Retry</Text>
                        </View>
                      </InteractivePressable>
                    );
                  } else if (phase === "needs-calories") {
                    content = (
                      <InteractivePressable
                        accessibilityRole="button"
                        accessibilityLabel={`Add calories for ${row.text.trim()}`}
                        accessibilityHint={row.status?.message ? `${row.status.message} Opens manual calorie entry for this line.` : "Opens manual calorie entry for this line."}
                        feedbackKind="edit"
                        onPress={() => setManualLine({ key: row.key, text: row.text })}
                        style={[styles.lineCalorieHit, calorieHitStyle]}
                      >
                        <View style={styles.lineChip}>
                          <Text style={styles.lineChipText}>+ cal</Text>
                        </View>
                      </InteractivePressable>
                    );
                  } else if (phase === "not-food") {
                    content = (
                      <InteractivePressable
                        accessibilityRole="button"
                        accessibilityLabel={`${row.text.trim()} was not logged as food. Estimate anyway`}
                        accessibilityHint={row.status?.message ?? "Amy did not think this line is food."}
                        accessibilityActions={[{ name: "longpress", label: "Enter calories manually" }]}
                        onAccessibilityAction={() => setManualLine({ key: row.key, text: row.text })}
                        onPress={() => {
                          notFoodLines.delete(row.norm);
                          retryLine(row);
                        }}
                        onLongPress={() => setManualLine({ key: row.key, text: row.text })}
                        style={[styles.lineCalorieHit, calorieHitStyle]}
                      >
                        <View style={[styles.lineChip, styles.lineChipMuted]}>
                          <Text style={[styles.lineChipText, styles.lineChipMutedText]}>Not food?</Text>
                        </View>
                      </InteractivePressable>
                    );
                  } else if (showEnterHint && row.key === lastRow?.key) {
                    content = (
                      <Text maxFontSizeMultiplier={1.3} style={styles.enterHint}>
                        ↵ to log
                      </Text>
                    );
                  }

                  return (
                    <View key={row.key} style={[styles.lineRailSlot, { height: rowHeight }]}>
                      {content}
                    </View>
                  );
                })}
              </Animated.View>
            </View>
          </View>
        </View>
      </View>

      {calorieOverlayVisible ? (
        <View style={[styles.calorieOverlay, { bottom: dockBottom + 66 }]}>
          <Text style={styles.overlayTitle}>{onToday ? "Today" : labelForDay(selectedDay)}</Text>
          <View style={styles.overlayCalorieRow}>
            <View style={styles.overlayCalorieLabel}>
              <Text importantForAccessibility="no" style={styles.overlayCalorieEmoji}>
                🔥
              </Text>
              <Text style={styles.overlayCalorieText}>Calories</Text>
            </View>
            <Text style={styles.overlayCalorieValue}>
              {totals.calories.toLocaleString()} / {data.goal.dailyCalories.toLocaleString()}
            </Text>
          </View>
          <ProgressBar value={calorieProgress} color={remaining < 0 ? colors.orange : colors.green} />
          <Text style={styles.overlayRemaining}>
            {remaining >= 0 ? `${remaining.toLocaleString()} cal left` : `${Math.abs(remaining).toLocaleString()} cal over goal`}
          </Text>
          <View style={styles.overlayRings}>
            <MacroRing label="Carbs" value={totals.carbs} target={data.goal.carbsTarget} color={colors.pink} />
            <MacroRing label="Protein" value={totals.protein} target={data.goal.proteinTarget} color={colors.blue} />
            <MacroRing label="Fat" value={totals.fat} target={data.goal.fatTarget} color={colors.yellow} />
          </View>
        </View>
      ) : null}

      <ToastViewport bottom={dockBottom + 64} />

      <View style={[styles.dock, compactChrome && styles.dockCompact, { left: dockSideInset, right: dockSideInset, bottom: dockBottom }]}>
        <InteractivePressable
          accessibilityRole="button"
          accessibilityLabel={`${totals.calories} calories logged. ${calorieOverlayVisible ? "Hide" : "Show"} details`}
          accessibilityHint="Toggles the calorie and macro summary."
          onPress={() => {
            Keyboard.dismiss();
            setCalorieOverlayVisible((visible) => !visible);
          }}
          style={[styles.caloriePill, compactChrome && styles.caloriePillCompact, calorieOverlayVisible && styles.caloriePillActive]}
        >
          <Text style={styles.calorieEmoji}>🔥</Text>
          <Text style={styles.caloriePillText}>{totals.calories.toLocaleString()}</Text>
        </InteractivePressable>
        <InteractivePressable
          accessibilityRole="button"
          accessibilityLabel={listening ? "Stop dictation" : "Start dictation"}
          accessibilityHint="Dictates a meal into the log."
          accessibilityState={{ selected: listening }}
          onPress={toggleDictation}
          style={[styles.roundButton, compactChrome && styles.roundButtonCompact, listening && styles.roundButtonOn]}
        >
          <Mic size={compactChrome ? 22 : 24} color={listening ? colors.ink : colors.blue} strokeWidth={2.6} />
        </InteractivePressable>
        <InteractivePressable
          accessibilityRole="button"
          accessibilityLabel="Open meal photo capture"
          accessibilityHint="Take or choose meal photos to estimate nutrition."
          onPress={() => openModal("capture", "photo")}
          style={[styles.roundButton, compactChrome && styles.roundButtonCompact]}
        >
          <Camera size={compactChrome ? 22 : 24} color={colors.pink} strokeWidth={2.6} />
        </InteractivePressable>
        <InteractivePressable
          accessibilityRole="button"
          accessibilityLabel="Open saved meals"
          accessibilityHint="Add a saved meal to the log."
          onPress={() => openModal("saved")}
          style={[styles.roundButton, compactChrome && styles.roundButtonCompact]}
        >
          <Plus size={compactChrome ? 24 : 26} color={colors.orange} strokeWidth={2.8} />
        </InteractivePressable>
        <InteractivePressable
          accessibilityRole="button"
          accessibilityLabel="Scan barcode"
          accessibilityHint="Scan a packaged food with Open Food Facts."
          onPress={() => openModal("capture", "barcode")}
          style={[styles.roundButton, compactChrome && styles.roundButtonCompact]}
        >
          <Barcode size={compactChrome ? 22 : 24} color={colors.ink} strokeWidth={2.4} />
        </InteractivePressable>
      </View>

      <FoodEditModal
        entry={editingEntry}
        newLine={editingEntry ? undefined : manualLine?.text}
        canReestimate={hasKey}
        onClose={() => {
          setEditingEntryId(null);
          setManualLine(null);
        }}
        onSave={saveEntry}
        onCreate={createManualEntry}
        onDelete={removeEntry}
        onReestimate={(entry) => {
          lineEditsRef.current.originals.delete(entry.id);
          setEditingEntryId(null);
          void reestimateEntry(entry, { manual: true });
        }}
        onSaveAsMeal={saveAsMeal}
      />
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: colors.bg,
    position: "relative",
    paddingHorizontal: 18,
    paddingBottom: 0
  },
  top: {
    position: "absolute",
    left: 18,
    right: 18,
    height: FLOATING_HEADER_HEIGHT,
    alignItems: "center",
    justifyContent: "center",
    zIndex: 20,
    elevation: 20
  },
  topCompact: {
    left: 14,
    right: 14
  },
  logo: {
    width: 46,
    height: 46,
    borderRadius: 12,
    position: "absolute",
    left: 0,
    top: 3
  },
  logoCompact: {
    width: 42,
    height: 42,
    top: 5
  },
  topActions: {
    position: "absolute",
    right: 0,
    top: 2,
    flexDirection: "row",
    alignItems: "center",
    gap: 8
  },
  topActionsCompact: {
    gap: 6
  },
  todayPill: {
    minWidth: 116,
    maxWidth: 164,
    minHeight: 48,
    paddingHorizontal: 16,
    borderRadius: 999,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: FLOATING_PANEL_BG,
    borderWidth: 1,
    borderColor: FLOATING_PANEL_LINE
  },
  todayPillCompact: {
    minWidth: 104,
    paddingHorizontal: 14
  },
  todayText: {
    color: colors.ink,
    fontSize: 18,
    lineHeight: 22,
    fontWeight: "900"
  },
  todayTextCompact: {
    fontSize: 16
  },
  streakPill: {
    minHeight: 48,
    minWidth: 70,
    borderRadius: 999,
    flexDirection: "row",
    gap: 5,
    paddingLeft: 16,
    paddingRight: 14,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: FLOATING_PANEL_BG,
    borderWidth: 1,
    borderColor: FLOATING_PANEL_LINE
  },
  streakPillCompact: {
    minWidth: 62,
    paddingLeft: 14,
    paddingRight: 12
  },
  settingsPill: {
    minHeight: 48,
    width: 48,
    borderRadius: 999,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: FLOATING_PANEL_BG,
    borderWidth: 1,
    borderColor: FLOATING_PANEL_LINE
  },
  settingsPillCompact: {
    width: 48
  },
  streakText: {
    color: colors.ink,
    fontSize: 19,
    fontWeight: "900"
  },
  streakTextCompact: {
    fontSize: 17
  },
  body: {
    flex: 1
  },
  logArea: {
    flex: 1,
    minHeight: 128,
    flexDirection: "row",
    alignItems: "stretch",
    gap: NOTE_ROW_GAP,
    overflow: "hidden"
  },
  noteColumn: {
    flex: 1,
    minWidth: 0,
    position: "relative",
    overflow: "hidden"
  },
  noteInput: {
    flex: 1,
    color: colors.ink,
    fontSize: 24,
    lineHeight: NOTE_LINE_HEIGHT,
    fontWeight: "500",
    padding: 0,
    paddingBottom: 18,
    textAlignVertical: "top"
  },
  measureLayer: {
    position: "absolute",
    top: 0,
    left: 0,
    opacity: 0,
    pointerEvents: "none"
  },
  measureText: {
    color: colors.ink,
    fontSize: 24,
    lineHeight: NOTE_LINE_HEIGHT,
    fontWeight: "500",
    padding: 0
  },
  lineRailViewport: {
    width: LINE_RAIL_WIDTH,
    alignSelf: "stretch",
    overflow: "hidden"
  },
  lineRailClip: {
    flex: 1,
    overflow: "hidden"
  },
  lineRail: {
    width: LINE_RAIL_WIDTH,
    alignItems: "flex-end"
  },
  lineRailSlot: {
    width: "100%",
    alignItems: "flex-end",
    justifyContent: "flex-start"
  },
  lineCalorieHit: {
    position: "absolute",
    right: 0,
    minWidth: 86,
    alignItems: "flex-end",
    justifyContent: "center"
  },
  sideCalories: {
    color: colors.dim,
    fontSize: 24,
    lineHeight: NOTE_LINE_HEIGHT,
    fontWeight: "800"
  },
  phasePill: {
    minWidth: 100,
    minHeight: 28,
    borderRadius: 999,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 8,
    backgroundColor: colors.panel2,
    borderWidth: 1,
    borderColor: colors.line
  },
  linePhaseText: {
    color: colors.muted,
    fontSize: 12,
    fontWeight: "800"
  },
  lineErrorText: {
    fontSize: 18,
    color: colors.pink
  },
  noticeArea: {
    position: "absolute",
    left: 18,
    right: 18,
    alignItems: "center",
    zIndex: 14,
    elevation: 14
  },
  notice: {
    color: colors.ink,
    fontSize: 14,
    fontWeight: "800",
    textAlign: "center",
    overflow: "hidden",
    borderRadius: 999,
    paddingHorizontal: 14,
    paddingVertical: 8,
    backgroundColor: colors.panel2,
    borderWidth: 1,
    borderColor: colors.line
  },
  dock: {
    position: "absolute",
    left: 18,
    right: 18,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 7
  },
  dockCompact: {
    left: 14,
    right: 14,
    gap: 4
  },
  caloriePill: {
    flex: 1,
    minWidth: 92,
    minHeight: 52,
    borderRadius: 999,
    flexDirection: "row",
    gap: 6,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: FLOATING_PANEL_BG,
    borderWidth: 1,
    borderColor: FLOATING_PANEL_LINE
  },
  caloriePillCompact: {
    minWidth: 84
  },
  caloriePillActive: {
    backgroundColor: FLOATING_PANEL_ACTIVE_BG,
    borderColor: colors.green
  },
  caloriePillText: {
    color: colors.ink,
    fontSize: 19,
    fontWeight: "900"
  },
  calorieEmoji: {
    fontSize: 20,
    lineHeight: 24
  },
  calorieOverlay: {
    position: "absolute",
    left: 18,
    right: 18,
    zIndex: 12,
    borderRadius: 34,
    borderWidth: 1,
    borderColor: "rgba(255, 255, 255, 0.18)",
    backgroundColor: "rgba(32, 32, 34, 0.9)",
    paddingHorizontal: 22,
    paddingTop: 20,
    paddingBottom: 20,
    gap: 14,
    elevation: 16
  },
  overlayTitle: {
    color: colors.ink,
    fontSize: 22,
    fontWeight: "900"
  },
  overlayCalorieRow: {
    minHeight: 30,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 14
  },
  overlayCalorieLabel: {
    minWidth: 0,
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: 8
  },
  overlayCalorieText: {
    color: colors.ink,
    fontSize: 19,
    fontWeight: "900"
  },
  overlayCalorieEmoji: {
    fontSize: 21,
    lineHeight: 24
  },
  overlayCalorieValue: {
    color: colors.ink,
    fontSize: 18,
    fontWeight: "900"
  },
  overlayRings: {
    flexDirection: "row",
    justifyContent: "space-around",
    paddingTop: 4
  },
  roundButton: {
    width: 48,
    height: 48,
    borderRadius: 999,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: FLOATING_PANEL_BG,
    borderWidth: 1,
    borderColor: FLOATING_PANEL_LINE
  },
  roundButtonCompact: {
    width: 48,
    height: 48
  },
  roundButtonOn: {
    backgroundColor: colors.purpleButton
  },
  todayPillAway: {
    borderColor: colors.purple
  },
  todayHint: {
    color: colors.muted,
    fontSize: 10,
    lineHeight: 12,
    fontWeight: "800"
  },
  saveBanner: {
    position: "absolute",
    left: 18,
    right: 18,
    zIndex: 19,
    elevation: 19,
    borderRadius: 14,
    paddingVertical: 8,
    paddingHorizontal: 12,
    backgroundColor: "rgba(255, 51, 101, 0.16)",
    borderWidth: 1,
    borderColor: colors.pink
  },
  saveBannerText: {
    color: colors.ink,
    fontSize: 12,
    lineHeight: 16,
    fontWeight: "800"
  },
  sideCaloriesLow: {
    color: colors.orange
  },
  lineChip: {
    minWidth: 64,
    height: 28,
    borderRadius: 999,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 10,
    backgroundColor: colors.purpleSoft,
    borderWidth: 1,
    borderColor: colors.purple
  },
  lineChipText: {
    color: colors.ink,
    fontSize: 13,
    fontWeight: "900"
  },
  lineChipError: {
    backgroundColor: "rgba(255, 51, 101, 0.14)",
    borderColor: colors.pink
  },
  lineChipErrorText: {
    color: colors.pinkText
  },
  lineChipMuted: {
    backgroundColor: colors.panel2,
    borderColor: colors.line
  },
  lineChipMutedText: {
    color: colors.muted
  },
  enterHint: {
    color: colors.dim,
    fontSize: 12,
    lineHeight: NOTE_LINE_HEIGHT,
    fontWeight: "800"
  },
  overlayRemaining: {
    color: colors.muted,
    fontSize: 14,
    fontWeight: "800"
  }
});
