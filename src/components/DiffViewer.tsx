import React, { useState, useMemo, useRef, useEffect, useLayoutEffect, useCallback } from 'react';
import type { Note } from '../App';
import { format as formatSql } from 'sql-formatter';
import { buildInlineDiffs } from '../utils/inlineDiff.mjs';
import { applyDiffHunk, spliceSegmentLines, textToLines } from '../utils/applyDiffHunk.mjs';
import { computeLineDiff } from '../utils/diffCore.mjs';
import { formatJsonText } from '../utils/jsonTools.mjs';
import { SupportedLanguage } from '../utils/languageDetector';
import { useI18n } from '../i18n';

interface Props {
  notes: Note[];
  /** the currently-open note — used as the LEFT side by default */
  currentNote?: Note | null;
  initialRightNoteId?: string | null;
  initialRightText?: string | null;
  theme?: 'dark' | 'light';
  fontSize?: number;
  /** Persist an edited side back to the note it was loaded from. */
  onSaveNote?: (noteId: string, content: string) => void;
  onCreateNote?: (title: string, content: string, language?: SupportedLanguage) => string;
  onClose: () => void;
}

type DiffOp =
  | { type: 'equal'; left: number; right: number; text: string }
  | { type: 'remove'; left: number; text: string }
  | { type: 'add'; right: number; text: string };

type RowKind = 'equal' | 'remove' | 'add' | 'modify';

type Side = 'left' | 'right';

type UndoApply = {
  targetSide: Side;
  previousText: string;
  targetLine: number;
  message: string;
};

// One search hit, addressed by 0-based line + column range within that line.
type Match = { line: number; start: number; end: number };
type InlineRange = Match;

// Per-side find state. `open` toggles the floating find bar; `currentIdx`
// is the index into the matches array (or -1 when there are none).
type SearchState = {
  open: boolean;
  query: string;
  caseSensitive: boolean;
  currentIdx: number;
};

const EMPTY_SEARCH: SearchState = { open: false, query: '', caseSensitive: false, currentIdx: -1 };

// Normalize bulk-entered text (paste / file load / note load) so the two panes
// compare cleanly: convert CRLF/CR to LF and drop trailing blank lines. Without
// this, pasting content whose clipboard carries a trailing newline renders a
// phantom empty last line on that side — showing "one extra line" against an
// otherwise-identical other side. Per-keystroke edits skip this so intentional
// blank lines while typing are preserved.
function normalizeBulkText(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
}

// Find every occurrence of `query` in `text`, returned per-line so the
// highlight overlay can position each rect. Plain substring search (not regex)
// to stay predictable; non-overlapping matches.
function findMatches(text: string, query: string, caseSensitive: boolean): Match[] {
  if (!query) return [];
  const out: Match[] = [];
  const needle = caseSensitive ? query : query.toLowerCase();
  const lines = text.split('\n');
  for (let line = 0; line < lines.length; line++) {
    const raw = lines[line];
    const hay = caseSensitive ? raw : raw.toLowerCase();
    let from = 0;
    while (from <= hay.length) {
      const idx = hay.indexOf(needle, from);
      if (idx < 0) break;
      out.push({ line, start: idx, end: idx + query.length });
      from = idx + query.length; // non-overlapping
    }
  }
  return out;
}

type PaneSource =
  | { kind: 'note'; noteId: string }
  | { kind: 'blank' };

// One IDEA-style hunk: a contiguous diff region with its line ranges on
// each ORIGINAL side. The SVG ribbon connects [leftFirst..leftLast+1] on
// the left to [rightFirst..rightLast+1] on the right.
type Hunk = {
  // Inclusive 0-based line indices in the original left/right text.
  // If a hunk is a pure addition the left range collapses (leftFirst = leftLast+1 = insertion point).
  // If a hunk is a pure deletion the right range collapses similarly.
  leftFirst: number; leftLast: number;
  rightFirst: number; rightLast: number;
  kind: 'add' | 'remove' | 'modify';
};

// Group ops into hunks. Each hunk = a run of non-equal ops, holding the
// original-line ranges on each side.
function buildHunks(ops: DiffOp[], leftTotal: number, rightTotal: number): Hunk[] {
  const hunks: Hunk[] = [];
  let i = 0;
  let li = 0, ri = 0;
  while (i < ops.length) {
    const op = ops[i];
    if (op.type === 'equal') {
      li = op.left + 1;
      ri = op.right + 1;
      i++;
      continue;
    }
    // start of a hunk
    let removeCount = 0;
    let addCount = 0;
    const leftFirst = li;
    const rightFirst = ri;
    while (i < ops.length && ops[i].type !== 'equal') {
      const o = ops[i];
      if (o.type === 'remove') { removeCount++; li = o.left + 1; }
      else if (o.type === 'add') { addCount++; ri = o.right + 1; }
      i++;
    }
    const leftLast = leftFirst + removeCount - 1;     // -1 if no removes
    const rightLast = rightFirst + addCount - 1;       // -1 if no adds
    let kind: 'add' | 'remove' | 'modify';
    if (removeCount > 0 && addCount > 0) kind = 'modify';
    else if (addCount > 0) kind = 'add';
    else kind = 'remove';
    hunks.push({ leftFirst, leftLast, rightFirst, rightLast, kind });
  }
  // Guard against unused params warnings
  void leftTotal; void rightTotal;
  return hunks;
}

// =============================================================================
// Collapse unchanged fragments (IDEA-style folding)
// -----------------------------------------------------------------------------
// Equal regions between hunks map 1:1 left↔right, so a region collapsed by the
// same amount on both sides keeps the two panes row-aligned. We keep CONTEXT
// lines of unchanged text next to each change and fold the middle into a single
// clickable "⋯ N unchanged lines" strip.
// =============================================================================
const CONTEXT_LINES = 3;
const RIBBON_WIDTH = 28;
// Only fold a gap when doing so hides at least this many lines — otherwise the
// strip would save no space.
const COLLAPSE_MIN = 4;

type CollapseRegion = {
  id: string;
  // Inclusive 0-based hidden line ranges on each side (equal length).
  leftStart: number; leftEnd: number;
  rightStart: number; rightEnd: number;
  count: number;
};

// Derive foldable regions from the hunk list + each side's total line count.
// Walks the equal gaps: before the first hunk, between hunks, and after the
// last. Leading/trailing gaps keep context only on the side facing a change.
function computeCollapseRegions(hunks: Hunk[], leftTotal: number, rightTotal: number): CollapseRegion[] {
  type Gap = { ls: number; le: number; rs: number; re: number; pos: 'lead' | 'mid' | 'trail' | 'all' };
  const gaps: Gap[] = [];
  if (hunks.length === 0) {
    gaps.push({ ls: 0, le: leftTotal - 1, rs: 0, re: rightTotal - 1, pos: 'all' });
  } else {
    gaps.push({ ls: 0, le: hunks[0].leftFirst - 1, rs: 0, re: hunks[0].rightFirst - 1, pos: 'lead' });
    for (let k = 0; k < hunks.length - 1; k++) {
      gaps.push({
        ls: hunks[k].leftLast + 1, le: hunks[k + 1].leftFirst - 1,
        rs: hunks[k].rightLast + 1, re: hunks[k + 1].rightFirst - 1, pos: 'mid'
      });
    }
    const last = hunks[hunks.length - 1];
    gaps.push({ ls: last.leftLast + 1, le: leftTotal - 1, rs: last.rightLast + 1, re: rightTotal - 1, pos: 'trail' });
  }

  const regions: CollapseRegion[] = [];
  for (const g of gaps) {
    const len = g.le - g.ls + 1;
    if (len <= 0) continue;
    // Equal regions must have matching length on both sides — bail if not.
    if (g.le - g.ls !== g.re - g.rs) continue;

    let hlStart: number, hlEnd: number, hrStart: number, hrEnd: number;
    if (g.pos === 'lead') {
      // Only a change below → keep context at the bottom, fold from the top.
      hlStart = g.ls; hlEnd = g.le - CONTEXT_LINES;
      hrStart = g.rs; hrEnd = g.re - CONTEXT_LINES;
    } else if (g.pos === 'trail') {
      // Only a change above → keep context at the top, fold to the end.
      hlStart = g.ls + CONTEXT_LINES; hlEnd = g.le;
      hrStart = g.rs + CONTEXT_LINES; hrEnd = g.re;
    } else {
      // Changes on both sides ('mid') or none at all ('all') → context both ends.
      hlStart = g.ls + CONTEXT_LINES; hlEnd = g.le - CONTEXT_LINES;
      hrStart = g.rs + CONTEXT_LINES; hrEnd = g.re - CONTEXT_LINES;
    }
    const count = hlEnd - hlStart + 1;
    if (count < COLLAPSE_MIN) continue;
    regions.push({ id: `${g.ls}:${g.le}`, leftStart: hlStart, leftEnd: hlEnd, rightStart: hrStart, rightEnd: hrEnd, count });
  }
  return regions;
}

// A display row is either a run of visible document lines or a single fold strip.
type DisplayItem =
  | { type: 'lines'; index: number; startLine: number; endLine: number; startRow: number }
  | { type: 'strip'; index: number; regionId: string; row: number; count: number };

type SideLayout = {
  items: DisplayItem[];
  totalRows: number;
  // rowOfLine[line] = display row of that line's top. rowOfLine[totalLines] = totalRows.
  // Hidden lines map to their strip's row.
  rowOfLine: number[];
  // lineOfRow[row] = document line at that display row (strip rows → first hidden line).
  lineOfRow: number[];
};

// Approximate the browser's soft-wrap layout in display rows. The diff panes
// use a monospace stack and `word-break: break-all`, so measuring glyph widths
// individually keeps line numbers, highlights, and connector ribbons aligned
// with wrapped textarea content (including CJK and other wide glyphs).
let sharedMeasureCanvas: HTMLCanvasElement | null = null;

function getMeasureContext(): CanvasRenderingContext2D | null {
  if (typeof document === 'undefined') return null;
  if (!sharedMeasureCanvas) {
    sharedMeasureCanvas = document.createElement('canvas');
  }
  return sharedMeasureCanvas.getContext('2d');
}

function computeWrappedRowSpans(text: string, contentWidth: number, fontSize: number): number[] {
  const lines = text === '' ? [] : text.split('\n');
  if (contentWidth <= 0) return lines.map(() => 1);
  const ctx = getMeasureContext();
  if (!ctx) return lines.map(() => 1);
  ctx.font = `${fontSize}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
  const spaceWidth = ctx.measureText(' ').width;
  const glyphWidths = new Map<string, number>();
  return lines.map(line => {
    if (!line) return 1;
    let rows = 1;
    let width = 0;
    for (const char of line) {
      let charWidth = char === '\t' ? spaceWidth * 2 : glyphWidths.get(char);
      if (charWidth == null) {
        charWidth = ctx.measureText(char).width;
        glyphWidths.set(char, charWidth);
      }
      if (width > 0 && width + charWidth > contentWidth) {
        rows++;
        width = charWidth;
      } else {
        width += charWidth;
      }
    }
    return rows;
  });
}

// Turn a side's line count + active (non-expanded) collapse regions into an
// ordered list of display items plus line↔row lookup tables.
function buildSideLayout(side: Side, totalLines: number, regions: CollapseRegion[], rowSpans?: number[]): SideLayout {
  const items: DisplayItem[] = [];
  const rowOfLine = new Array(Math.max(totalLines + 1, 1)).fill(0);
  const lineOfRow: number[] = [];

  const startOf = (r: CollapseRegion) => (side === 'left' ? r.leftStart : r.rightStart);
  const endOf = (r: CollapseRegion) => (side === 'left' ? r.leftEnd : r.rightEnd);
  const startMap = new Map<number, CollapseRegion>();
  for (const r of regions) startMap.set(startOf(r), r);
  const sortedStarts = regions.map(startOf).sort((a, b) => a - b);

  let row = 0, line = 0, index = 0;
  while (line < totalLines) {
    const r = startMap.get(line);
    if (r) {
      const e = endOf(r);
      items.push({ type: 'strip', index: index++, regionId: r.id, row, count: r.count });
      for (let l = line; l <= e; l++) rowOfLine[l] = row;
      lineOfRow[row] = line;
      row += 1;
      line = e + 1;
      continue;
    }
    // Emit the visible run up to the next fold start (or EOF).
    let nextStart = totalLines;
    for (const s of sortedStarts) { if (s > line) { nextStart = s; break; } }
    const segStart = line;
    const segEnd = nextStart - 1;
    items.push({ type: 'lines', index: index++, startLine: segStart, endLine: segEnd, startRow: row });
    for (let l = segStart; l <= segEnd; l++) {
      rowOfLine[l] = row;
      const span = Math.max(1, rowSpans?.[l] ?? 1);
      for (let visualRow = 0; visualRow < span; visualRow++) lineOfRow[row + visualRow] = l;
      row += span;
    }
    line = segEnd + 1;
  }
  rowOfLine[totalLines] = row;
  // Keep an editable buffer for a fully-empty side.
  if (items.length === 0) items.push({ type: 'lines', index: 0, startLine: 0, endLine: -1, startRow: 0 });
  return { items, totalRows: row, rowOfLine, lineOfRow };
}

// =============================================================================
// Theme colors
// =============================================================================
type DiffColors = {
  bg: string;
  panelBg: string;
  headerBg: string;
  border: string;
  borderStrong: string;
  text: string;
  textSec: string;
  textDim: string;
  gutterBg: string;
  gutterText: string;
  removeBg: string;
  removeGutter: string;
  removeStrong: string;
  removeMarker: string;
  removeRibbon: string;
  addBg: string;
  addGutter: string;
  addStrong: string;
  addMarker: string;
  addRibbon: string;
  modifyBg: string;
  modifyGutter: string;
  modifyStrong: string;
  modifyRibbon: string;
  accent: string;
  pickerBg: string;
  pickerItemHover: string;
  searchMatch: string;
  searchCurrent: string;
  searchCurrentBorder: string;
  /** Deeper shade over a modified line, used for its exact changed chars. */
  inlineModify: string;
};

// Imperative handle a pane exposes so the parent can focus a specific document
// line + selection range regardless of which segment textarea it lives in.
type PaneHandle = {
  focusRange: (line: number, start: number, end: number) => void;
};

// =============================================================================
// EditablePane — the side's document, split into one textarea per VISIBLE
// segment with clickable "⋯ N unchanged lines" fold strips between them. Per-
// line color bands and a line-number gutter sit behind as overlays. Everything
// is positioned in DISPLAY-ROW space (folded lines removed) via `layout`.
// =============================================================================
function EditablePane(props: {
  side: Side;
  text: string;
  onChange: (v: string) => void;
  hunks: Hunk[];
  layout: SideLayout;
  lineHeight: number;
  fontSize: number;
  wrap: boolean;
  colors: DiffColors;
  paneRef: React.RefObject<HTMLDivElement>;
  /** Report the pane's real client width. A visible vertical scrollbar can
   *  make the two nominally equal panes have different wrapping widths. */
  onViewportWidthChange?: (side: Side, width: number) => void;
  apiRef?: React.MutableRefObject<PaneHandle | null>;
  onScroll: (scrollTop: number, scrollLeft: number, fromSide: Side) => void;
  currentHunkIdx: number;
  toolbar: React.ReactNode;
  autoFocus?: boolean;
  /** Search matches on THIS side, and the index of the active one (-1 = none). */
  matches: Match[];
  /** Changed character ranges inside paired modified lines on this side. */
  inlineRanges: InlineRange[];
  currentMatchIdx: number;
  onFocusPane?: () => void;
  /** Focus left the pane's textareas — parent clears active-edit tracking. */
  onBlurPane?: () => void;
  /** Floating find bar for this side (or null when closed). */
  findBar?: React.ReactNode;
  /** Expand the collapsed region with this id (click on a fold strip). */
  onExpandRegion: (id: string) => void;
  /** Report the doc line the caret is editing, so the parent keeps that
   *  region from auto-collapsing while the user types in it. */
  onActiveLine?: (line: number) => void;
  /** Extra space appended below the document so both panes have matching
   *  total scroll heights — keeps scroll-sync aligned at the bottom. */
  bottomPadding: number;
  /** Shared text-column width used when soft wrap is active so both panes wrap identically. */
  sharedWrapTextWidth?: number;
}) {
  const {
    side, text, onChange, hunks, layout,
    lineHeight, fontSize, wrap, colors, paneRef, apiRef, onScroll, onViewportWidthChange,
    currentHunkIdx, toolbar, autoFocus, bottomPadding, sharedWrapTextWidth,
    matches, inlineRanges, currentMatchIdx, onFocusPane, findBar, onExpandRegion, onActiveLine, onBlurPane
  } = props;
  const { t } = useI18n();
  const numColWidth = 50;
  const gutterFontSize = Math.max(10, fontSize - 2);
  const textPadding = 24; // 12px left + 12px right on the textarea

  const totalLines = text === '' ? 0 : text.split('\n').length;
  const { rowOfLine, totalRows } = layout;
  const docHeight = Math.max(totalRows * lineHeight, 0);

  const docLines = useMemo(() => textToLines(text), [text]);

  // A line is folded away when its display row is a strip row (which reports
  // the region's first line, not this line).
  const isHidden = useCallback((line: number): boolean => {
    const row = rowOfLine[line];
    return layout.lineOfRow[row] !== line;
  }, [rowOfLine, layout.lineOfRow]);

  // Per-segment textarea elements, keyed by display item index. Lets the
  // parent (and internal helpers) focus the right box for a given line.
  const segEls = useRef<Map<number, HTMLTextAreaElement>>(new Map());

  // Absolute document caret offset pending restoration after an edit re-diffs
  // and possibly re-segments the pane (see the useLayoutEffect below).
  const pendingCaretRef = useRef<number | null>(null);

  // Rebuild each visible segment's text from the current document lines.
  const segmentText = useCallback((startLine: number, endLine: number): string => {
    if (endLine < startLine) return '';
    return docLines.slice(startLine, endLine + 1).join('\n');
  }, [docLines]);

  // Splice an edited segment back into the whole document, then bubble up.
  // Also record the caret's new ABSOLUTE document offset so the layout effect
  // can restore it after the re-diff possibly re-segments the pane.
  const handleSegmentChange = useCallback((startLine: number, endLine: number, el: HTMLTextAreaElement) => {
    const value = el.value;
    // Absolute offset of the caret in the whole document = (chars in all lines
    // before this segment) + (caret offset within the segment).
    let segStartOffset = 0;
    for (let i = 0; i < startLine; i++) segStartOffset += (docLines[i]?.length ?? 0) + 1;
    pendingCaretRef.current = segStartOffset + el.selectionStart;
    // Report the doc line the caret sits on so the parent can keep that
    // region unfolded — otherwise an edit that makes the region "unchanged"
    // would collapse it out from under the cursor.
    const caretDocLine = startLine + (value.slice(0, el.selectionStart).split('\n').length - 1);
    onActiveLine?.(caretDocLine);
    onChange(spliceSegmentLines(text, startLine, endLine, value));
  }, [docLines, text, onChange, onActiveLine]);

  // Locate the segment holding `line`, focus its textarea and select [start,end].
  const focusRange = useCallback((line: number, start: number, end: number) => {
    const item = layout.items.find(it => it.type === 'lines' && line >= it.startLine && line <= it.endLine) as
      Extract<DisplayItem, { type: 'lines' }> | undefined;
    const target = item ?? (layout.items.find(it => it.type === 'lines') as Extract<DisplayItem, { type: 'lines' }> | undefined);
    if (!target) return;
    const el = segEls.current.get(target.index);
    if (!el) return;
    let offset = 0;
    for (let i = target.startLine; i < line && i <= target.endLine; i++) offset += (docLines[i]?.length ?? 0) + 1;
    el.focus({ preventScroll: true });
    el.setSelectionRange(offset + start, offset + end);
  }, [layout.items, docLines]);

  useEffect(() => {
    if (!apiRef) return;
    apiRef.current = { focusRange };
    return () => { if (apiRef.current?.focusRange === focusRange) apiRef.current = null; };
  }, [apiRef, focusRange]);

  // Track the scroll container's inner width/height so short documents still
  // fill the pane (no phantom horizontal scroll, and the last segment stretches
  // to fill the blank area below the text so clicks there still land a caret).
  const [availWidth, setAvailWidth] = useState(0);
  const [availHeight, setAvailHeight] = useState(0);
  useEffect(() => {
    const el = paneRef.current;
    if (!el) return;
    const update = () => { setAvailWidth(el.clientWidth); setAvailHeight(el.clientHeight); };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [paneRef]);
  useEffect(() => {
    if (availWidth > 0) onViewportWidthChange?.(side, availWidth);
  }, [availWidth, onViewportWidthChange, side]);

  // Width of the text column: wide enough for the longest line so the pane can
  // scroll horizontally, but never narrower than the available space. Measure
  // the real rendered width with a canvas (a fixed char-width estimate is wrong
  // for CJK/wide glyphs and tabs, which left long lines unreachable at max
  // horizontal scroll).
  const measureCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const textContentWidth = useMemo(() => {
    if (typeof document === 'undefined') return 0;
    let canvas = measureCanvasRef.current;
    if (!canvas) {
      canvas = document.createElement('canvas');
      measureCanvasRef.current = canvas;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return 0;
    ctx.font = `${fontSize}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
    const tab = '  '; // matches the textarea's tabSize of 2
    let max = 0;
    for (const raw of text.split('\n')) {
      const line = raw.indexOf('\t') >= 0 ? raw.replace(/\t/g, tab) : raw;
      const w = ctx.measureText(line).width;
      if (w > max) max = w;
    }
    // +2 leaves room for the caret at the end of the longest line.
    return Math.ceil(max) + textPadding + 2;
  }, [text, fontSize]);
  const availableTextWidth = Math.max(0, availWidth - numColWidth);
  const wrapTextWidth = sharedWrapTextWidth && sharedWrapTextWidth > 0 ? sharedWrapTextWidth : availableTextWidth;
  const colWidth = wrap ? wrapTextWidth : Math.max(textContentWidth, availableTextWidth);

  // Index of the last visible text segment — its textarea is stretched to fill
  // the empty area below the document so clicking anywhere in the blank space
  // still lands a caret (instead of doing nothing).
  const lastLinesIndex = useMemo(() => {
    let idx = -1;
    for (const it of layout.items) if (it.type === 'lines') idx = it.index;
    return idx;
  }, [layout.items]);

  // The left pane is laid out row-reverse (its gutter hugs the center ribbon).
  // A row-reverse flex container anchors its scroll to the RIGHT edge, so any
  // relayout — e.g. editing a long diff line away — makes Chrome snap the
  // horizontal scrollbar to the far right. We track the intended scrollLeft on
  // every scroll and reassert it synchronously after each render (before paint)
  // so the left pane keeps the user's horizontal position instead of jumping.
  const hScrollRef = useRef(0);
  const handlePaneScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    hScrollRef.current = e.currentTarget.scrollLeft;
    onScroll(e.currentTarget.scrollTop, e.currentTarget.scrollLeft, side);
  }, [onScroll, side]);
  useLayoutEffect(() => {
    if (side !== 'left') return;
    const el = paneRef.current;
    if (el && Math.abs(el.scrollLeft - hScrollRef.current) > 1) {
      el.scrollLeft = hScrollRef.current;
    }
  });

  // Restore the text caret after an edit. Every keystroke re-diffs, which can
  // re-segment the pane (segments mount/unmount) and drop the native caret.
  // We stash the caret's ABSOLUTE document offset on edit and, after the
  // re-render, map it back to whichever segment now holds it. Absolute offset
  // survives re-segmentation; a per-segment index would not.
  useLayoutEffect(() => {
    const off = pendingCaretRef.current;
    if (off == null) return;
    pendingCaretRef.current = null;

    // Absolute offset → (doc line, column).
    let acc = 0, lineIdx = 0, col = 0;
    for (let i = 0; i < docLines.length; i++) {
      const len = docLines[i].length;
      if (off <= acc + len) { lineIdx = i; col = off - acc; break; }
      acc += len + 1;
      lineIdx = i; col = len;
    }
    // Find the visible segment holding that line (edited lines are inside a
    // change hunk, which is never folded, so this normally hits directly).
    const target = layout.items.find(
      it => it.type === 'lines' && (it.endLine < it.startLine ? lineIdx === it.startLine : (lineIdx >= it.startLine && lineIdx <= it.endLine))
    ) as Extract<DisplayItem, { type: 'lines' }> | undefined;
    if (!target) return;
    const el = segEls.current.get(target.index);
    if (!el) return;
    let within = 0;
    for (let i = target.startLine; i < lineIdx; i++) within += (docLines[i]?.length ?? 0) + 1;
    within += col;
    el.focus({ preventScroll: true });
    el.setSelectionRange(within, within);
  }, [docLines, layout]);

  // Search highlights use browser text layout instead of canvas measurements.
  // Canvas drifts when CJK fallback fonts, Latin glyphs and spaces are mixed.
  const searchMirrorLines = useMemo(() => {
    const byLine = new Map<number, Array<Match & { current: boolean }>>();
    matches.forEach((match, index) => {
      if (isHidden(match.line)) return;
      const list = byLine.get(match.line) ?? [];
      list.push({ ...match, current: index === currentMatchIdx });
      byLine.set(match.line, list);
    });
    const lines = text.split('\n');
    return [...byLine.entries()]
      .sort(([a], [b]) => a - b)
      .map(([line, ranges]) => ({
        line,
        text: lines[line] ?? '',
        ranges: ranges.sort((a, b) => a.start - b.start)
      }));
  }, [matches, currentMatchIdx, text, isHidden]);

  // Lines that need an inline-diff mirror. Unlike canvas width measurements,
  // this lets the browser lay out the same text with the same CSS as textarea,
  // so CJK/font fallback, punctuation, tabs, zoom and fractional pixels align.
  const inlineMirrorLines = useMemo(() => {
    const byLine = new Map<number, InlineRange[]>();
    for (const range of inlineRanges) {
      if (range.end <= range.start || isHidden(range.line)) continue;
      const list = byLine.get(range.line) ?? [];
      list.push(range);
      byLine.set(range.line, list);
    }
    const lines = text.split('\n');
    return [...byLine.entries()]
      .sort(([a], [b]) => a - b)
      .map(([line, ranges]) => ({
        line,
        text: lines[line] ?? '',
        ranges: ranges.sort((a, b) => a.start - b.start)
      }));
  }, [inlineRanges, text, isHidden]);

  // Per-line kind, indexed by 0-based line in THIS side.
  const lineKinds = useMemo<RowKind[]>(() => {
    const out: RowKind[] = new Array(Math.max(totalLines, 0)).fill('equal');
    for (const h of hunks) {
      if (side === 'left') {
        if (h.leftLast >= h.leftFirst) {
          for (let i = h.leftFirst; i <= h.leftLast; i++) {
            if (i >= 0 && i < out.length) out[i] = h.kind;
          }
        }
      } else {
        if (h.rightLast >= h.rightFirst) {
          for (let i = h.rightFirst; i <= h.rightLast; i++) {
            if (i >= 0 && i < out.length) out[i] = h.kind;
          }
        }
      }
    }
    return out;
  }, [hunks, totalLines, side]);

  const lineBg = (kind: RowKind): string => {
    if (kind === 'equal') return 'transparent';
    if (kind === 'modify') return colors.modifyBg;
    if (kind === 'remove') return colors.removeBg;
    if (kind === 'add') return colors.addBg;
    return 'transparent';
  };

  const gutterLineBg = (kind: RowKind): string => {
    if (kind === 'equal') return 'transparent';
    if (kind === 'modify') return colors.modifyGutter;
    if (kind === 'remove') return colors.removeGutter;
    if (kind === 'add') return colors.addGutter;
    return 'transparent';
  };

  const gutterLineColor = (kind: RowKind): string => {
    if (kind === 'modify') return colors.modifyStrong;
    if (kind === 'remove') return colors.removeStrong;
    if (kind === 'add') return colors.addStrong;
    return colors.gutterText;
  };

  // currentHunkIdx is currently unreferenced — silence unused warnings.
  void currentHunkIdx;

  return (
    <div style={{
      flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column',
      background: colors.panelBg, position: 'relative'
    }}>
      {toolbar}
      {findBar}
      <div
        ref={paneRef}
        onScroll={handlePaneScroll}
        className={side === 'left' ? 'dv-scroll dv-no-vscrollbar' : 'dv-scroll'}
        style={{
          position: 'relative', flex: 1, overflow: 'auto',
          background: colors.panelBg
        }}
      >
        <div style={{
          position: 'relative',
          minHeight: '100%',
          height: Math.max(docHeight + bottomPadding, 0),
          width: numColWidth + colWidth,
          display: 'flex',
          flexDirection: side === 'left' ? 'row-reverse' : 'row'
        }}>
          {/* Line number column — sits on the INNER side of each pane so the
              two number columns end up next to the center ribbon. Sticky on
              the inner edge so numbers stay visible during horizontal scroll.
              Positioned in DISPLAY-ROW space; folded lines are omitted and the
              fold strip gets its own gutter row. */}
          <div style={{
            width: numColWidth, flexShrink: 0,
            position: 'sticky',
            [side === 'left' ? 'right' : 'left']: 0,
            zIndex: 3,
            alignSelf: 'stretch',
            background: colors.gutterBg,
            fontVariantNumeric: 'tabular-nums'
          }}>
            {layout.items.map(item => {
              if (item.type === 'strip') {
                return (
                  <div
                    key={`g-strip-${item.index}`}
                    style={{
                      position: 'absolute',
                      top: item.row * lineHeight,
                      left: 0, right: 0,
                      height: lineHeight,
                      background: colors.gutterBg
                    }}
                  />
                );
              }
              const rows = [];
              for (let ln = item.startLine; ln <= item.endLine; ln++) {
                const k = lineKinds[ln] ?? 'equal';
                rows.push(
                  <div
                    key={`g-${ln}`}
                    style={{
                      position: 'absolute',
                      top: rowOfLine[ln] * lineHeight,
                      left: 0, right: 0,
                      height: Math.max(1, rowOfLine[ln + 1] - rowOfLine[ln]) * lineHeight,
                      padding: '0 8px',
                      textAlign: side === 'left' ? 'right' : 'left',
                      color: gutterLineColor(k),
                      background: gutterLineBg(k),
                      fontSize: gutterFontSize,
                      lineHeight: `${lineHeight}px`,
                      fontWeight: k !== 'equal' ? 700 : 500,
                      userSelect: 'none'
                    }}
                  >
                    {ln + 1}
                  </div>
                );
              }
              return rows;
            })}
          </div>

          {/* Text area + per-line color bands behind it */}
          <div style={{ position: 'relative', width: colWidth, flexShrink: 0 }}>
            <div style={{
              position: 'absolute', inset: 0, pointerEvents: 'none'
            }}>
              {layout.items.map(item => {
                if (item.type !== 'lines') return null;
                const bands = [];
                for (let ln = item.startLine; ln <= item.endLine; ln++) {
                  const k = lineKinds[ln] ?? 'equal';
                  if (k === 'equal') continue;
                  bands.push(
                    <div
                      key={`b-${ln}`}
                      style={{
                        position: 'absolute',
                        top: rowOfLine[ln] * lineHeight,
                        left: 0, right: 0,
                        height: Math.max(1, rowOfLine[ln + 1] - rowOfLine[ln]) * lineHeight,
                        background: lineBg(k)
                      }}
                    />
                  );
                }
                return bands;
              })}
            </div>
            {/* Browser-laid-out transparent text mirror. Only changed spans
                paint a deeper yellow background; the real textarea text stays
                on top. This avoids accumulated canvas measurement drift. */}
            {inlineMirrorLines.length > 0 && (
              <div style={{ position: 'absolute', inset: 0, pointerEvents: 'none', zIndex: 1 }}>
                {inlineMirrorLines.map(({ line, text: raw, ranges }) => {
                  const parts: React.ReactNode[] = [];
                  let cursor = 0;
                  ranges.forEach((range, i) => {
                    if (range.start > cursor) parts.push(raw.slice(cursor, range.start));
                    parts.push(
                      <span key={`changed-${i}`} style={{ background: colors.inlineModify }}>
                        {raw.slice(range.start, range.end)}
                      </span>
                    );
                    cursor = Math.max(cursor, range.end);
                  });
                  if (cursor < raw.length) parts.push(raw.slice(cursor));
                  return (
                    <div
                      key={`inline-line-${line}`}
                      style={{
                        position: 'absolute',
                        top: rowOfLine[line] * lineHeight,
                        left: 0, right: 0,
                        height: Math.max(1, rowOfLine[line + 1] - rowOfLine[line]) * lineHeight,
                        padding: '0 12px',
                        color: 'transparent',
                        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
                        fontSize: `${fontSize}px`,
                        lineHeight: `${lineHeight}px`,
                        tabSize: 2,
                        whiteSpace: wrap ? 'pre-wrap' : 'pre',
                        overflowWrap: wrap ? 'anywhere' : 'normal',
                        wordBreak: wrap ? 'break-all' : 'normal',
                        overflow: 'hidden'
                      }}
                    >
                      {parts}
                    </div>
                  );
                })}
              </div>
            )}
            {/* Search-match highlight overlay — sits above the color bands but
                below the (transparent) textarea, so the text stays readable. */}
            {searchMirrorLines.length > 0 && (
              <div style={{ position: 'absolute', inset: 0, pointerEvents: 'none', zIndex: 1 }}>
                {searchMirrorLines.map(({ line, text: raw, ranges }) => {
                  const parts: React.ReactNode[] = [];
                  let cursor = 0;
                  ranges.forEach((range, index) => {
                    if (range.start > cursor) parts.push(raw.slice(cursor, range.start));
                    parts.push(
                      <span key={`search-${index}`} style={{
                        background: range.current ? colors.searchCurrent : colors.searchMatch,
                        borderRadius: 2,
                        boxShadow: range.current ? `0 0 0 1px ${colors.searchCurrentBorder}` : 'none'
                      }}>
                        {raw.slice(range.start, range.end)}
                      </span>
                    );
                    cursor = Math.max(cursor, range.end);
                  });
                  if (cursor < raw.length) parts.push(raw.slice(cursor));
                  return (
                    <div key={`search-line-${line}`} style={{
                      position: 'absolute', top: rowOfLine[line] * lineHeight,
                      left: 0, right: 0, height: Math.max(1, rowOfLine[line + 1] - rowOfLine[line]) * lineHeight, padding: '0 12px',
                      color: 'transparent',
                      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
                      fontSize: `${fontSize}px`, lineHeight: `${lineHeight}px`,
                      tabSize: 2, whiteSpace: wrap ? 'pre-wrap' : 'pre',
                      overflowWrap: wrap ? 'anywhere' : 'normal',
                      wordBreak: wrap ? 'break-all' : 'normal', overflow: 'hidden'
                    }}>
                      {parts}
                    </div>
                  );
                })}
              </div>
            )}
            {/* One textarea per visible segment, positioned at its display row.
                Fold strips render as clickable "⋯ N unchanged lines" bands. */}
            {layout.items.map(item => {
              if (item.type === 'strip') {
                return (
                  <div
                    key={`strip-${item.index}`}
                    className="dv-fold-strip"
                    onClick={() => onExpandRegion(item.regionId)}
                    title={t('diff.expandUnchanged')}
                    style={{
                      position: 'absolute', zIndex: 2,
                      top: item.row * lineHeight,
                      left: 0, right: 0,
                      height: lineHeight,
                      display: 'flex', alignItems: 'center', gap: 8,
                      padding: '0 12px',
                      fontSize: Math.max(10, fontSize - 2),
                      lineHeight: `${lineHeight}px`
                    }}
                  >
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                      <polyline points="7 8 3 12 7 16"></polyline>
                      <polyline points="17 8 21 12 17 16"></polyline>
                    </svg>
                    {item.count === 1 ? t('diff.unchangedLine', { count: item.count }) : t('diff.unchangedLines', { count: item.count })}
                  </div>
                );
              }
              const segStartRow = item.startRow;
              // The last visible segment stretches to cover the blank area below
              // the document (down to the bottom of the scroll viewport, or the
              // document's natural end — whichever is lower) so a click anywhere
              // in the empty space still focuses this textarea and places a caret.
              const naturalHeight = Math.max((rowOfLine[item.endLine + 1] - item.startRow) * lineHeight, lineHeight);
              const segHeight = item.index === lastLinesIndex
                ? Math.max(naturalHeight, availHeight - segStartRow * lineHeight)
                : naturalHeight;
              return (
                <textarea
                  key={`seg-${item.index}`}
                  ref={el => { if (el) segEls.current.set(item.index, el); else segEls.current.delete(item.index); }}
                  autoFocus={autoFocus && item.index === 0}
                  value={segmentText(item.startLine, item.endLine)}
                  onChange={e => handleSegmentChange(item.startLine, item.endLine, e.target)}
                  onKeyDown={e => {
                    if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
                      e.preventDefault();
                      const el = e.currentTarget;
                      const start = el.selectionStart;
                      const end = el.selectionEnd;
                      el.value = el.value.slice(0, start) + '  ' + el.value.slice(end);
                      el.setSelectionRange(start + 2, start + 2);
                      handleSegmentChange(item.startLine, item.endLine, el);
                    }
                  }}
                  onPaste={e => {
                    // Normalize pasted clipboard text (CRLF/CR → LF) and, when
                    // pasting at the very end of the pane, drop a trailing
                    // newline so identical content doesn't render a phantom
                    // extra last line. Manual typing is untouched.
                    const raw = e.clipboardData.getData('text');
                    if (!/\r/.test(raw) && !/\n$/.test(raw)) return;
                    const el = e.currentTarget;
                    let clean = raw.replace(/\r\n?/g, '\n');
                    const atEnd = el.selectionEnd === el.value.length;
                    if (atEnd) clean = clean.replace(/\n+$/, '');
                    e.preventDefault();
                    const start = el.selectionStart;
                    const next = el.value.slice(0, start) + clean + el.value.slice(el.selectionEnd);
                    el.value = next;
                    const caret = start + clean.length;
                    el.setSelectionRange(caret, caret);
                    handleSegmentChange(item.startLine, item.endLine, el);
                  }}
                  onFocus={onFocusPane}
                  onBlur={() => {
                    // A re-diff can remount this textarea (the caret is
                    // restored right after), which fires a transient blur.
                    // Defer and only clear active-edit tracking if focus has
                    // genuinely left every segment in this pane.
                    requestAnimationFrame(() => {
                      const active = typeof document !== 'undefined' ? document.activeElement : null;
                      for (const el of segEls.current.values()) {
                        if (el === active) return;
                      }
                      onBlurPane?.();
                    });
                  }}
                  placeholder={layout.items.length === 1 ? t(side === 'left' ? 'diff.leftPlaceholder' : 'diff.rightPlaceholder') : undefined}
                  spellCheck={false}
                  wrap={wrap ? 'soft' : 'off'}
                  style={{
                    position: 'absolute', zIndex: 1,
                    top: segStartRow * lineHeight,
                    left: 0, right: 0,
                    width: '100%',
                    height: segHeight,
                    padding: '0 12px',
                    resize: 'none', outline: 'none', border: 'none',
                    background: 'transparent',
                    color: colors.text,
                    caretColor: colors.accent,
                    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
                    fontSize: `${fontSize}px`,
                    lineHeight: `${lineHeight}px`,
                    tabSize: 2,
                    whiteSpace: wrap ? 'pre-wrap' : 'pre',
                    overflowWrap: wrap ? 'anywhere' : 'normal',
                    wordBreak: wrap ? 'break-all' : 'normal',
                    overflow: 'hidden',
                    display: 'block'
                  }}
                />
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

// =============================================================================
// ConnectorRibbon — IDEA-style middle strip. Draws a tinted trapezoid (or thin
// line for pure insertions/deletions) between corresponding left/right hunk
// regions, accounting for the current scroll positions of each pane. The wavy
// fold seams are drawn separately by SeamOverlay (a single full-width path) so
// they stay continuous across the pane/ribbon boundaries.
// =============================================================================
function ConnectorRibbon(props: {
  width: number;
  height: number;
  hunks: Hunk[];
  lineHeight: number;
  leftScrollTop: number;
  rightScrollTop: number;
  colors: DiffColors;
  onHunkClick: (idx: number) => void;
  /** Convert a document line to its display-row top on each side. */
  leftRowOfLine: number[];
  rightRowOfLine: number[];
}) {
  const {
    width, height, hunks, lineHeight,
    leftScrollTop, rightScrollTop, colors, onHunkClick,
    leftRowOfLine, rightRowOfLine
  } = props;
  const ribbonColor = (k: RowKind): string => {
    if (k === 'modify') return colors.modifyBg;
    if (k === 'remove') return colors.removeBg;
    if (k === 'add') return colors.addBg;
    return 'transparent';
  };
  return (
    <svg
      width={width}
      height={height}
      style={{ display: 'block', position: 'absolute', inset: 0, pointerEvents: 'auto' }}
    >
      {hunks.map((h, idx) => {
        // Y in local pane viewport coordinates, in DISPLAY-ROW space (folded
        // lines removed) after subtracting scrollTop.
        const lTop = leftRowOfLine[h.leftFirst] * lineHeight - leftScrollTop;
        const lBot = leftRowOfLine[h.leftLast + 1] * lineHeight - leftScrollTop;
        const rTop = rightRowOfLine[h.rightFirst] * lineHeight - rightScrollTop;
        const rBot = rightRowOfLine[h.rightLast + 1] * lineHeight - rightScrollTop;

        // Pure addition → left range is empty (leftLast < leftFirst).
        const leftEmpty = h.leftLast < h.leftFirst;
        const rightEmpty = h.rightLast < h.rightFirst;
        const lTopUse = leftEmpty ? lTop : lTop;
        const lBotUse = leftEmpty ? lTop : lBot;
        const rTopUse = rightEmpty ? rTop : rTop;
        const rBotUse = rightEmpty ? rTop : rBot;

        // Cull entirely-offscreen ribbons.
        const minY = Math.min(lTopUse, rTopUse);
        const maxY = Math.max(lBotUse, rBotUse);
        if (maxY < -20 || minY > height + 20) return null;

        // Pure add/remove geometry is visibly painted once by the full-width
        // PureChangeOverlay. Keep its transparent path here as the ribbon's
        // click target so navigation behaviour is unchanged.
        const fill = h.kind === 'modify' ? ribbonColor(h.kind) : 'transparent';
        // Build a smooth bezier-bounded trapezoid.
        // Top edge: left(lTop) → right(rTop)
        // Bottom edge: right(rBot) → left(lBot)
        const cpOffset = width * 0.4;
        const path =
          `M 0 ${lTopUse} ` +
          `C ${cpOffset} ${lTopUse}, ${width - cpOffset} ${rTopUse}, ${width} ${rTopUse} ` +
          `L ${width} ${rBotUse} ` +
          `C ${width - cpOffset} ${rBotUse}, ${cpOffset} ${lBotUse}, 0 ${lBotUse} ` +
          `Z`;

        return (
          <g key={idx} className="dv-hunk-control" onClick={() => onHunkClick(idx)} style={{ cursor: 'pointer' }}>
            <path
              d={path}
              fill={fill}
              stroke="none"
              opacity={1}
              pointerEvents="all"
            />
          </g>
        );
      })}
    </svg>
  );
}

// Apply controls live on the outer edges of the two line-number gutters. This
// keeps the connector ribbon unobstructed and mirrors JetBrains' `»` / `«`
// affordance: left copies to right, right copies to left.
function ApplyControlsOverlay(props: {
  width: number;
  height: number;
  ribbonWidth: number;
  lineHeight: number;
  hunks: Hunk[];
  currentHunkIdx: number;
  leftRowOfLine: number[];
  rightRowOfLine: number[];
  leftScrollTop: number;
  rightScrollTop: number;
  disabled: boolean;
  onApplyHunk: (idx: number, sourceSide: Side) => void;
}) {
  const {
    width, height, ribbonWidth, lineHeight, hunks, currentHunkIdx,
    leftRowOfLine, rightRowOfLine, leftScrollTop, rightScrollTop,
    disabled, onApplyHunk
  } = props;
  const { t } = useI18n();
  if (width <= 0) return null;

  const gutterWidth = 50;
  const buttonSize = 20;
  const paneWidth = (width - ribbonWidth) / 2;
  const rightPaneStart = paneWidth + ribbonWidth;

  const controlTop = (hunk: Hunk, side: Side): number => {
    const rows = side === 'left' ? leftRowOfLine : rightRowOfLine;
    const scrollTop = side === 'left' ? leftScrollTop : rightScrollTop;
    const first = side === 'left' ? hunk.leftFirst : hunk.rightFirst;
    const last = side === 'left' ? hunk.leftLast : hunk.rightLast;
    const topRow = rows[first] ?? first;
    const bottomRow = rows[last + 1] ?? topRow;
    const visualSpan = Math.max(1, bottomRow - topRow);
    return (topRow + visualSpan / 2) * lineHeight - scrollTop - buttonSize / 2;
  };

  return (
    <>
      {hunks.flatMap((hunk, idx) => (['left', 'right'] as Side[]).map(side => {
        const top = controlTop(hunk, side);
        if (top + buttonSize < 0 || top > height) return null;
        const pointsRight = side === 'left';
        const left = pointsRight
          ? paneWidth - gutterWidth + 2
          : rightPaneStart + gutterWidth - buttonSize - 2;
        const sourceLabel = t(side === 'left' ? 'diff.sideLeft' : 'diff.sideRight');
        const targetLabel = t(pointsRight ? 'diff.sideRight' : 'diff.sideLeft');
        return (
          <button
            key={`${idx}-${side}`}
            className="dv-gutter-apply-btn"
            data-active={idx === currentHunkIdx ? 'true' : 'false'}
            disabled={disabled}
            style={{ position: 'absolute', left, top }}
            title={disabled ? t('diff.applyDisabled') : t('diff.applyBlock', { source: sourceLabel, target: targetLabel })}
            aria-label={t('diff.applyDifference', { source: sourceLabel, target: targetLabel })}
            onClick={event => { event.stopPropagation(); onApplyHunk(idx, side); }}
          >
            <svg width="16" height="16" viewBox="0 0 18 20" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              {pointsRight ? (
                <>
                  <polyline points="3 4 8 10 3 16" />
                  <polyline points="9 4 14 10 9 16" />
                </>
              ) : (
                <>
                  <polyline points="15 4 10 10 15 16" />
                  <polyline points="9 4 4 10 9 16" />
                </>
              )}
            </svg>
          </button>
        );
      }))}
    </>
  );
}

// =============================================================================
// PureChangeOverlay — draws each pure insertion/deletion as one continuous
// full-width SVG shape. The empty-side marker and the tapered ribbon therefore
// share the exact same endpoint, stroke and coordinate system, avoiding the
// seams caused by separate pane divs + ribbon SVG paths.
// =============================================================================
function PureChangeOverlay(props: {
  width: number;
  height: number;
  ribbonWidth: number;
  lineHeight: number;
  hunks: Hunk[];
  leftRowOfLine: number[];
  rightRowOfLine: number[];
  leftScrollTop: number;
  rightScrollTop: number;
  colors: DiffColors;
}) {
  const {
    width, height, ribbonWidth, lineHeight, hunks,
    leftRowOfLine, rightRowOfLine, leftScrollTop, rightScrollTop, colors
  } = props;
  if (width <= 0) return null;

  const paneWidth = (width - ribbonWidth) / 2;
  const ribbonEnd = paneWidth + ribbonWidth;
  const cpOffset = ribbonWidth * 0.4;
  // Pure changes collapse toward an empty-side marker. Keep a small rounded
  // neck instead of converging both wedge edges to one sharp point.
  const neckHalfHeight = Math.min(2, lineHeight * 0.1);
  const capDepth = 1.5;

  return (
    <svg width={width} height={height} style={{ display: 'block', position: 'absolute', inset: 0 }}>
      {hunks.map((h, idx) => {
        if (h.kind === 'modify') return null;

        const lTop = leftRowOfLine[h.leftFirst] * lineHeight - leftScrollTop;
        const lBot = leftRowOfLine[h.leftLast + 1] * lineHeight - leftScrollTop;
        const rTop = rightRowOfLine[h.rightFirst] * lineHeight - rightScrollTop;
        const rBot = rightRowOfLine[h.rightLast + 1] * lineHeight - rightScrollTop;
        if (Math.max(lBot, rBot) < -20 || Math.min(lTop, rTop) > height + 20) return null;

        if (h.kind === 'add') {
          // The left side is empty. A rounded cap joins the horizontal marker
          // to the green wedge without the old needle-like point.
          const wedge =
            `M ${paneWidth} ${lTop - neckHalfHeight} ` +
            `C ${paneWidth + cpOffset} ${lTop - neckHalfHeight}, ${ribbonEnd - cpOffset} ${rTop}, ${ribbonEnd + 1} ${rTop} ` +
            `L ${ribbonEnd + 1} ${rBot} ` +
            `C ${ribbonEnd - cpOffset} ${rBot}, ${paneWidth + cpOffset} ${lTop + neckHalfHeight}, ${paneWidth} ${lTop + neckHalfHeight} ` +
            `Q ${paneWidth - capDepth} ${lTop + neckHalfHeight}, ${paneWidth - capDepth} ${lTop} ` +
            `Q ${paneWidth - capDepth} ${lTop - neckHalfHeight}, ${paneWidth} ${lTop - neckHalfHeight} Z`;
          return (
            <g key={`pure-${idx}`}>
              <path d={wedge} fill={colors.addBg} />
              <path d={`M 0 ${lTop} L ${paneWidth - capDepth} ${lTop}`} fill="none" stroke={colors.addMarker} strokeWidth={1} strokeLinecap="round" />
            </g>
          );
        }

        // The right side is empty: mirror the same rounded marker connection.
        const wedge =
          `M ${paneWidth - 1} ${lTop} ` +
          `L ${paneWidth - 1} ${lBot} ` +
          `C ${paneWidth + cpOffset} ${lBot}, ${ribbonEnd - cpOffset} ${rTop + neckHalfHeight}, ${ribbonEnd} ${rTop + neckHalfHeight} ` +
          `Q ${ribbonEnd + capDepth} ${rTop + neckHalfHeight}, ${ribbonEnd + capDepth} ${rTop} ` +
          `Q ${ribbonEnd + capDepth} ${rTop - neckHalfHeight}, ${ribbonEnd} ${rTop - neckHalfHeight} ` +
          `C ${ribbonEnd - cpOffset} ${rTop - neckHalfHeight}, ${paneWidth + cpOffset} ${lTop}, ${paneWidth - 1} ${lTop} Z`;
        return (
          <g key={`pure-${idx}`}>
            <path d={wedge} fill={colors.removeBg} />
            <path d={`M ${ribbonEnd + capDepth} ${rTop} L ${width} ${rTop}`} fill="none" stroke={colors.removeMarker} strokeWidth={1} strokeLinecap="round" />
          </g>
        );
      })}
    </svg>
  );
}

// =============================================================================
// SeamOverlay — a SINGLE full-width overlay that draws the torn-seam wave for
// every collapsed "unchanged" region. Each region's top and bottom edges are
// drawn as ONE continuous path spanning left pane → ribbon gap → right pane,
// with the sine phase anchored to the body's x=0. Because there is exactly one
// path per edge (not one-per-pane-plus-one-in-the-ribbon, each with its own
// phase origin), the wave never breaks at the pane/ribbon boundaries.
//
// The panes and ribbon render only the flat fold-strip *background*; this
// overlay is the sole source of the wavy edges, so nothing can fall out of
// phase with it.
// =============================================================================
function SeamOverlay(props: {
  width: number;
  height: number;
  ribbonWidth: number;
  lineHeight: number;
  collapseRegions: CollapseRegion[];
  leftRowOfLine: number[];
  rightRowOfLine: number[];
  leftScrollTop: number;
  rightScrollTop: number;
  colors: DiffColors;
}) {
  const {
    width, height, ribbonWidth, lineHeight, collapseRegions,
    leftRowOfLine, rightRowOfLine, leftScrollTop, rightScrollTop, colors
  } = props;
  if (width <= 0) return null;

  // x-zones across the body: [0, paneW] left pane, [paneW, ribbonEnd] ribbon
  // gap, [ribbonEnd, width] right pane.
  const paneW = (width - ribbonWidth) / 2;
  const ribbonEnd = paneW + ribbonWidth;
  const period = 8;   // px per wave cycle (matches the old pane/ribbon waves)
  const amp = 1.6;    // wave amplitude
  const steps = Math.max(2, Math.round(width / 2));

  // Baseline y at x: flat at the left value across the left pane, flat at the
  // right value across the right pane, linearly interpolated across the ribbon.
  const baseAt = (x: number, lv: number, rv: number): number => {
    if (x <= paneW) return lv;
    if (x >= ribbonEnd) return rv;
    return lv + (rv - lv) * ((x - paneW) / ribbonWidth);
  };
  const waveY = (x: number, lv: number, rv: number): number =>
    baseAt(x, lv, rv) + Math.sin((x / period) * Math.PI * 2) * amp;
  const edgePath = (lv: number, rv: number): string => {
    let d = '';
    for (let i = 0; i <= steps; i++) {
      const x = (i / steps) * width;
      d += `${i === 0 ? 'M' : 'L'} ${x.toFixed(2)} ${waveY(x, lv, rv).toFixed(2)} `;
    }
    return d;
  };

  return (
    <svg width={width} height={height} style={{ display: 'block', position: 'absolute', inset: 0 }}>
      {collapseRegions.map(r => {
        const lTop = leftRowOfLine[r.leftStart] * lineHeight - leftScrollTop;
        const rTop = rightRowOfLine[r.rightStart] * lineHeight - rightScrollTop;
        const lBot = lTop + lineHeight;
        const rBot = rTop + lineHeight;
        if (Math.max(lBot, rBot) < -20 || Math.min(lTop, rTop) > height + 20) return null;

        // Fill the ribbon-gap slice of the band so the fold reads as continuous
        // colour across the gap (the panes fill their own slices). Sampled only
        // within [paneW, ribbonEnd] so we never paint over pane text.
        const gsteps = Math.max(2, Math.round(ribbonWidth / 2));
        const top: string[] = [];
        const bot: string[] = [];
        for (let i = 0; i <= gsteps; i++) {
          const x = paneW + (ribbonEnd - paneW) * (i / gsteps);
          top.push(`${i === 0 ? 'M' : 'L'} ${x.toFixed(2)} ${waveY(x, lTop, rTop).toFixed(2)}`);
          bot.push(`L ${x.toFixed(2)} ${waveY(x, lBot, rBot).toFixed(2)}`);
        }
        const gapFill = `${top.join(' ')} ${[...bot].reverse().join(' ')} Z`;

        return (
          <g key={`seam-${r.id}`}>
            <path d={gapFill} fill={colors.gutterBg} />
            <path d={edgePath(lTop, rTop)} fill="none" stroke={colors.accent} strokeWidth={1} opacity={0.9} />
            <path d={edgePath(lBot, rBot)} fill="none" stroke={colors.accent} strokeWidth={1} opacity={0.9} />
          </g>
        );
      })}
    </svg>
  );
}

export default function DiffViewer({
  notes,
  currentNote,
  initialRightNoteId,
  initialRightText,
  theme = 'dark',
  fontSize = 13,
  onSaveNote,
  onCreateNote,
  onClose
}: Props) {
  const { t } = useI18n();
  // Layout constants used by scroll math and the panes.
  const lineHeight = Math.round(fontSize * 1.55);

  const initialRightNote = initialRightNoteId ? notes.find(n => n.id === initialRightNoteId) : undefined;

  const [leftSrc, setLeftSrc] = useState<PaneSource>(
    currentNote ? { kind: 'note', noteId: currentNote.id } : { kind: 'blank' }
  );
  const [rightSrc, setRightSrc] = useState<PaneSource>(
    initialRightNote ? { kind: 'note', noteId: initialRightNote.id } : { kind: 'blank' }
  );

  const [leftText, setLeftText] = useState<string>(normalizeBulkText(currentNote?.content || ''));
  const [rightText, setRightText] = useState<string>(
    normalizeBulkText(initialRightNote ? initialRightNote.content : (initialRightText || ''))
  );

  const [pickerSide, setPickerSide] = useState<Side | null>(null);
  const [pickerSearch, setPickerSearch] = useState('');
  const localFileInputRef = useRef<HTMLInputElement>(null);
  const localFileSideRef = useRef<Side>('right');

  // Independent find state per side.
  const [leftSearch, setLeftSearch] = useState<SearchState>(EMPTY_SEARCH);
  const [rightSearch, setRightSearch] = useState<SearchState>(EMPTY_SEARCH);
  // Which pane last had focus — Ctrl+F targets it (defaults to right).
  const [focusedSide, setFocusedSide] = useState<Side>('right');
  const leftFindInputRef = useRef<HTMLInputElement>(null);
  const rightFindInputRef = useRef<HTMLInputElement>(null);

  const [currentHunkIdx, setCurrentHunkIdx] = useState<number>(-1);
  const [formatError, setFormatError] = useState<{ side: Side; message: string } | null>(null);
  const [headerNotice, setHeaderNotice] = useState<string | null>(null);
  const [actionMenuSide, setActionMenuSide] = useState<Side | null>(null);
  const [undoApply, setUndoApply] = useState<UndoApply | null>(null);

  // Collapse-unchanged-fragments state. `collapseOn` toggles the whole feature
  // (default OFF — unchanged lines are shown until the user opts in). `expanded`
  // holds region ids the user has manually opened back up.
  const [collapseOn, setCollapseOn] = useState(false);
  const [ignoreWhitespace, setIgnoreWhitespace] = useState(false);
  const [wrap, setWrap] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  // The side + doc line the user is actively editing. Any collapse region
  // spanning this line stays unfolded so an edit that makes the region match
  // the other side doesn't collapse it out from under the cursor. Cleared
  // when focus leaves the pane.
  const [activeEdit, setActiveEdit] = useState<{ side: Side; line: number } | null>(null);

  // Scroll state used by both ribbon SVG and cross-pane sync.
  const [leftScrollTop, setLeftScrollTop] = useState(0);
  const [rightScrollTop, setRightScrollTop] = useState(0);
  const [ribbonHeight, setRibbonHeight] = useState(0);
  // Full body width — the single full-width seam overlay uses it to place its
  // per-pane and ribbon-gap segments so the fold edge reads as one line.
  const [bodyWidth, setBodyWidth] = useState(0);
  const [paneWidths, setPaneWidths] = useState<Record<Side, number>>({ left: 0, right: 0 });

  const leftPaneRef = useRef<HTMLDivElement>(null);
  const rightPaneRef = useRef<HTMLDivElement>(null);
  const leftApiRef = useRef<PaneHandle | null>(null);
  const rightApiRef = useRef<PaneHandle | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const actionMenuRef = useRef<HTMLDivElement>(null);
  const syncingScrollRef = useRef<Side | null>(null);

  const handlePaneWidthChange = useCallback((side: Side, width: number) => {
    setPaneWidths(previous => previous[side] === width ? previous : { ...previous, [side]: width });
  }, []);

  useEffect(() => {
    if (!actionMenuSide) return;
    const closeOnOutsidePress = (event: PointerEvent) => {
      if (!actionMenuRef.current?.contains(event.target as Node)) {
        setActionMenuSide(null);
      }
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setActionMenuSide(null);
    };
    document.addEventListener('pointerdown', closeOnOutsidePress);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsidePress);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [actionMenuSide]);

  const leftTitle = leftSrc.kind === 'note'
    ? (notes.find(n => n.id === leftSrc.noteId)?.title || t('note.untitled'))
    : 'untitled-left.txt';
  const rightTitle = rightSrc.kind === 'note'
    ? (notes.find(n => n.id === rightSrc.noteId)?.title || t('note.untitled'))
    : 'untitled.txt';

  const leftLineCount = leftText === '' ? 0 : leftText.split('\n').length;
  const rightLineCount = rightText === '' ? 0 : rightText.split('\n').length;

  // Use the SAME small cushion on both sides — do NOT equalize total scroll
  // heights. The natural scrollHeight difference between the two panes is
  // exactly (R-L)*lineHeight, which matches the cumulative hunk offset the
  // scroll-sync mapping produces. Forcing equal heights makes the shorter
  // side map past its own max-scroll and the bottom drifts out of alignment.
  const baseBottomPad = 40;
  const leftBottomPad = baseBottomPad;
  const rightBottomPad = baseBottomPad;
  void leftLineCount; void rightLineCount;

  const hunks = useMemo(() => {
    const a = leftText.split('\n');
    const b = rightText.split('\n');
    if (leftText === '') a.length = 0;
    if (rightText === '') b.length = 0;
    const ops = computeLineDiff(a, b, { ignoreWhitespace }) as DiffOp[];
    return buildHunks(ops, a.length, b.length);
  }, [leftText, rightText, ignoreWhitespace]);

  const inlineDiffs = useMemo(
    () => buildInlineDiffs(leftText.split('\n'), rightText.split('\n'), hunks),
    [leftText, rightText, hunks]
  );

  const leftTotalLines = leftText === '' ? 0 : leftText.split('\n').length;
  const rightTotalLines = rightText === '' ? 0 : rightText.split('\n').length;

  // Foldable equal regions, minus any the user has expanded (or all, when the
  // collapse toggle is off).
  // Snapshot of the fold layout captured whenever the pane is NOT being edited.
  // While `activeEdit` is set we return this frozen list unchanged so typing
  // never folds or unfolds a region under the user (fold ids are position-based
  // and would otherwise drift as lines shift). Recomputed on blur.
  const frozenRegionsRef = useRef<CollapseRegion[]>([]);
  const collapseRegions = useMemo(() => {
    if (!collapseOn) { frozenRegionsRef.current = []; return []; }
    if (activeEdit) return frozenRegionsRef.current;
    const all = computeCollapseRegions(hunks, leftTotalLines, rightTotalLines);
    const next = all.filter(r => !expanded.has(r.id));
    frozenRegionsRef.current = next;
    return next;
  }, [collapseOn, hunks, leftTotalLines, rightTotalLines, expanded, activeEdit]);

  const estimatedPaneWidth = Math.max(0, (bodyWidth - RIBBON_WIDTH) / 2);
  const sharedPaneWidth = (paneWidths.left > 0 && paneWidths.right > 0)
    ? Math.min(paneWidths.left, paneWidths.right)
    : (paneWidths.left || paneWidths.right || estimatedPaneWidth);
  const sharedWrapTextWidth = Math.max(0, sharedPaneWidth - 50);
  const sharedWrapContentWidth = Math.max(1, sharedWrapTextWidth - 24);
  const leftRowSpans = useMemo(
    () => wrap ? computeWrappedRowSpans(leftText, sharedWrapContentWidth, fontSize) : undefined,
    [wrap, leftText, sharedWrapContentWidth, fontSize]
  );
  const rightRowSpans = useMemo(
    () => wrap ? computeWrappedRowSpans(rightText, sharedWrapContentWidth, fontSize) : undefined,
    [wrap, rightText, sharedWrapContentWidth, fontSize]
  );
  const leftLayout = useMemo(
    () => buildSideLayout('left', leftTotalLines, collapseRegions, leftRowSpans),
    [leftTotalLines, collapseRegions, leftRowSpans]
  );
  const rightLayout = useMemo(
    () => buildSideLayout('right', rightTotalLines, collapseRegions, rightRowSpans),
    [rightTotalLines, collapseRegions, rightRowSpans]
  );
  const leftLayoutRef = useRef(leftLayout);
  const rightLayoutRef = useRef(rightLayout);
  leftLayoutRef.current = leftLayout;
  rightLayoutRef.current = rightLayout;

  // Total foldable regions available (ignoring current expand state) — used to
  // decide whether to show the "expand all" affordance.
  const foldableCount = useMemo(
    () => computeCollapseRegions(hunks, leftTotalLines, rightTotalLines).length,
    [hunks, leftTotalLines, rightTotalLines]
  );

  const expandRegion = useCallback((id: string) => {
    setExpanded(prev => {
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  }, []);

  useEffect(() => {
    setCurrentHunkIdx(prev => {
      if (hunks.length === 0) return -1;
      if (prev < 0) return 0;
      return Math.min(prev, hunks.length - 1);
    });
  }, [hunks.length]);

  useEffect(() => {
    if (!undoApply) return;
    const timer = window.setTimeout(() => setUndoApply(null), 7000);
    return () => window.clearTimeout(timer);
  }, [undoApply]);

  // Search matches per side. Recomputed when the text, query, or case-mode
  // changes.
  const leftMatches = useMemo(
    () => findMatches(leftText, leftSearch.query, leftSearch.caseSensitive),
    [leftText, leftSearch.query, leftSearch.caseSensitive]
  );
  const rightMatches = useMemo(
    () => findMatches(rightText, rightSearch.query, rightSearch.caseSensitive),
    [rightText, rightSearch.query, rightSearch.caseSensitive]
  );

  // Keep each side's currentIdx within range as matches change. When the set
  // becomes empty → -1; otherwise clamp into [0, len).
  useEffect(() => {
    setLeftSearch(s => {
      const idx = leftMatches.length === 0 ? -1 : Math.min(Math.max(s.currentIdx, 0), leftMatches.length - 1);
      return idx === s.currentIdx ? s : { ...s, currentIdx: idx };
    });
  }, [leftMatches.length]);
  useEffect(() => {
    setRightSearch(s => {
      const idx = rightMatches.length === 0 ? -1 : Math.min(Math.max(s.currentIdx, 0), rightMatches.length - 1);
      return idx === s.currentIdx ? s : { ...s, currentIdx: idx };
    });
  }, [rightMatches.length]);

  // Scroll a pane so the given match is comfortably in view. Search navigation
  // deliberately does not focus/select the textarea: the overlay already marks
  // the active match, while moving native selection there would steal focus
  // from the find input and paint a second, slightly offset highlight.
  const revealMatch = useCallback((side: Side, m: Match | undefined) => {
    if (!m) return;
    const layout = side === 'left' ? leftLayout : rightLayout;
    const startLine = side === 'left' ? 'leftStart' : 'rightStart';
    const endLine = side === 'left' ? 'leftEnd' : 'rightEnd';
    // Is the match line currently folded? (Its display row is a strip row.)
    const row = layout.rowOfLine[m.line];
    const hidden = layout.lineOfRow[row] !== m.line;
    if (hidden) {
      const region = collapseRegions.find(r => m.line >= (r as any)[startLine] && m.line <= (r as any)[endLine]);
      if (region) { expandRegion(region.id); return; } // re-run after layout updates
    }
    const paneRef = side === 'left' ? leftPaneRef : rightPaneRef;
    requestAnimationFrame(() => {
      const pane = paneRef.current;
      if (pane) {
        const y = layout.rowOfLine[m.line] * lineHeight;
        const top = Math.max(0, y - pane.clientHeight / 3);
        pane.scrollTo({ top, behavior: 'smooth' });
      }
    });
  }, [leftLayout, rightLayout, collapseRegions, expandRegion, lineHeight]);

  // Move to prev/next match on a side (wraps around).
  const stepMatch = useCallback((side: Side, dir: 1 | -1) => {
    const matches = side === 'left' ? leftMatches : rightMatches;
    if (matches.length === 0) return;
    const current = side === 'left' ? leftSearch : rightSearch;
    const setSearch = side === 'left' ? setLeftSearch : setRightSearch;
    const base = current.currentIdx < 0 ? (dir === 1 ? -1 : 0) : current.currentIdx;
    const next = (base + dir + matches.length) % matches.length;
    setSearch(s => ({ ...s, currentIdx: next }));
    revealMatch(side, matches[next]);
    // Keep keyboard input in the find field after Enter/F3 and after clicking
    // the navigation arrows, so repeated Enter continues through all matches.
    requestAnimationFrame(() => {
      const input = side === 'left' ? leftFindInputRef.current : rightFindInputRef.current;
      input?.focus({ preventScroll: true });
    });
  }, [leftMatches, rightMatches, leftSearch, rightSearch, revealMatch]);

  // Open the find bar for a side and focus its input.
  const openFind = useCallback((side: Side) => {
    const setSearch = side === 'left' ? setLeftSearch : setRightSearch;
    setSearch(s => ({ ...s, open: true }));
    requestAnimationFrame(() => {
      const input = side === 'left' ? leftFindInputRef.current : rightFindInputRef.current;
      input?.focus();
      input?.select();
    });
  }, []);

  const closeFind = useCallback((side: Side) => {
    const setSearch = side === 'left' ? setLeftSearch : setRightSearch;
    // Closing search also clears its query. Otherwise the bar disappears while
    // its match overlays remain painted in the editor, which looks like a
    // stray inline-diff highlight on otherwise unchanged text.
    setSearch(s => ({ ...s, open: false, query: '', currentIdx: -1 }));
  }, []);

  // auto-dismiss format error
  useEffect(() => {
    if (!formatError) return;
    const timer = setTimeout(() => setFormatError(null), 2500);
    return () => clearTimeout(timer);
  }, [formatError]);

  useEffect(() => {
    if (!headerNotice) return;
    const timer = setTimeout(() => setHeaderNotice(null), 2500);
    return () => clearTimeout(timer);
  }, [headerNotice]);

  // Track ribbon area height — needed for SVG sizing and viewport math.
  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const update = () => {
      setRibbonHeight(el.clientHeight - 38 /* pane header */);
      setBodyWidth(el.clientWidth);
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Anchor scroll sync: when one side scrolls, find the line at its viewport
  // top, map it through the nearest hunk to the corresponding line on the
  // other side, scroll the other side so that line lands at the same y.
  const mapLineToOther = useCallback((line: number, from: Side): number => {
    // Equal regions outside hunks: identity offset relative to the previous hunk's end.
    // Walk hunks; figure out cumulative offsets.
    // Build a piecewise linear mapping on the fly.
    let acc = 0; // offset = other - this
    for (const h of hunks) {
      const thisStart = from === 'left' ? h.leftFirst : h.rightFirst;
      const thisEnd = from === 'left' ? h.leftLast : h.rightLast;
      const otherStart = from === 'left' ? h.rightFirst : h.leftFirst;
      const otherEnd = from === 'left' ? h.rightLast : h.leftLast;

      if (line < thisStart) {
        return line + acc;
      }
      const thisLen = Math.max(0, thisEnd - thisStart + 1);
      const otherLen = Math.max(0, otherEnd - otherStart + 1);
      if (line <= thisEnd && thisLen > 0) {
        // inside this hunk on `from` side: anchor to other hunk top
        return otherStart;
      }
      // past this hunk
      acc += otherLen - thisLen;
    }
    return line + acc;
  }, [hunks]);

  const handleScroll = useCallback((scrollTop: number, scrollLeft: number, fromSide: Side) => {
    if (fromSide === 'left') setLeftScrollTop(scrollTop);
    else setRightScrollTop(scrollTop);

    if (syncingScrollRef.current && syncingScrollRef.current !== fromSide) return;
    syncingScrollRef.current = fromSide;

    const fromRef = fromSide === 'left' ? leftPaneRef : rightPaneRef;
    const otherRef = fromSide === 'left' ? rightPaneRef : leftPaneRef;

    if (otherRef.current && fromRef.current) {
      const fromMax = Math.max(0, fromRef.current.scrollHeight - fromRef.current.clientHeight);
      const otherMax = Math.max(0, otherRef.current.scrollHeight - otherRef.current.clientHeight);

      // Boundary snap — when the source side is at (or within 1px of) its
      // own top/bottom, slam the other side to the matching edge. Skips the
      // line-anchored mapping, which can be off by a fractional line at the
      // limits and can also anchor into a near-bottom hunk instead of letting
      // the other side roll all the way down.
      let target: number;
      if (scrollTop >= fromMax - 1) {
        target = otherMax;
      } else if (scrollTop <= 1) {
        target = 0;
      } else {
        // scrollTop is in display-row space. Convert to a document line on the
        // source side, map that through the hunks, then convert the result to
        // the OTHER side's display-row space. Fractional part is preserved so
        // scrolling stays smooth inside a segment.
        const fromLayout = fromSide === 'left' ? leftLayout : rightLayout;
        const otherLayout = fromSide === 'left' ? rightLayout : leftLayout;
        const fromRow = scrollTop / lineHeight;
        const rowInt = Math.floor(fromRow);
        const fromLine = fromLayout.lineOfRow[rowInt] ?? rowInt;
        // Preserve the offset within a soft-wrapped logical line. Equal lines
        // have identical wrap spans, while changed lines remain top-anchored.
        const visualOffset = fromRow - (fromLayout.rowOfLine[fromLine] ?? rowInt);
        const toLine = mapLineToOther(fromLine, fromSide);
        const toInt = Math.floor(toLine);
        const otherSpan = Math.max(1, (otherLayout.rowOfLine[toInt + 1] ?? toInt + 1) - (otherLayout.rowOfLine[toInt] ?? toInt));
        const otherRow = (otherLayout.rowOfLine[toInt] ?? toInt) + Math.min(visualOffset, otherSpan - 0.001);
        target = Math.max(0, Math.min(otherMax, otherRow * lineHeight));
      }

      if (Math.abs(otherRef.current.scrollTop - target) > 1) {
        otherRef.current.scrollTop = target;
        if (fromSide === 'left') setRightScrollTop(target);
        else setLeftScrollTop(target);
      }

      // Mirror horizontal scroll directly — both panes share the same
      // character grid, so a 1:1 left offset keeps them aligned.
      const otherHMax = Math.max(0, otherRef.current.scrollWidth - otherRef.current.clientWidth);
      const hTarget = Math.max(0, Math.min(otherHMax, scrollLeft));
      if (Math.abs(otherRef.current.scrollLeft - hTarget) > 1) {
        otherRef.current.scrollLeft = hTarget;
      }
    }
    requestAnimationFrame(() => { syncingScrollRef.current = null; });
  }, [lineHeight, mapLineToOther, leftLayout, rightLayout]);

  const scrollToHunk = useCallback((idx: number) => {
    if (idx < 0 || idx >= hunks.length) return;
    const h = hunks[idx];
    requestAnimationFrame(() => {
      // Hunk edges are never folded (folding keeps CONTEXT lines around each
      // change), so map to display rows directly.
      const lRow = leftLayout.rowOfLine[h.leftFirst] ?? h.leftFirst;
      const rRow = rightLayout.rowOfLine[h.rightFirst] ?? h.rightFirst;
      if (leftPaneRef.current) {
        const target = Math.max(0, lRow * lineHeight - leftPaneRef.current.clientHeight / 3);
        leftPaneRef.current.scrollTo({ top: target, behavior: 'smooth' });
      }
      if (rightPaneRef.current) {
        const target = Math.max(0, rRow * lineHeight - rightPaneRef.current.clientHeight / 3);
        rightPaneRef.current.scrollTo({ top: target, behavior: 'smooth' });
      }
      // Move the caret to the start of the corresponding line on the RIGHT
      // pane so the user can start editing the diff target immediately.
      const lines = rightText.split('\n');
      const targetLine = Math.min(Math.max(0, h.rightFirst), Math.max(0, lines.length - 1));
      rightApiRef.current?.focusRange(targetLine, 0, 0);
    });
  }, [hunks, lineHeight, rightText, leftLayout, rightLayout]);

  const goPrevDiff = useCallback(() => {
    if (hunks.length === 0) return;
    const next = currentHunkIdx <= 0 ? hunks.length - 1 : currentHunkIdx - 1;
    setCurrentHunkIdx(next);
    scrollToHunk(next);
  }, [hunks.length, currentHunkIdx, scrollToHunk]);

  const goNextDiff = useCallback(() => {
    if (hunks.length === 0) return;
    const next = currentHunkIdx >= hunks.length - 1 ? 0 : currentHunkIdx + 1;
    setCurrentHunkIdx(next);
    scrollToHunk(next);
  }, [hunks.length, currentHunkIdx, scrollToHunk]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Ctrl/Cmd+F opens the find bar for the last-focused pane.
      if ((e.ctrlKey || e.metaKey) && (e.key === 'f' || e.key === 'F')) {
        e.preventDefault();
        openFind(focusedSide);
        return;
      }
      if (e.key === 'Escape') {
        if (leftSearch.open) { closeFind('left'); return; }
        if (rightSearch.open) { closeFind('right'); return; }
        if (actionMenuSide) { setActionMenuSide(null); return; }
        if (pickerSide) setPickerSide(null);
        else onClose();
        return;
      }
      if (e.key === 'F7') {
        e.preventDefault();
        if (e.shiftKey) goPrevDiff(); else goNextDiff();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, pickerSide, actionMenuSide, goPrevDiff, goNextDiff, openFind, closeFind, focusedSide, leftSearch.open, rightSearch.open]);

  const stats = useMemo(() => {
    let removed = 0, added = 0, modified = 0;
    for (const h of hunks) {
      if (h.kind === 'remove') removed += (h.leftLast - h.leftFirst + 1);
      else if (h.kind === 'add') added += (h.rightLast - h.rightFirst + 1);
      else {
        modified += Math.max(
          h.leftLast - h.leftFirst + 1,
          h.rightLast - h.rightFirst + 1
        );
      }
    }
    return { removed, added, modified };
  }, [hunks]);

  const colors: DiffColors = theme === 'dark' ? {
    bg: '#0b0d14',
    panelBg: '#0f111a',
    headerBg: '#0d0f14',
    border: 'rgba(255,255,255,0.06)',
    borderStrong: 'rgba(255,255,255,0.1)',
    text: '#e2e8f0',
    textSec: '#94a3b8',
    textDim: '#64748b',
    gutterBg: '#0a0c12',
    gutterText: '#475569',
    removeBg: '#32191d',
    removeGutter: '#32191d',
    removeStrong: '#ef4444',
    removeMarker: 'rgba(248, 113, 113, 0.58)',
    removeRibbon: 'rgba(239, 68, 68, 0.18)',
    addBg: '#142f1d',
    addGutter: '#142f1d',
    addStrong: '#22c55e',
    addMarker: 'rgba(74, 222, 128, 0.58)',
    addRibbon: 'rgba(34, 197, 94, 0.18)',
    modifyBg: '#352d12',
    modifyGutter: '#352d12',
    modifyStrong: '#eab308',
    modifyRibbon: 'rgba(234, 179, 8, 0.16)',
    accent: '#60a5fa',
    pickerBg: 'rgba(15, 17, 26, 0.96)',
    pickerItemHover: 'rgba(59, 130, 246, 0.15)',
    searchMatch: 'rgba(250, 204, 21, 0.28)',
    searchCurrent: 'rgba(249, 115, 22, 0.45)',
    searchCurrentBorder: '#fb923c',
    inlineModify: 'rgba(234, 179, 8, 0.48)'
  } : {
    bg: '#f8fafc',
    panelBg: '#ffffff',
    headerBg: '#ffffff',
    border: '#e2e8f0',
    borderStrong: '#cbd5e1',
    text: '#0f172a',
    textSec: '#475569',
    textDim: '#94a3b8',
    gutterBg: '#f1f5f9',
    gutterText: '#94a3b8',
    removeBg: '#fee2e2',
    removeGutter: '#fee2e2',
    removeStrong: '#dc2626',
    removeMarker: '#fca5a5',
    removeRibbon: 'rgba(239, 68, 68, 0.18)',
    addBg: '#dcfce7',
    addGutter: '#dcfce7',
    addStrong: '#16a34a',
    addMarker: '#86efac',
    addRibbon: 'rgba(34, 197, 94, 0.20)',
    modifyBg: '#fef3c7',
    modifyGutter: '#fef3c7',
    modifyStrong: '#a8821a',
    modifyRibbon: 'rgba(234, 179, 8, 0.18)',
    accent: '#2563eb',
    pickerBg: 'rgba(255, 255, 255, 0.98)',
    pickerItemHover: 'rgba(59, 130, 246, 0.10)',
    searchMatch: 'rgba(250, 204, 21, 0.45)',
    searchCurrent: 'rgba(249, 115, 22, 0.55)',
    searchCurrentBorder: '#ea580c',
    inlineModify: '#fcd34d'
  };

  const ribbonWidth = RIBBON_WIDTH;

  const candidates = notes;
  const filteredCandidates = useMemo(() => {
    const q = pickerSearch.trim().toLowerCase();
    if (!q) return candidates;
    return candidates.filter(n =>
      n.title.toLowerCase().includes(q) || n.content.toLowerCase().includes(q)
    );
  }, [candidates, pickerSearch]);

  const applyPick = (side: Side, pick: PaneSource, text: string) => {
    const norm = normalizeBulkText(text);
    if (side === 'left') {
      setLeftSrc(pick);
      setLeftText(norm);
    } else {
      setRightSrc(pick);
      setRightText(norm);
    }
    setPickerSide(null);
    setPickerSearch('');
    setExpanded(new Set());
    setActiveEdit(null);
    setUndoApply(null);
  };

  const sameBackingNote = leftSrc.kind === 'note' && rightSrc.kind === 'note' && leftSrc.noteId === rightSrc.noteId;

  // Persist edits back to the note a side was loaded from. Blank (scratch)
  // sides have no backing note, so their edits stay local to the diff view.
  const handleTextChange = (side: Side, value: string, preserveUndo = false) => {
    if (!preserveUndo) setUndoApply(null);
    const src = side === 'left' ? leftSrc : rightSrc;
    if (sameBackingNote) {
      setLeftText(value);
      setRightText(value);
    } else if (side === 'left') {
      setLeftText(value);
    } else {
      setRightText(value);
    }
    if (src.kind === 'note') onSaveNote?.(src.noteId, value);
  };

  const focusAppliedLine = (side: Side, line: number) => {
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const api = side === 'left' ? leftApiRef.current : rightApiRef.current;
      const pane = side === 'left' ? leftPaneRef.current : rightPaneRef.current;
      const layout = side === 'left' ? leftLayoutRef.current : rightLayoutRef.current;
      api?.focusRange(line, 0, 0);
      if (pane) {
        const row = layout.rowOfLine[line] ?? line;
        const top = Math.max(0, row * lineHeight - pane.clientHeight / 3);
        pane.scrollTo({ top, behavior: 'smooth' });
      }
    }));
  };

  const handleApplyHunk = (idx: number, sourceSide: Side) => {
    if (sameBackingNote) return;
    const hunk = hunks[idx];
    if (!hunk) return;
    const result = applyDiffHunk(leftText, rightText, hunk, sourceSide);
    const targetSide = result.targetSide as Side;
    const previousText = targetSide === 'left' ? leftText : rightText;
    const direction = t(targetSide === 'left' ? 'diff.sideLeft' : 'diff.sideRight');
    setUndoApply({
      targetSide,
      previousText,
      targetLine: result.targetLine,
      message: t('diff.appliedTo', { side: direction })
    });
    setActiveEdit(null);
    handleTextChange(targetSide, result.text, true);
    focusAppliedLine(targetSide, result.targetLine);
  };

  const undoLastApply = () => {
    if (!undoApply) return;
    const { targetSide, previousText, targetLine } = undoApply;
    setUndoApply(null);
    handleTextChange(targetSide, previousText, true);
    focusAppliedLine(targetSide, targetLine);
  };

  const swapSides = () => {
    const ls = leftSrc, lt = leftText;
    setLeftSrc(rightSrc); setLeftText(rightText);
    setRightSrc(ls); setRightText(lt);
    setExpanded(new Set());
    setActiveEdit(null);
    setUndoApply(null);
  };

  const formatJsonOn = (side: Side, sortKeys = false) => {
    const text = side === 'left' ? leftText : rightText;
    if (!text.trim()) {
      setFormatError({ side, message: t('diff.nothingToFormat') });
      return;
    }
    try {
      const formatted = formatJsonText(text, { sortKeys });
      handleTextChange(side, formatted);
      setFormatError(null);
      // Formatting widens the content. The left pane is laid out row-reverse,
      // so Chrome keeps its right-edge anchor and snaps the horizontal
      // scrollbar to the far right. Pull both panes back to the leftmost
      // column (scrollLeft 0) once the new width is measured.
      requestAnimationFrame(() => {
        if (leftPaneRef.current) leftPaneRef.current.scrollLeft = 0;
        if (rightPaneRef.current) rightPaneRef.current.scrollLeft = 0;
      });
    } catch {
      setFormatError({ side, message: t('editor.invalidJson') });
    }
  };

  const formatSqlOn = (side: Side) => {
    const text = side === 'left' ? leftText : rightText;
    if (!text.trim()) {
      setFormatError({ side, message: t('diff.nothingToFormat') });
      return;
    }
    try {
      const formatted = formatSql(text, { language: 'sql', tabWidth: 2, keywordCase: 'upper' });
      handleTextChange(side, formatted);
      setFormatError(null);
    } catch {
      setFormatError({ side, message: t('diff.invalidSql') });
    }
  };

  const sortJsonBothSides = () => {
    let sortedCount = 0;
    try {
      if (leftText.trim()) {
        const formattedLeft = formatJsonText(leftText, { sortKeys: true });
        handleTextChange('left', formattedLeft);
        sortedCount++;
      }
    } catch {}
    try {
      if (rightText.trim()) {
        const formattedRight = formatJsonText(rightText, { sortKeys: true });
        handleTextChange('right', formattedRight);
        sortedCount++;
      }
    } catch {}
    if (sortedCount === 0) {
      setHeaderNotice(t('diff.noValidJsonSides'));
    } else {
      setHeaderNotice(t('diff.sortedJsonNotice', { count: sortedCount }));
      requestAnimationFrame(() => {
        if (leftPaneRef.current) leftPaneRef.current.scrollLeft = 0;
        if (rightPaneRef.current) rightPaneRef.current.scrollLeft = 0;
      });
    }
  };

  const pasteClipboardTo = async (side: Side) => {
    try {
      const clip = await navigator.clipboard.readText();
      const norm = normalizeBulkText(clip);
      handleTextChange(side, norm);
    } catch {
      setFormatError({ side, message: t('diff.clipboardFailed') });
    }
  };

  const saveSideAsNote = (side: Side) => {
    if (!onCreateNote) return;
    const text = side === 'left' ? leftText : rightText;
    if (!text.trim()) return;
    const baseTitle = side === 'left' ? 'Diff Left' : 'Diff Right';
    const existing = new Set(notes.map(n => n.title));
    let num = 1;
    while (existing.has(`${baseTitle} ${num}`)) num++;
    const title = `${baseTitle} ${num}`;
    const newId = onCreateNote(title, text);
    if (side === 'left') {
      setLeftSrc({ kind: 'note', noteId: newId });
    } else {
      setRightSrc({ kind: 'note', noteId: newId });
    }
    setHeaderNotice(t('diff.savedAsNote', { title }));
  };

  const handleLocalFilePicked = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const content = typeof reader.result === 'string' ? reader.result : '';
      applyPick(localFileSideRef.current, { kind: 'blank' }, content);
    };
    reader.readAsText(file);
  };

  const clearSide = (side: Side) => {
    // Detach into a blank scratch buffer. Does NOT wipe the backing note —
    // to edit a note's content, type in the pane instead.
    if (side === 'left') {
      setLeftText('');
      setLeftSrc({ kind: 'blank' });
    } else {
      setRightText('');
      setRightSrc({ kind: 'blank' });
    }
    setExpanded(new Set());
    setActiveEdit(null);
    setUndoApply(null);
  };

  // Floating find bar for a side — anchored top-right of the pane's scroll
  // area. Rendered only when that side's search is open.
  const findBar = (side: Side) => {
    const search = side === 'left' ? leftSearch : rightSearch;
    if (!search.open) return null;
    const matches = side === 'left' ? leftMatches : rightMatches;
    const setSearch = side === 'left' ? setLeftSearch : setRightSearch;
    const inputRef = side === 'left' ? leftFindInputRef : rightFindInputRef;
    const total = matches.length;
    const pos = total === 0 ? 0 : search.currentIdx + 1;
    return (
      <div className="dv-find-bar" onMouseDown={e => e.stopPropagation()}>
        <input
          ref={inputRef}
          className="dv-find-input"
          placeholder={t('diff.findPlaceholder')}
          value={search.query}
          onChange={e => setSearch(s => ({ ...s, query: e.target.value, currentIdx: e.target.value ? 0 : -1 }))}
          onKeyDown={e => {
            if (e.key === 'Enter') { e.preventDefault(); stepMatch(side, e.shiftKey ? -1 : 1); }
            else if (e.key === 'Escape') { e.preventDefault(); closeFind(side); }
            else if (e.key === 'F3') { e.preventDefault(); stepMatch(side, e.shiftKey ? -1 : 1); }
          }}
        />
        <span className="dv-find-count">
          {search.query ? `${pos} / ${total}` : ''}
        </span>
        <button
          className={`dv-find-toggle${search.caseSensitive ? ' active' : ''}`}
          onClick={() => setSearch(s => ({ ...s, caseSensitive: !s.caseSensitive }))}
          title={t('editor.matchCase')}
        >
          Aa
        </button>
        <button className="dv-find-nav" onMouseDown={e => e.preventDefault()} onClick={() => stepMatch(side, -1)} disabled={total === 0} title={t('diff.prevMatch')}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="18 15 12 9 6 15"></polyline>
          </svg>
        </button>
        <button className="dv-find-nav" onMouseDown={e => e.preventDefault()} onClick={() => stepMatch(side, 1)} disabled={total === 0} title={t('diff.nextMatch')}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
            <polyline points="6 9 12 15 18 9"></polyline>
          </svg>
        </button>
        <button className="dv-find-nav" onClick={() => closeFind(side)} title={t('diff.closeEsc')}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
            <line x1="18" y1="6" x2="6" y2="18"></line>
            <line x1="6" y1="6" x2="18" y2="18"></line>
          </svg>
        </button>
      </div>
    );
  };

  const fileChip = (side: Side) => {
    const src = side === 'left' ? leftSrc : rightSrc;
    const title = side === 'left' ? leftTitle : rightTitle;
    const isNote = src.kind === 'note';
    const role = side === 'left' ? t('diff.before') : t('diff.after');
    return (
      <button
        className="dv-file-chip"
        onClick={() => { setPickerSide(side); setPickerSearch(''); }}
        title={t('diff.chooseFile')}
      >
        <span className="dv-file-role">{role}</span>
        {isNote ? (
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
            <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
            <polyline points="14 2 14 8 20 8"></polyline>
          </svg>
        ) : (
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
            <line x1="12" y1="5" x2="12" y2="19"></line>
            <line x1="5" y1="12" x2="19" y2="12"></line>
          </svg>
        )}
        <span className="dv-file-chip-title">{title}</span>
        <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, opacity: 0.6 }}>
          <polyline points="6 9 12 15 18 9"></polyline>
        </svg>
      </button>
    );
  };

  const editToolbar = (side: Side) => {
    const text = side === 'left' ? leftText : rightText;
    const err = formatError && formatError.side === side ? formatError.message : null;
    return (
      <div style={{
        height: 38, flexShrink: 0, padding: '0 10px 0 12px',
        display: 'flex', alignItems: 'center', gap: 8,
        borderBottom: `1px solid ${colors.border}`,
        background: colors.headerBg
      }}>
        <span style={{
          fontSize: 11, fontWeight: 700, color: colors.textSec,
          letterSpacing: 0.01
        }}>
          {side === 'left' ? t('diff.before') : t('diff.after')}
        </span>
        <span style={{ fontSize: 10, color: colors.textDim, fontWeight: 600 }}>
          {text === '' ? t('diff.empty') : t('diff.lineInfo', { lines: text.split('\n').length, chars: text.length })}
        </span>
        <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 2 }}>
        <button className="dv-toolbar-icon" onClick={() => openFind(side)} title={t('diff.findShortcut')} aria-label={t('diff.findInFile', { side: t(side === 'left' ? 'diff.sideLeft' : 'diff.sideRight') })}>
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="11" cy="11" r="7"></circle>
            <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
          </svg>
        </button>
        <button
          className="dv-toolbar-icon"
          onClick={() => {
            if (!navigator.clipboard) {
              setFormatError({ side, message: t('editor.copyFailed') });
              return;
            }
            navigator.clipboard.writeText(text)
              .then(() => setHeaderNotice(t('editor.copied')))
              .catch(() => setFormatError({ side, message: t('editor.copyFailed') }));
          }}
          title={t('editor.copyAll')}
          aria-label={t('diff.copySide', { side: t(side === 'left' ? 'diff.sideLeft' : 'diff.sideRight') })}
        >
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect>
            <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>
          </svg>
        </button>
          <div className="dv-action-wrap" ref={actionMenuSide === side ? actionMenuRef : undefined}>
          <button className="dv-toolbar-icon" onClick={() => setActionMenuSide(v => v === side ? null : side)} title={t('diff.moreActions')} aria-label={t('diff.moreActionsSide', { side: t(side === 'left' ? 'diff.sideLeft' : 'diff.sideRight') })}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" stroke="none">
              <circle cx="5" cy="12" r="1.7"></circle><circle cx="12" cy="12" r="1.7"></circle><circle cx="19" cy="12" r="1.7"></circle>
            </svg>
          </button>
          {actionMenuSide === side && (
            <div className={`dv-action-menu ${side}`} style={{ width: 176 }}>
              <button onClick={() => { formatJsonOn(side, false); setActionMenuSide(null); }}>
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><polyline points="16 18 22 12 16 6"></polyline><polyline points="8 6 2 12 8 18"></polyline></svg>
                {t('diff.formatJson')}
              </button>
              <button onClick={() => { formatJsonOn(side, true); setActionMenuSide(null); }}>
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><line x1="8" y1="6" x2="21" y2="6"></line><line x1="8" y1="12" x2="21" y2="12"></line><line x1="8" y1="18" x2="21" y2="18"></line><line x1="3" y1="6" x2="3.01" y2="6"></line><line x1="3" y1="12" x2="3.01" y2="12"></line><line x1="3" y1="18" x2="3.01" y2="18"></line></svg>
                {t('editor.sortJsonKeys')}
              </button>
              <button onClick={() => { formatSqlOn(side); setActionMenuSide(null); }}>
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><ellipse cx="12" cy="5" rx="9" ry="3"></ellipse><path d="M21 12c0 1.66-4 3-9 3s-9-1.34-9-3"></path><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5"></path></svg>
                {t('diff.formatSql')}
              </button>
              <button onClick={() => { pasteClipboardTo(side); setActionMenuSide(null); }}>
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"></path><rect x="8" y="2" width="8" height="4" rx="1" ry="1"></rect></svg>
                {t('diff.pasteClipboard')}
              </button>
              {onCreateNote && (side === 'left' ? leftSrc.kind : rightSrc.kind) === 'blank' && text.trim().length > 0 && (
                <button onClick={() => { saveSideAsNote(side); setActionMenuSide(null); }}>
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"></path><polyline points="17 21 17 13 7 13 7 21"></polyline><polyline points="7 3 7 8 15 8"></polyline></svg>
                  {t('diff.saveAsNote')}
                </button>
              )}
              <button className="danger" onClick={() => { clearSide(side); setActionMenuSide(null); }}>
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg>
                {t('diff.clearSide')}
              </button>
            </div>
          )}
        </div>
        </div>
        {err && (
          <span className="dv-format-error">
            {err}
          </span>
        )}
      </div>
    );
  };

  void leftLineCount; void rightLineCount;

  return (
    <div style={{
      position: 'fixed', inset: 0, zIndex: 9999,
      background: colors.bg, color: colors.text,
      colorScheme: theme,
      display: 'flex', flexDirection: 'column',
      fontFamily: '"Inter", sans-serif'
    }}>
      <style>{`
        @keyframes diffFadeIn { from { opacity: 0; } to { opacity: 1; } }
        @keyframes diffSlide { from { opacity: 0; transform: translateY(-8px); } to { opacity: 1; transform: translateY(0); } }
        .dv-btn {
          height: 30px; padding: 0 12px; border-radius: 7px;
          border: 1px solid ${colors.border}; background: transparent;
          color: ${colors.textSec}; font-size: 12px; font-weight: 700;
          cursor: pointer; display: inline-flex; align-items: center; gap: 6px;
          transition: all 0.15s; outline: none;
        }
        .dv-btn:hover { color: ${colors.text}; border-color: ${colors.borderStrong}; background: ${theme === 'dark' ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.03)'}; }
        .dv-btn.primary { background: ${colors.accent}; border-color: ${colors.accent}; color: white; }
        .dv-btn.primary:hover { filter: brightness(1.1); }
        .dv-icon-btn {
          width: 30px; height: 30px; border-radius: 7px;
          border: 1px solid transparent; background: transparent;
          color: ${colors.textSec}; cursor: pointer;
          display: inline-flex; align-items: center; justify-content: center;
          transition: all 0.15s;
        }
        .dv-icon-btn:hover:not(:disabled) { color: ${colors.text}; background: ${theme === 'dark' ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.04)'}; }
        .dv-icon-btn:disabled { opacity: 0.35; cursor: not-allowed; }
        .dv-nav-btn {
          width: 26px; height: 26px; border-radius: 6px;
          border: 1px solid ${colors.border}; background: transparent;
          color: ${colors.textSec}; cursor: pointer;
          display: inline-flex; align-items: center; justify-content: center;
          transition: all 0.15s;
        }
        .dv-nav-btn:hover:not(:disabled) {
          color: ${colors.accent}; border-color: ${colors.accent};
          background: ${theme === 'dark' ? 'rgba(96, 165, 250, 0.10)' : 'rgba(59, 130, 246, 0.06)'};
        }
        .dv-nav-btn:disabled { opacity: 0.35; cursor: not-allowed; }
        .dv-nav-counter {
          font-size: 11px; font-weight: 800; color: ${colors.textSec};
          font-variant-numeric: tabular-nums;
          min-width: 36px; text-align: center; letter-spacing: 0.02em;
        }
        .dv-gutter-apply-btn {
          width: 20px; height: 20px; padding: 0;
          border: 0; border-radius: 0;
          display: inline-flex; align-items: center; justify-content: center;
          background: transparent; color: ${colors.textDim};
          cursor: pointer; pointer-events: auto;
          opacity: 0.62;
          transition: color 0.12s, opacity 0.12s;
        }
        .dv-gutter-apply-btn[data-active="true"] {
          color: ${colors.textDim}; opacity: 0.72;
        }
        .dv-gutter-apply-btn:hover:not(:disabled) {
          color: ${colors.accent}; opacity: 1;
          background: transparent;
        }
        .dv-gutter-apply-btn:focus-visible { outline: 2px solid ${colors.accent}; outline-offset: 1px; }
        .dv-gutter-apply-btn:disabled { opacity: 0.25; cursor: not-allowed; }
        .dv-undo-toast {
          position: fixed; left: 50%; bottom: 28px; z-index: 80;
          transform: translateX(-50%); min-height: 38px; padding: 0 7px 0 13px;
          display: flex; align-items: center; gap: 12px;
          border: 1px solid ${colors.borderStrong}; border-radius: 9px;
          background: ${colors.pickerBg}; color: ${colors.text};
          box-shadow: 0 12px 34px rgba(0,0,0,0.32); backdrop-filter: blur(16px);
          font-size: 11px; font-weight: 700; animation: diffSlide 0.16s ease-out;
        }
        .dv-undo-toast button {
          height: 26px; padding: 0 8px; border: 0; border-radius: 6px;
          background: transparent; color: ${colors.accent};
          font-size: 11px; font-weight: 800; cursor: pointer;
        }
        .dv-undo-toast button:hover { background: ${theme === 'dark' ? 'rgba(96,165,250,0.12)' : 'rgba(37,99,235,0.08)'}; }
        .dv-chip {
          display: inline-flex; align-items: center; gap: 5px;
          padding: 3px 9px; border-radius: 999px;
          font-size: 11px; font-weight: 700; letter-spacing: 0.01em;
        }
        .dv-file-chip {
          display: inline-flex; align-items: center; gap: 7px;
          padding: 5px 10px; height: 28px; max-width: 280px;
          border-radius: 7px; border: 1px solid ${colors.border};
          background: ${theme === 'dark' ? 'rgba(255,255,255,0.025)' : 'rgba(0,0,0,0.02)'};
          color: ${colors.text}; font-size: 12px; font-weight: 700;
          cursor: pointer; outline: none; transition: all 0.15s;
        }
        .dv-file-chip:hover {
          border-color: ${colors.accent};
          background: ${theme === 'dark' ? 'rgba(96, 165, 250, 0.10)' : 'rgba(59, 130, 246, 0.06)'};
        }
        .dv-file-chip-title {
          overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
          max-width: 180px;
        }
        .dv-file-role {
          color: ${colors.textDim}; font-size: 9px; font-weight: 800;
          letter-spacing: 0.06em; text-transform: uppercase;
          padding-right: 7px; border-right: 1px solid ${colors.border};
        }
        .dv-toolbar-icon {
          width: 27px; height: 27px; border: 1px solid transparent; border-radius: 6px;
          display: inline-flex; align-items: center; justify-content: center;
          color: ${colors.textSec}; background: transparent; cursor: pointer;
          transition: all 0.15s;
        }
        .dv-toolbar-icon:hover {
          color: ${colors.accent}; background: ${theme === 'dark' ? 'rgba(96,165,250,0.10)' : 'rgba(37,99,235,0.06)'};
        }
        .dv-action-wrap { position: relative; display: flex; }
        .dv-action-menu {
          position: absolute; top: 31px; right: 0; z-index: 40; width: 156px;
          padding: 5px; border: 1px solid ${colors.borderStrong}; border-radius: 9px;
          background: ${colors.pickerBg}; box-shadow: 0 12px 32px rgba(0,0,0,0.22);
          animation: diffSlide 0.12s ease-out;
        }
        .dv-action-menu button {
          width: 100%; height: 30px; padding: 0 9px; border: none; border-radius: 6px;
          display: flex; align-items: center; gap: 8px; background: transparent;
          color: ${colors.textSec}; font-size: 11px; font-weight: 700; cursor: pointer;
        }
        .dv-action-menu button:hover { color: ${colors.text}; background: ${theme === 'dark' ? 'rgba(255,255,255,0.06)' : 'rgba(15,23,42,0.05)'}; }
        .dv-action-menu button.danger:hover { color: ${colors.removeStrong}; background: rgba(239,68,68,0.08); }
        .dv-format-error {
          position: absolute; right: 42px; top: 7px; z-index: 35;
          padding: 4px 8px; border-radius: 6px; color: ${colors.removeStrong};
          background: ${colors.pickerBg}; border: 1px solid rgba(239,68,68,0.25);
          font-size: 10px; font-weight: 700;
        }
        .dv-mini-btn {
          height: 26px; padding: 0 9px; border-radius: 6px;
          border: 1px solid ${colors.border}; background: transparent;
          color: ${colors.textSec}; font-size: 11px; font-weight: 700;
          cursor: pointer; display: inline-flex; align-items: center; gap: 5px;
          transition: all 0.15s; outline: none;
        }
        .dv-mini-btn:hover {
          color: ${colors.accent}; border-color: ${colors.accent};
          background: ${theme === 'dark' ? 'rgba(96, 165, 250, 0.08)' : 'rgba(59, 130, 246, 0.05)'};
        }
        .dv-mini-btn.danger:hover {
          color: ${colors.removeStrong}; border-color: ${colors.removeStrong};
          background: rgba(239, 68, 68, 0.08);
        }
        .dv-toggle-btn {
          height: 28px; padding: 0 9px; border-radius: 7px;
          border: 1px solid ${colors.border}; background: transparent;
          color: ${colors.textSec}; font-size: 12px; font-weight: 700;
          cursor: pointer; display: inline-flex; align-items: center; gap: 6px;
          transition: all 0.15s; outline: none; white-space: nowrap;
        }
        .dv-toggle-btn .compact-label { display: inline; }
        @media (max-width: 1120px) {
          .dv-brand-text, .dv-toggle-btn .compact-label, .dv-file-role { display: none; }
          .dv-file-chip { max-width: 190px; }
          .dv-chip { padding-left: 7px; padding-right: 7px; }
        }
        .dv-toggle-btn:hover {
          color: ${colors.text}; border-color: ${colors.borderStrong};
          background: ${theme === 'dark' ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.03)'};
        }
        .dv-toggle-btn.active {
          color: ${colors.accent}; border-color: ${colors.accent};
          background: ${theme === 'dark' ? 'rgba(96, 165, 250, 0.10)' : 'rgba(59, 130, 246, 0.06)'};
        }
        /* Collapsed-fragment strip inside a pane's text column. The wavy
           top/bottom edges are drawn by the full-width SeamOverlay, so this
           only carries the flat fill + hover. */
        .dv-fold-strip {
          cursor: pointer;
          color: ${colors.textSec};
          background-color: ${theme === 'dark' ? 'rgba(148, 163, 184, 0.07)' : 'rgba(15, 23, 42, 0.04)'};
          font-weight: 700;
          user-select: none;
          transition: background-color 0.12s, color 0.12s;
        }
        .dv-fold-strip:hover {
          color: ${colors.accent};
          background-color: ${theme === 'dark' ? 'rgba(96, 165, 250, 0.12)' : 'rgba(59, 130, 246, 0.08)'};
        }
        .dv-scroll::-webkit-scrollbar { width: 10px; height: 10px; }
        .dv-scroll::-webkit-scrollbar-track { background: transparent; }
        .dv-scroll::-webkit-scrollbar-thumb { background: ${theme === 'dark' ? '#334155' : '#cbd5e1'}; border-radius: 10px; border: 2px solid ${colors.bg}; }
        .dv-scroll::-webkit-scrollbar-thumb:hover { background: ${theme === 'dark' ? '#475569' : '#94a3b8'}; }
        .dv-no-scrollbar { scrollbar-width: none; -ms-overflow-style: none; }
        .dv-no-scrollbar::-webkit-scrollbar { width: 0; height: 0; display: none; }
        /* Left pane: hide only the vertical scrollbar (the ribbon-adjacent
           right pane carries the shared vertical one) but KEEP the horizontal
           one so long lines can still be scrolled sideways. */
        .dv-no-vscrollbar::-webkit-scrollbar:vertical { width: 0; display: none; }
        .dv-no-vscrollbar::-webkit-scrollbar-track { background: transparent; }
        .dv-no-vscrollbar::-webkit-scrollbar-thumb { background: ${theme === 'dark' ? '#334155' : '#cbd5e1'}; border-radius: 10px; border: 2px solid ${colors.bg}; }
        .dv-find-bar {
          position: absolute; top: 8px; right: 16px; z-index: 20;
          display: flex; align-items: center; gap: 4px;
          padding: 4px 6px; border-radius: 9px;
          background: ${colors.pickerBg}; backdrop-filter: blur(18px);
          border: 1px solid ${colors.borderStrong};
          box-shadow: 0 8px 28px rgba(0,0,0,0.35);
          animation: diffSlide 0.15s ease-out;
        }
        .dv-find-input {
          width: 168px; height: 26px; padding: 0 8px;
          border: 1px solid ${colors.border}; border-radius: 6px;
          background: ${theme === 'dark' ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.03)'};
          color: ${colors.text}; font-size: 12px; font-weight: 600;
          outline: none; transition: border-color 0.15s;
        }
        .dv-find-input:focus { border-color: ${colors.accent}; }
        .dv-find-input::placeholder { color: ${colors.textDim}; }
        .dv-find-count {
          min-width: 46px; text-align: center; font-size: 11px; font-weight: 700;
          color: ${colors.textSec}; font-variant-numeric: tabular-nums;
        }
        .dv-find-toggle {
          height: 24px; min-width: 26px; padding: 0 6px; border-radius: 6px;
          border: 1px solid ${colors.border}; background: transparent;
          color: ${colors.textSec}; font-size: 11px; font-weight: 800;
          cursor: pointer; transition: all 0.15s;
        }
        .dv-find-toggle:hover { color: ${colors.text}; border-color: ${colors.borderStrong}; }
        .dv-find-toggle.active {
          color: white; background: ${colors.accent}; border-color: ${colors.accent};
        }
        .dv-find-nav {
          width: 24px; height: 24px; border-radius: 6px;
          border: 1px solid transparent; background: transparent;
          color: ${colors.textSec}; cursor: pointer;
          display: inline-flex; align-items: center; justify-content: center;
          transition: all 0.15s;
        }
        .dv-find-nav:hover:not(:disabled) { color: ${colors.accent}; background: ${theme === 'dark' ? 'rgba(96, 165, 250, 0.10)' : 'rgba(59, 130, 246, 0.06)'}; }
        .dv-find-nav:disabled { opacity: 0.35; cursor: not-allowed; }
        .dv-picker-overlay {
          position: absolute; inset: 0; background: rgba(0,0,0,0.4);
          display: flex; align-items: flex-start; justify-content: center; z-index: 50;
          animation: diffFadeIn 0.15s ease-out; padding-top: 80px;
        }
        .dv-picker {
          width: 480px; max-height: 60vh; display: flex; flex-direction: column;
          background: ${colors.pickerBg}; backdrop-filter: blur(18px);
          border: 1px solid ${colors.borderStrong}; border-radius: 12px;
          box-shadow: 0 20px 60px rgba(0,0,0,0.4);
          animation: diffSlide 0.18s ease-out; overflow: hidden;
        }
        .dv-picker-search-wrap {
          position: relative; border-bottom: 1px solid ${colors.border};
          display: flex; align-items: center;
        }
        .dv-picker-search-icon {
          position: absolute; left: 14px; top: 50%; transform: translateY(-50%);
          color: ${colors.textDim}; pointer-events: none; display: flex;
        }
        .dv-picker-search {
          width: 100%; height: 46px; padding: 0 14px 0 38px;
          border: none; outline: none; background: transparent;
          color: ${colors.text}; font-size: 13px; font-weight: 600;
          letter-spacing: 0.01em;
        }
        .dv-picker-search::placeholder { color: ${colors.textDim}; font-weight: 600; }
        .dv-picker-item {
          padding: 9px 14px; cursor: pointer; transition: background 0.12s;
          border-bottom: 1px solid ${colors.border};
          display: flex; flex-direction: column; gap: 2px;
        }
        .dv-picker-item.special {
          background: ${theme === 'dark' ? 'rgba(96, 165, 250, 0.06)' : 'rgba(59, 130, 246, 0.04)'};
        }
        .dv-picker-item:last-child { border-bottom: none; }
        .dv-picker-item:hover { background: ${colors.pickerItemHover}; }
        .dv-picker-item-title { font-size: 12px; font-weight: 700; color: ${colors.text}; display: flex; align-items: center; gap: 6px; }
        .dv-picker-item-meta { font-size: 10px; color: ${colors.textDim}; font-weight: 600; }
      `}</style>

      {/* Header */}
      <div style={{
        height: 52, flexShrink: 0, padding: '0 14px',
        background: colors.headerBg, borderBottom: `1px solid ${colors.border}`,
        display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 7, color: colors.accent, flexShrink: 0 }}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
              <line x1="6" y1="3" x2="6" y2="15"></line>
              <circle cx="18" cy="6" r="3"></circle>
              <circle cx="6" cy="18" r="3"></circle>
              <path d="M18 9a9 9 0 0 1-9 9"></path>
            </svg>
            <span className="dv-brand-text" style={{ color: colors.text, fontSize: 12, fontWeight: 800, letterSpacing: '-0.01em' }}>{t('diff.title')}</span>
          </div>

          <div style={{ width: 1, height: 22, background: colors.border }} />
          <div style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0 }}>
            {fileChip('left')}
            <button className="dv-icon-btn" onClick={swapSides} title={t('diff.swapSides')} style={{ width: 26, height: 26 }}>
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="17 1 21 5 17 9"></polyline>
                <path d="M3 11V9a4 4 0 0 1 4-4h14"></path>
                <polyline points="7 23 3 19 7 15"></polyline>
                <path d="M21 13v2a4 4 0 0 1-4 4H3"></path>
              </svg>
            </button>
            {fileChip('right')}
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 5 }} title={t('diff.summary')}>
            <span className="dv-chip" style={{ background: colors.removeBg, color: colors.removeStrong }}>
              −{stats.removed}
            </span>
            <span className="dv-chip" style={{ background: colors.modifyBg, color: colors.modifyStrong }}>
              ~{stats.modified}
            </span>
            <span className="dv-chip" style={{ background: colors.addBg, color: colors.addStrong }}>
              +{stats.added}
            </span>
          </div>

          <div style={{ width: 1, height: 22, background: colors.border, margin: '0 1px' }} />

          <div style={{
            display: 'inline-flex', alignItems: 'center', gap: 4,
            padding: 3, borderRadius: 8,
            background: theme === 'dark' ? 'rgba(255,255,255,0.03)' : 'rgba(0,0,0,0.03)'
          }}>
            <button
              className="dv-nav-btn"
              onClick={goPrevDiff}
              disabled={hunks.length === 0}
              title={t('diff.prevDiff')}
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="18 15 12 9 6 15"></polyline>
              </svg>
            </button>
            <span className="dv-nav-counter">
              {hunks.length === 0 ? t('diff.noDifferences') : t('diff.diffCounter', { current: currentHunkIdx + 1, total: hunks.length })}
            </span>
            <button
              className="dv-nav-btn"
              onClick={goNextDiff}
              disabled={hunks.length === 0}
              title={t('diff.nextDiff')}
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="6 9 12 15 18 9"></polyline>
              </svg>
            </button>
          </div>

          <button
            className="dv-toggle-btn"
            onClick={sortJsonBothSides}
            title={t('diff.sortJsonBothTitle')}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <line x1="8" y1="6" x2="21" y2="6"></line>
              <line x1="8" y1="12" x2="21" y2="12"></line>
              <line x1="8" y1="18" x2="21" y2="18"></line>
              <line x1="3" y1="6" x2="3.01" y2="6"></line>
              <line x1="3" y1="12" x2="3.01" y2="12"></line>
              <line x1="3" y1="18" x2="3.01" y2="18"></line>
            </svg>
            <span className="compact-label">{t('diff.sortJsonBoth')}</span>
          </button>

          <button
            className={`dv-toggle-btn${ignoreWhitespace ? ' active' : ''}`}
            onClick={() => setIgnoreWhitespace(v => !v)}
            aria-pressed={ignoreWhitespace}
            title={t('diff.ignoreWhitespaceTitle')}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M5 17H4a2 2 0 0 1-2-2V9"></path>
              <path d="M19 17h1a2 2 0 0 0 2-2V9"></path>
              <line x1="7" y1="13" x2="17" y2="13"></line>
            </svg>
            <span className="compact-label">{t('diff.ignoreWhitespace')}</span>
          </button>

          <button
            className={`dv-toggle-btn${collapseOn ? ' active' : ''}`}
            onClick={() => { setCollapseOn(v => !v); setExpanded(new Set()); }}
            disabled={foldableCount === 0}
            style={foldableCount === 0 ? { opacity: 0.4, cursor: 'not-allowed' } : undefined}
            title={t('diff.onlyDifferencesTitle')}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <polyline points="7 4 12 9 17 4"></polyline>
              <polyline points="7 20 12 15 17 20"></polyline>
            </svg>
            <span className="compact-label">{t('diff.onlyDifferences')}</span>
          </button>

          <button
            className={`dv-toggle-btn${wrap ? ' active' : ''}`}
            onClick={() => setWrap(v => !v)}
            title={t('editor.toggleWrap')}
            aria-pressed={wrap}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M4 6h12a4 4 0 0 1 0 8H9"></path>
              <polyline points="12 11 9 14 12 17"></polyline>
              <path d="M4 18h3"></path>
            </svg>
            <span className="compact-label">{t('diff.wrapLines')}</span>
          </button>

          <div style={{ width: 1, height: 22, background: colors.border, margin: '0 2px' }} />

          <button className="dv-icon-btn" onClick={onClose} title={t('diff.closeEsc')} aria-label={t('diff.closeEsc')}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              <line x1="18" y1="6" x2="6" y2="18"></line>
              <line x1="6" y1="6" x2="18" y2="18"></line>
            </svg>
          </button>
        </div>
      </div>

      {/* Body */}
      <div ref={bodyRef} style={{ flex: 1, minHeight: 0, position: 'relative', display: 'flex' }}>
        <EditablePane
          side="left"
          text={leftText}
          onChange={v => handleTextChange('left', v)}
          hunks={hunks}
          layout={leftLayout}
          lineHeight={lineHeight}
          fontSize={fontSize}
          wrap={wrap}
          colors={colors}
          paneRef={leftPaneRef}
          onViewportWidthChange={handlePaneWidthChange}
          apiRef={leftApiRef}
          onScroll={handleScroll}
          currentHunkIdx={currentHunkIdx}
          toolbar={editToolbar('left')}
          bottomPadding={leftBottomPad}
          sharedWrapTextWidth={sharedWrapTextWidth}
          matches={leftMatches}
          inlineRanges={inlineDiffs.left}
          currentMatchIdx={leftSearch.currentIdx}
          onFocusPane={() => setFocusedSide('left')}
          findBar={findBar('left')}
          onExpandRegion={expandRegion}
          onActiveLine={line => setActiveEdit({ side: 'left', line })}
          onBlurPane={() => setActiveEdit(a => (a?.side === 'left' ? null : a))}
        />

        {/* Connector ribbon column */}
        <div style={{
          width: ribbonWidth, flexShrink: 0,
          display: 'flex', flexDirection: 'column',
          background: colors.gutterBg,
          position: 'relative'
        }}>
          <div style={{
            height: 38, flexShrink: 0,
            background: colors.gutterBg
          }} />
          <div style={{ position: 'relative', flex: 1, overflow: 'hidden' }}>
            <ConnectorRibbon
              width={ribbonWidth}
              height={ribbonHeight}
              hunks={hunks}
              lineHeight={lineHeight}
              leftScrollTop={leftScrollTop}
              rightScrollTop={rightScrollTop}
              colors={colors}
              onHunkClick={idx => { setCurrentHunkIdx(idx); scrollToHunk(idx); }}
              leftRowOfLine={leftLayout.rowOfLine}
              rightRowOfLine={rightLayout.rowOfLine}
            />
          </div>
        </div>

        <EditablePane
          side="right"
          text={rightText}
          onChange={v => handleTextChange('right', v)}
          hunks={hunks}
          layout={rightLayout}
          lineHeight={lineHeight}
          fontSize={fontSize}
          wrap={wrap}
          colors={colors}
          paneRef={rightPaneRef}
          onViewportWidthChange={handlePaneWidthChange}
          apiRef={rightApiRef}
          onScroll={handleScroll}
          currentHunkIdx={currentHunkIdx}
          toolbar={editToolbar('right')}
          bottomPadding={rightBottomPad}
          sharedWrapTextWidth={sharedWrapTextWidth}
          matches={rightMatches}
          inlineRanges={inlineDiffs.right}
          currentMatchIdx={rightSearch.currentIdx}
          onFocusPane={() => setFocusedSide('right')}
          findBar={findBar('right')}
          onExpandRegion={expandRegion}
          onActiveLine={line => setActiveEdit({ side: 'right', line })}
          onBlurPane={() => setActiveEdit(a => (a?.side === 'right' ? null : a))}
          autoFocus
        />

        {/* Full-width connector overlays. Pure changes use one SVG for the
            empty-side marker + tapered ribbon; fold seams use the same global
            coordinate space. Both are click-through. */}
        <div style={{
          position: 'absolute',
          top: 38, left: 0, right: 0, bottom: 0,
          pointerEvents: 'none', zIndex: 4, overflow: 'hidden'
        }}>
          <PureChangeOverlay
            width={bodyWidth}
            height={ribbonHeight}
            ribbonWidth={ribbonWidth}
            lineHeight={lineHeight}
            hunks={hunks}
            leftRowOfLine={leftLayout.rowOfLine}
            rightRowOfLine={rightLayout.rowOfLine}
            leftScrollTop={leftScrollTop}
            rightScrollTop={rightScrollTop}
            colors={colors}
          />
          <SeamOverlay
            width={bodyWidth}
            height={ribbonHeight}
            ribbonWidth={ribbonWidth}
            lineHeight={lineHeight}
            collapseRegions={collapseRegions}
            leftRowOfLine={leftLayout.rowOfLine}
            rightRowOfLine={rightLayout.rowOfLine}
            leftScrollTop={leftScrollTop}
            rightScrollTop={rightScrollTop}
            colors={colors}
          />
        </div>

        <div style={{
          position: 'absolute', top: 38, left: 0, right: 0, bottom: 0,
          pointerEvents: 'none', zIndex: 6, overflow: 'hidden'
        }}>
          <ApplyControlsOverlay
            width={bodyWidth}
            height={ribbonHeight}
            ribbonWidth={ribbonWidth}
            lineHeight={lineHeight}
            hunks={hunks}
            currentHunkIdx={currentHunkIdx}
            leftRowOfLine={leftLayout.rowOfLine}
            rightRowOfLine={rightLayout.rowOfLine}
            leftScrollTop={leftScrollTop}
            rightScrollTop={rightScrollTop}
            disabled={sameBackingNote}
            onApplyHunk={handleApplyHunk}
          />
        </div>

        {/* Picker overlay */}
        {pickerSide && (
          <div className="dv-picker-overlay" onClick={() => setPickerSide(null)}>
            <div className="dv-picker" onClick={e => e.stopPropagation()}>
              <div style={{
                padding: '10px 14px', display: 'flex', alignItems: 'center',
                justifyContent: 'space-between', borderBottom: `1px solid ${colors.border}`
              }}>
                <div style={{ fontSize: 12, fontWeight: 800, color: colors.text, letterSpacing: 0.02 }}>
                  {t('diff.chooseForSide', {
                    side: t(pickerSide === 'left' ? 'diff.sideLeft' : 'diff.sideRight')
                  })}
                </div>
                <button className="dv-icon-btn" onClick={() => setPickerSide(null)} style={{ width: 24, height: 24 }}>
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                    <line x1="18" y1="6" x2="6" y2="18"></line>
                    <line x1="6" y1="6" x2="18" y2="18"></line>
                  </svg>
                </button>
              </div>
              <div className="dv-picker-search-wrap">
                <span className="dv-picker-search-icon">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <circle cx="11" cy="11" r="7"></circle>
                    <line x1="21" y1="21" x2="16.65" y2="16.65"></line>
                  </svg>
                </span>
                <input
                  autoFocus
                  className="dv-picker-search"
                  placeholder={t('diff.searchFiles')}
                  value={pickerSearch}
                  onChange={e => setPickerSearch(e.target.value)}
                />
              </div>
              <div style={{ overflow: 'auto', flex: 1 }} className="dv-scroll">
                <div
                  className="dv-picker-item special"
                  onClick={() => applyPick(pickerSide, { kind: 'blank' }, '')}
                >
                  <div className="dv-picker-item-title">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                      <line x1="12" y1="5" x2="12" y2="19"></line>
                      <line x1="5" y1="12" x2="19" y2="12"></line>
                    </svg>
                    {t('diff.newBlankFile')}
                  </div>
                  <div className="dv-picker-item-meta">{t('diff.blankHint')}</div>
                </div>

                <div
                  className="dv-picker-item special"
                  onClick={() => {
                    localFileSideRef.current = pickerSide;
                    localFileInputRef.current?.click();
                  }}
                >
                  <div className="dv-picker-item-title">
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
                      <polyline points="17 8 12 3 7 8"></polyline>
                      <line x1="12" y1="3" x2="12" y2="15"></line>
                    </svg>
                    {t('diff.loadLocalFile')}
                  </div>
                  <div className="dv-picker-item-meta">{t('diff.localFileHint')}</div>
                </div>

                {filteredCandidates.length === 0 ? (
                  <div style={{ padding: 24, textAlign: 'center', color: colors.textDim, fontSize: 12, fontWeight: 600 }}>
                    {t(candidates.length === 0 ? 'diff.noNotes' : 'diff.noMatches')}
                  </div>
                ) : (
                  filteredCandidates.map(n => {
                    const isCurrentOnOtherSide =
                      (pickerSide === 'left' && rightSrc.kind === 'note' && rightSrc.noteId === n.id) ||
                      (pickerSide === 'right' && leftSrc.kind === 'note' && leftSrc.noteId === n.id);
                    return (
                      <div
                        key={n.id}
                        className="dv-picker-item"
                        onClick={() => applyPick(pickerSide, { kind: 'note', noteId: n.id }, n.content)}
                      >
                        <div className="dv-picker-item-title">
                          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path>
                            <polyline points="14 2 14 8 20 8"></polyline>
                          </svg>
                          {n.title}
                          {isCurrentOnOtherSide && (
                            <span style={{
                              fontSize: 9, fontWeight: 800, color: colors.textDim,
                              padding: '1px 6px', borderRadius: 4,
                              background: theme === 'dark' ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.05)'
                            }}>
                              {t('diff.alreadyOtherSide')}
                            </span>
                          )}
                        </div>
                        <div className="dv-picker-item-meta">
                          {t('diff.noteMeta', { lines: n.content.split('\n').length, chars: n.content.length })}
                          {n.language ? ` · ${n.language}` : ''}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </div>
        )}
      </div>
      <input
        ref={localFileInputRef}
        type="file"
        accept=".json,.txt,.md,.js,.jsx,.ts,.tsx,.py,.java,.sql,.xml,.yaml,.yml,.log,.csv"
        style={{ display: 'none' }}
        onChange={handleLocalFilePicked}
      />
      {headerNotice && (
        <div className="dv-undo-toast" role="status">
          <span>{headerNotice}</span>
        </div>
      )}
      {undoApply && (
        <div className="dv-undo-toast" role="status">
          <span>{undoApply.message}</span>
          <button onClick={undoLastApply}>{t('diff.undo')}</button>
        </div>
      )}
    </div>
  );
}
