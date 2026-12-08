import React, { useState, useCallback, useRef, useEffect, useMemo } from 'react';
import { createPortal } from 'react-dom';
import CodeMirror from '@uiw/react-codemirror';
import { json } from '@codemirror/lang-json';
import { javascript } from '@codemirror/lang-javascript';
import { java } from '@codemirror/lang-java';
import { sql } from '@codemirror/lang-sql';
import { python } from '@codemirror/lang-python';
import { markdown } from '@codemirror/lang-markdown';
import { format as formatSql } from 'sql-formatter';
import { oneDark } from '@codemirror/theme-one-dark';
import { githubLight } from '@uiw/codemirror-theme-github';
import { EditorView, keymap, Decoration, DecorationSet } from '@codemirror/view';
import { placeholder as placeholderExt } from '@codemirror/view';
import { syntaxTree, codeFolding, foldGutter, foldKeymap } from '@codemirror/language';
import { linter, Diagnostic, lintGutter } from '@codemirror/lint';
import { Extension, StateEffect, StateField, RangeSetBuilder, Prec } from '@codemirror/state';
import { SupportedLanguage, detectLanguage, getSupportedLanguages, getLanguageDisplayName } from '../utils/languageDetector';
import { formatJsonText, compressJsonText, unescapeJsonText, escapeJsonText } from '../utils/jsonTools.mjs';
import { encodeBase64Utf8, decodeBase64Utf8, encodeUrlText, decodeUrlText, decodeJwtToken, convertTimestampText } from '../utils/devTransforms.mjs';
import DiffViewer from './DiffViewer';
import type { Note } from '../App';
import { useI18n } from '../i18n';

declare const chrome: any;

const Icons = {
  Clear: () => (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path></svg>
  ),
  Format: () => (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="16 18 22 12 16 6"></polyline><polyline points="8 6 2 12 8 18"></polyline></svg>
  ),
  Copy: () => (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>
  ),
  Wrap: () => (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="9 10 4 15 9 20"></polyline><path d="M20 4v7a4 4 0 0 1-4 4H4"></path></svg>
  ),
  Compare: () => (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><line x1="6" y1="3" x2="6" y2="15"></line><circle cx="18" cy="6" r="3"></circle><circle cx="6" cy="18" r="3"></circle><path d="M18 9a9 9 0 0 1-9 9"></path></svg>
  ),
  ChevronDown: () => (
    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="6 9 12 15 18 9"></polyline></svg>
  ),
  ChevronUp: () => (
    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="18 15 12 9 6 15"></polyline></svg>
  ),
  Alert: () => (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="#ef4444" stroke="none"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12" stroke="white" strokeWidth="2" strokeLinecap="round"></line><line x1="12" y1="16" x2="12.01" y2="16" stroke="white" strokeWidth="2" strokeLinecap="round"></line></svg>
  ),
  Close: () => (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
  ),
  CaseSensitive: () => (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><path d="m3 15 4-8 4 8"></path><path d="M4 13h6"></path><circle cx="18" cy="12" r="3"></circle><path d="M21 9v6"></path></svg>
  ),
  Regex: () => (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><circle cx="5" cy="12" r="2"></circle><path d="M12 12h9"></path><path d="M12 5v14"></path></svg>
  ),
  Search: () => (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><circle cx="11" cy="11" r="7"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line></svg>
  ),
  Compress: () => (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><polyline points="4 14 10 14 10 20"></polyline><polyline points="20 10 14 10 14 4"></polyline><line x1="14" y1="10" x2="21" y2="3"></line><line x1="3" y1="21" x2="10" y2="14"></line></svg>
  ),
  Wrench: () => (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"></path></svg>
  )
};

const addHighlights = StateEffect.define<{ from: number; to: number }[]>();
const clearHighlights = StateEffect.define<void>();

const searchHighlightField = StateField.define<DecorationSet>({
  create() {
    return Decoration.none;
  },
  update(highlights, tr) {
    highlights = highlights.map(tr.changes);
    for (const effect of tr.effects) {
      if (effect.is(addHighlights)) {
        const builder = new RangeSetBuilder<Decoration>();
        effect.value.forEach(({ from, to }) => {
          builder.add(from, to, Decoration.mark({ class: 'cm-search-highlight' }));
        });
        highlights = builder.finish();
      } else if (effect.is(clearHighlights)) {
        highlights = Decoration.none;
      }
    }
    return highlights;
  },
  provide: f => EditorView.decorations.from(f)
});

interface Props {
  value: string;
  onChange: (value: string) => void;
  isPopup?: boolean;
  isSticky?: boolean;
  theme?: 'dark' | 'light';
  fontSize?: number;
  language?: SupportedLanguage;
  onLanguageChange?: (lang: SupportedLanguage | 'auto') => void;
  autoDetectLanguage?: boolean;
  allNotes?: Note[];
  activeNoteId?: string | null;
  activeNoteTitle?: string;
  onSaveNote?: (noteId: string, content: string) => void;
  onCreateNote?: (title: string, content: string, language?: SupportedLanguage) => string;
  showAlert?: (o: any) => void;
}

export default function MultiLanguageEditor({
  value,
  onChange,
  isPopup = false,
  theme = 'dark',
  fontSize = 13,
  language,
  onLanguageChange,
  autoDetectLanguage = true,
  allNotes,
  activeNoteId,
  activeNoteTitle,
  onSaveNote,
  onCreateNote,
  showAlert
}: Props) {
  const { t } = useI18n();
  const [currentLanguage, setCurrentLanguage] = useState<SupportedLanguage>(language || 'plaintext');
  const [wrap, setWrap] = useState(true);
  const [showDiff, setShowDiff] = useState(false);
  const [diffRightNoteId, setDiffRightNoteId] = useState<string | null>(null);
  const [diffRightText, setDiffRightText] = useState<string | null>(null);
  const [errorCount, setErrorCount] = useState(0);
  const [firstErrorPos, setFirstErrorPos] = useState<number | null>(null);
  const [showSearch, setShowSearch] = useState(false);
  const [showReplace, setShowReplace] = useState(false);
  const [searchText, setSearchText] = useState('');
  const [replaceText, setReplaceText] = useState('');
  const [searchCaseSensitive, setSearchCaseSensitive] = useState(false);
  const [searchRegex, setSearchRegex] = useState(false);
  const [currentMatch, setCurrentMatch] = useState(0);
  const [totalMatches, setTotalMatches] = useState(0);
  const [showLanguageMenu, setShowLanguageMenu] = useState(false);
  const [showToolsMenu, setShowToolsMenu] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const languageMenuRef = useRef<HTMLDivElement>(null);
  const toolsMenuRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<any>(null);
  const showDiffRef = useRef(showDiff);
  showDiffRef.current = showDiff;
  const getEditorView = useCallback((): EditorView | null => editorRef.current?.view || null, []);

  // External trigger: app fires a `seecode:open-compare` event on load when ?compare=1
  // is present or when Header Compare / Sample Diff / Clipboard Compare is clicked.
  useEffect(() => {
    if (isPopup) return;
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ rightNoteId?: string; rightText?: string }>).detail;
      setDiffRightNoteId(detail?.rightNoteId ?? null);
      setDiffRightText(detail?.rightText ?? null);
      setShowDiff(true);
    };
    window.addEventListener('seecode:open-compare', handler);
    return () => window.removeEventListener('seecode:open-compare', handler);
  }, [isPopup]);

  useEffect(() => {
    if (language) {
      setCurrentLanguage(language);
    } else if (autoDetectLanguage) {
      setCurrentLanguage(value ? detectLanguage(value) : 'plaintext');
    }
  }, [value, autoDetectLanguage, language]);

  useEffect(() => {
    if (currentLanguage !== 'json') {
      setErrorCount(0);
      setFirstErrorPos(null);
    }
  }, [currentLanguage]);

  // IDEA Style JSON Linter
  const ideaJsonLinter = useMemo(() => linter(view => {
    let diagnostics: Diagnostic[] = [];
    if (currentLanguage !== 'json') return diagnostics;
    if (!view.state.doc.toString().trim()) {
      setErrorCount(0);
      setFirstErrorPos(null);
      return diagnostics;
    }

    syntaxTree(view.state).iterate({
      enter: (node) => {
        if (node.type.isError) {
          diagnostics.push({
            from: node.from,
            to: node.to,
            severity: "error",
            message: t('editor.jsonSyntaxError')
          });
        }
      }
    });

    // Update error count for UI
    setErrorCount(diagnostics.length);
    setFirstErrorPos(diagnostics.length > 0 ? diagnostics[0].from : null);
    return diagnostics;
  }), [currentLanguage, t]);

  // JSON code folding with a count-aware placeholder: shows array length or
  // object key-count on the collapsed line. This is a foldConfig override that
  // only customizes the placeholder — the fold gutter itself is shared across
  // all languages (see sharedFoldingExt) so markdown/js/etc. keep folding too.
  const jsonFoldingExt = useMemo<Extension[]>(() => {
    // @codemirror/lang-json folds the range *inside* the braces, so the opening
    // bracket sits at range.from - 1. Count top-level entries (commas + 1) with a
    // lightweight string-aware walker — avoids JSON.parse of a possibly-partial range.
    const summarize = (openChar: string, inner: string): string => {
      const isArray = openChar === '[';
      const isObject = openChar === '{';
      if (!isArray && !isObject) return '…';

      let depth = 0;
      let inString = false;
      let escaped = false;
      let count = 0;
      let sawContent = false;

      for (let i = 0; i < inner.length; i++) {
        const ch = inner[i];
        if (inString) {
          if (escaped) { escaped = false; }
          else if (ch === '\\') { escaped = true; }
          else if (ch === '"') { inString = false; }
          continue;
        }
        if (ch === '"') { inString = true; sawContent = true; continue; }
        if (ch === '{' || ch === '[') { depth++; sawContent = true; continue; }
        if (ch === '}' || ch === ']') { depth--; continue; }
        if (depth === 0) {
          if (ch === ',') { count++; }
          else if (!sawContent && ch.trim() !== '') { sawContent = true; }
        }
      }

      // entries = top-level separators + 1; empty container has 0
      const total = sawContent ? count + 1 : 0;
      if (isArray) return total === 1 ? '1 item' : `${total} items`;
      return total === 1 ? '1 key' : `${total} keys`;
    };

    return [
      codeFolding({
        preparePlaceholder: (state, range) => {
          const openChar = range.from > 0 ? state.doc.sliceString(range.from - 1, range.from) : '';
          return summarize(openChar, state.doc.sliceString(range.from, range.to));
        },
        placeholderDOM: (view, onclick, prepared) => {
          const el = document.createElement('span');
          el.className = 'cm-json-fold-placeholder';
          el.textContent = `⋯ ${prepared ?? '…'}`;
          el.title = 'Click to expand';
          el.onclick = onclick;
          return el;
        }
      })
    ];
  }, []);

  // Fold gutter + keymap shared by every language so all file types stay foldable.
  const sharedFoldingExt = useMemo<Extension[]>(() => [
    foldGutter({
      markerDOM: (open) => {
        const el = document.createElement('span');
        el.className = 'cm-json-fold-marker';
        // `open` is true when the region is expanded → down arrow; false when folded → right arrow
        el.textContent = open ? '▾' : '▸';
        return el;
      }
    }),
    keymap.of(foldKeymap)
  ], []);

  const getLanguageExt = (lang: SupportedLanguage) => {
    switch(lang) {
      case 'json': return [json(), ideaJsonLinter, lintGutter(), ...jsonFoldingExt];
      case 'javascript': return [javascript({ jsx: true, typescript: true })];
      case 'python': return [python()];
      case 'java': return [java()];
      case 'sql': return [sql()];
      case 'markdown': return [markdown()];
      default: return [];
    }
  };

  const handleCopy = () => {
    if (!navigator.clipboard) {
      showAlert?.({ type: 'error', message: t('editor.copyFailed'), presentation: 'toast' });
      return;
    }
    navigator.clipboard.writeText(value)
      .then(() => {
        showAlert?.({ type: 'success', message: t('editor.copied'), presentation: 'toast' });
      })
      .catch(() => {
        showAlert?.({ type: 'error', message: t('editor.copyFailed'), presentation: 'toast' });
      });
  };

  const handleClear = () => {
    if (!value) return;
    if (!showAlert) {
      onChange('');
      return;
    }
    showAlert({
      type: 'warning',
      title: t('editor.clearConfirmTitle'),
      message: t('editor.clearConfirmMessage'),
      confirmText: t('editor.clearConfirmAction'),
      cancelText: t('common.cancel'),
      onConfirm: () => {
        onChange('');
        showAlert({ type: 'info', presentation: 'toast', message: t('editor.cleared') });
      },
      onCancel: () => {}
    });
  };

  const handleFormat = useCallback(() => {
    if (currentLanguage === 'json') {
      try {
        onChange(formatJsonText(value));
      } catch {
        showAlert?.({ type: 'error', message: t('editor.invalidJson'), presentation: 'toast' });
      }
    } else if (currentLanguage === 'sql') {
      try {
        onChange(formatSql(value, { language: 'sql', tabWidth: 2, keywordCase: 'upper' }));
      } catch {
        showAlert?.({ type: 'error', message: t('editor.invalidSql'), presentation: 'toast' });
      }
    }
  }, [currentLanguage, value, onChange, showAlert, t]);

  const handleCompressJson = useCallback(() => {
    if (currentLanguage !== 'json') return;
    try {
      onChange(compressJsonText(value));
      showAlert?.({ type: 'success', message: t('editor.compressed'), presentation: 'toast' });
    } catch {
      showAlert?.({ type: 'error', message: t('editor.invalidJson'), presentation: 'toast' });
    }
  }, [currentLanguage, value, onChange, showAlert, t]);

  const applyTransform = useCallback((labelKey: any, fn: (input: string) => string) => {
    try {
      const next = fn(value);
      onChange(next);
      setShowToolsMenu(false);
      showAlert?.({ type: 'success', message: t('editor.transformApplied', { tool: t(labelKey) }), presentation: 'toast' });
    } catch {
      showAlert?.({ type: 'error', message: t('editor.transformFailed', { tool: t(labelKey) }), presentation: 'toast' });
    }
  }, [value, onChange, showAlert, t]);

  const handleDownloadCurrent = useCallback(() => {
    const extMap: Record<SupportedLanguage, string> = {
      plaintext: 'txt',
      json: 'json',
      javascript: 'js',
      python: 'py',
      java: 'java',
      sql: 'sql',
      markdown: 'md'
    };
    const ext = extMap[currentLanguage] || 'txt';
    const rawName = (activeNoteTitle || 'snippet').replace(/[\\/:*?"<>|]/g, '_');
    const filename = rawName.includes('.') ? rawName : `${rawName}.${ext}`;
    const blob = new Blob([value], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    setShowToolsMenu(false);
  }, [activeNoteTitle, currentLanguage, value]);

  const handleCompareWithClipboard = useCallback(async () => {
    setShowToolsMenu(false);
    try {
      const clip = await navigator.clipboard.readText();
      if (isPopup) {
        const pendingPayload = { text: clip, compare: true, createdAt: Date.now() };
        try {
          const url = (chrome as any).runtime.getURL('editor.html') +
            `?compare=1${activeNoteId ? `&activeId=${activeNoteId}` : ''}`;
          if (typeof chrome !== 'undefined' && chrome?.storage?.local) {
            chrome.storage.local.set({ seecode_pending_import: pendingPayload }, () => {
              chrome.tabs.create({ url });
              window.close();
            });
            return;
          }
          window.localStorage.setItem('seecode_pending_import', JSON.stringify(pendingPayload));
          (chrome as any).tabs.create({ url });
          window.close();
          return;
        } catch {}
      }
      setDiffRightNoteId(null);
      setDiffRightText(clip);
      setShowDiff(true);
    } catch {
      showAlert?.({ type: 'error', message: t('editor.compareClipboardFailed'), presentation: 'toast' });
    }
  }, [isPopup, activeNoteId, showAlert, t]);

  const canFormat = currentLanguage === 'json' || currentLanguage === 'sql';
  const formatRef = useRef(handleFormat);
  const compressRef = useRef(handleCompressJson);
  formatRef.current = handleFormat;
  compressRef.current = handleCompressJson;

  const closeSearch = useCallback(() => {
    setShowSearch(false);
    setShowReplace(false);
    const view = getEditorView();
    if (view) view.dispatch({ effects: clearHighlights.of() });
    setCurrentMatch(0);
    setTotalMatches(0);
  }, [getEditorView]);

  const performSearch = useCallback((searchTerm: string, caseSensitive: boolean, isRegex: boolean, direction: 'next' | 'prev' = 'next') => {
    const view = getEditorView();
    if (!view || !searchTerm.trim()) {
      if (view) view.dispatch({ effects: clearHighlights.of() });
      setCurrentMatch(0);
      setTotalMatches(0);
      return;
    }

    try {
      const flags = caseSensitive ? 'g' : 'gi';
      const pattern = isRegex ? searchTerm : searchTerm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(pattern, flags);
      const text = view.state.doc.toString();
      const matches: { from: number; to: number }[] = [];
      let match;

      while ((match = regex.exec(text)) !== null) {
        matches.push({ from: match.index, to: match.index + match[0].length });
        if (match[0].length === 0) regex.lastIndex++;
      }

      setTotalMatches(matches.length);
      if (matches.length === 0) {
        setCurrentMatch(0);
        view.dispatch({ effects: clearHighlights.of() });
        return;
      }

      view.dispatch({ effects: addHighlights.of(matches) });

      const currentPos = view.state.selection.main.head;
      let actualIndex = 0;
      if (direction === 'next') {
        const nextIdx = matches.findIndex(m => m.from > currentPos);
        actualIndex = nextIdx === -1 ? 0 : nextIdx;
      } else {
        const prevIdx = [...matches].reverse().findIndex(m => m.from < currentPos);
        actualIndex = prevIdx === -1 ? matches.length - 1 : matches.length - 1 - prevIdx;
      }

      const finalMatch = matches[actualIndex];
      setCurrentMatch(actualIndex + 1);
      view.dispatch({
        selection: { anchor: finalMatch.from, head: finalMatch.to },
        effects: EditorView.scrollIntoView(finalMatch.from, { y: 'center' })
      });
    } catch {
      setCurrentMatch(0);
      setTotalMatches(0);
    }
  }, [getEditorView]);

  const handleReplaceAll = useCallback(() => {
    const view = getEditorView();
    if (!view || !searchText) return;
    try {
      const text = view.state.doc.toString();
      const flags = searchCaseSensitive ? 'g' : 'gi';
      const pattern = searchRegex ? searchText : searchText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(pattern, flags);
      const replaced = searchRegex
        ? text.replace(regex, replaceText)
        : text.replace(regex, () => replaceText);
      if (replaced !== text) {
        view.dispatch({ changes: { from: 0, to: text.length, insert: replaced } });
      }
      performSearch(searchText, searchCaseSensitive, searchRegex, 'next');
    } catch {
      showAlert?.({ type: 'error', message: t('editor.invalidSearch') });
    }
  }, [getEditorView, searchText, searchCaseSensitive, searchRegex, replaceText, performSearch, showAlert, t]);

  const searchKeyBindings = useMemo(
    () =>
      Prec.highest(
        keymap.of([
          { key: 'Mod-f', run: () => { setShowSearch(true); return true; } },
          { key: 'Mod-r', run: () => { setShowSearch(true); setShowReplace(true); return true; } },
          { key: 'Mod-j', run: () => { formatRef.current(); return true; } },
          { key: 'Mod-k', run: () => { compressRef.current(); return true; } },
          { key: 'Escape', run: () => { if (showSearch) { closeSearch(); return true; } return false; } }
        ])
      ),
    [showSearch, closeSearch]
  );

  useEffect(() => {
    if (!showSearch) return;
    performSearch(searchText, searchCaseSensitive, searchRegex, 'next');
  }, [showSearch, searchText, searchCaseSensitive, searchRegex, performSearch]);

  useEffect(() => {
    const onGlobalKeydown = (e: KeyboardEvent) => {
      if (showDiffRef.current) return;
      if (!(e.ctrlKey || e.metaKey)) return;
      const key = e.key.toLowerCase();
      if (key !== 'f' && key !== 'r' && key !== 'j' && key !== 'k') return;

      const root = containerRef.current;
      if (!root) return;
      const target = e.target as Node | null;
      const active = document.activeElement;
      const inEditor = (target && root.contains(target)) || (active && root.contains(active));
      if (!inEditor) return;

      e.preventDefault();
      if (key === 'f') {
        setShowSearch(true);
      } else if (key === 'r') {
        setShowSearch(true);
        setShowReplace(true);
      } else if (key === 'j') {
        formatRef.current();
      } else if (key === 'k') {
        compressRef.current();
      }
    };

    window.addEventListener('keydown', onGlobalKeydown, true);
    return () => window.removeEventListener('keydown', onGlobalKeydown, true);
  }, []);

  useEffect(() => {
    if (!showLanguageMenu && !showToolsMenu) return;
    const handleOutsideClick = (e: MouseEvent) => {
      const target = e.target as Node;
      if (showLanguageMenu && languageMenuRef.current && !languageMenuRef.current.contains(target)) {
        setShowLanguageMenu(false);
      }
      if (showToolsMenu && toolsMenuRef.current && !toolsMenuRef.current.contains(target)) {
        setShowToolsMenu(false);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, [showLanguageMenu, showToolsMenu]);

  const btnStyle = {
    background: 'none',
    border: 'none',
    color: theme === 'dark' ? '#94a3b8' : '#64748b',
    cursor: 'pointer',
    padding: '6px',
    borderRadius: '6px',
    transition: 'all 0.2s',
    display: 'flex',
    alignItems: 'center'
  };

  const colors = theme === 'dark' ? {
    sbTrack: '#0f111a',
    sbThumb: '#334155',
    sbHover: '#475569',
    footerBg: '#090b10',
    footerBorder: 'rgba(255,255,255,0.03)',
    pillBg: 'rgba(255,255,255,0.03)',
    pillHover: 'rgba(59, 130, 246, 0.12)',
    textDim: '#64748b',
    textActive: '#60a5fa'
  } : {
    sbTrack: '#f8fafc',
    sbThumb: '#cbd5e1',
    sbHover: '#94a3b8',
    footerBg: '#f8fafc',
    footerBorder: '#f1f5f9',
    pillBg: 'rgba(0,0,0,0.03)',
    pillHover: 'rgba(59, 130, 246, 0.08)',
    textDim: '#64748b',
    textActive: '#3b82f6'
  };

  return (
    <div ref={containerRef} style={{ height: '100%', display: 'flex', flexDirection: 'column', position: 'relative', background: theme === 'dark' ? '#0f111a' : '#fff', overflow: 'hidden' }}>
      <style>{`
        .editor-glass-pill { opacity: 0.88; transform: translateY(0); transition: all 0.2s cubic-bezier(0.4, 0, 0.2, 1); }
        .editor-glass-pill:hover, .editor-glass-pill:focus-within { opacity: 1; transform: translateY(-1px); }
        .ed-btn:hover { background: rgba(59, 130, 246, 0.15); color: #60a5fa !important; }
        .ed-btn-danger:hover { background: rgba(239, 68, 68, 0.1); color: #ef4444 !important; }
        .tools-menu {
          position: absolute;
          top: calc(100% + 6px);
          right: 0;
          width: 196px;
          max-height: min(320px, calc(100vh - 110px));
          overflow: auto;
          border-radius: 10px;
          border: 1px solid ${theme === 'dark' ? 'rgba(148, 163, 184, 0.22)' : '#dbe5f3'};
          background: ${theme === 'dark' ? 'rgba(15, 23, 42, 0.97)' : 'rgba(255, 255, 255, 0.98)'};
          backdrop-filter: blur(18px);
          box-shadow: ${theme === 'dark' ? '0 14px 30px rgba(2, 6, 23, 0.45)' : '0 12px 24px rgba(15, 23, 42, 0.14)'};
          padding: 5px;
          z-index: 250;
        }
        .tools-menu-item {
          width: 100%;
          border: none;
          background: transparent;
          color: ${theme === 'dark' ? '#cbd5e1' : '#334155'};
          border-radius: 6px;
          padding: 6px 10px;
          font-size: 11px;
          font-weight: 600;
          text-align: left;
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: space-between;
          transition: all 0.12s;
        }
        .tools-menu-item:hover {
          background: ${theme === 'dark' ? 'rgba(59, 130, 246, 0.2)' : 'rgba(59, 130, 246, 0.1)'};
          color: ${theme === 'dark' ? '#dbeafe' : '#1d4ed8'};
        }
        .tools-menu-divider {
          height: 1px;
          background: ${theme === 'dark' ? 'rgba(255,255,255,0.06)' : '#f1f5f9'};
          margin: 4px 6px;
        }
        
        .cm-editor { outline: none !important; height: 100% !important; }
        .cm-scroller { overflow: auto !important; height: 100% !important; }
        .cm-scroller::-webkit-scrollbar { width: 6px; }
        .cm-scroller::-webkit-scrollbar-track { background: ${colors.sbTrack}; }
        .cm-scroller::-webkit-scrollbar-thumb { background: ${colors.sbThumb}; border-radius: 10px; }
        .cm-scroller::-webkit-scrollbar-thumb:hover { background: ${colors.sbHover}; }

        .error-badge {
          background: rgba(239, 68, 68, 0.12);
          border: 1px solid rgba(239, 68, 68, 0.32);
          color: #ef4444;
          padding: 2px 8px;
          border-radius: 5px;
          font-size: 10px;
          font-weight: 700;
          display: inline-flex;
          align-items: center;
          gap: 5px;
          cursor: pointer;
          transition: background 0.15s;
        }
        .error-badge:hover {
          background: rgba(239, 68, 68, 0.2);
        }

        @keyframes fadeIn { from { opacity: 0; transform: scale(0.95); } to { opacity: 1; transform: scale(1); } }

        .footer-lang-group {
          display: flex;
          align-items: center;
          gap: 8px;
          position: relative;
          min-width: 138px;
          justify-content: flex-end;
        }

        .footer-lang-trigger {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          min-width: 138px;
          padding: 5px 10px;
          border-radius: 8px;
          background: transparent;
          transition: all 0.2s cubic-bezier(0.4, 0, 0.2, 1);
          border: 1px solid transparent;
          box-shadow: none;
          color: inherit;
          cursor: pointer;
          outline: none;
        }
        .footer-lang-trigger:hover { 
          background: ${theme === 'dark'
            ? 'rgba(37, 99, 235, 0.18)'
            : 'rgba(59, 130, 246, 0.08)'};
          border-color: ${theme === 'dark' ? 'rgba(96, 165, 250, 0.4)' : 'rgba(59, 130, 246, 0.3)'};
          box-shadow: ${theme === 'dark' ? '0 6px 14px rgba(37, 99, 235, 0.16)' : '0 4px 10px rgba(59, 130, 246, 0.12)'};
        }
        .footer-lang-trigger.active {
          background: ${theme === 'dark' ? 'rgba(37, 99, 235, 0.2)' : 'rgba(59, 130, 246, 0.1)'};
          border-color: ${theme === 'dark' ? 'rgba(96, 165, 250, 0.5)' : 'rgba(59, 130, 246, 0.4)'};
          box-shadow: 0 0 0 2px ${theme === 'dark' ? 'rgba(59, 130, 246, 0.15)' : 'rgba(59, 130, 246, 0.16)'};
        }
        .footer-lang-group:hover .lang-label { color: ${colors.textActive}; }
        .footer-lang-group:hover .chevron-icon { color: ${colors.textActive}; transform: translateY(1px); }

        .lang-menu {
          position: absolute;
          right: 0;
          bottom: calc(100% + 8px);
          min-width: 170px;
          max-height: min(220px, calc(100vh - 100px));
          overflow: auto;
          border-radius: 10px;
          border: 1px solid ${theme === 'dark' ? 'rgba(148, 163, 184, 0.26)' : '#dbe5f3'};
          background: ${theme === 'dark' ? 'rgba(15, 23, 42, 0.97)' : 'rgba(255, 255, 255, 0.98)'};
          backdrop-filter: blur(18px);
          box-shadow: ${theme === 'dark' ? '0 14px 30px rgba(2, 6, 23, 0.42)' : '0 12px 24px rgba(15, 23, 42, 0.15)'};
          padding: 6px;
          z-index: 220;
        }

        .lang-menu-item {
          width: 100%;
          height: 30px;
          border: none;
          outline: none;
          background: transparent;
          color: ${theme === 'dark' ? '#cbd5e1' : '#334155'};
          border-radius: 7px;
          text-align: left;
          font-size: 12px;
          font-weight: 600;
          padding: 0 10px;
          cursor: pointer;
          transition: all 0.15s;
        }

        .lang-menu-item:hover {
          background: ${theme === 'dark' ? 'rgba(59, 130, 246, 0.2)' : 'rgba(59, 130, 246, 0.12)'};
          color: ${theme === 'dark' ? '#dbeafe' : '#1d4ed8'};
        }

        .lang-menu-item.active {
          background: ${theme === 'dark' ? 'rgba(37, 99, 235, 0.32)' : 'rgba(37, 99, 235, 0.15)'};
          color: ${theme === 'dark' ? '#dbeafe' : '#1d4ed8'};
          font-weight: 700;
        }

        .lang-menu::-webkit-scrollbar { width: 6px; }
        .lang-menu::-webkit-scrollbar-thumb {
          background: ${theme === 'dark' ? 'rgba(148, 163, 184, 0.4)' : 'rgba(148, 163, 184, 0.6)'};
          border-radius: 8px;
        }

        .lang-label {
          font-size: 10px;
          font-weight: 700;
          letter-spacing: 0.02em;
          color: ${colors.textDim};
          transition: all 0.2s;
          white-space: nowrap;
        }

        .chevron-icon {
          color: ${colors.textDim};
          opacity: 0.6;
          transition: all 0.2s;
          display: flex;
          align-items: center;
          flex-shrink: 0;
        }

        .footer-lang-select { display: none; }

        .plex-search-panel {
          position: relative;
          z-index: 20;
          margin: 6px 12px 0 12px;
          background: transparent;
          border: none;
          box-shadow: none;
          padding: 0;
          display: flex;
          flex-direction: column;
          gap: 5px;
        }

        .plex-search-row {
          display: flex;
          align-items: center;
          gap: 6px;
        }

        .plex-search-input-wrap {
          flex: 1;
          height: 34px;
          display: flex;
          align-items: center;
          border-radius: 7px;
          border: 1px solid ${theme === 'dark' ? 'rgba(148, 163, 184, 0.3)' : '#dbe3ef'};
          background: ${theme === 'dark' ? 'rgba(15, 23, 42, 0.78)' : '#ffffff'};
          padding: 0 9px;
        }

        .plex-search-input-wrap:focus-within {
          border-color: ${theme === 'dark' ? 'rgba(96, 165, 250, 0.7)' : '#73a2e8'};
          box-shadow: 0 0 0 2px ${theme === 'dark' ? 'rgba(96, 165, 250, 0.18)' : 'rgba(115, 162, 232, 0.2)'};
        }

        .plex-search-input {
          flex: 1;
          border: none;
          outline: none;
          background: transparent;
          color: ${theme === 'dark' ? '#e2e8f0' : '#334155'};
          font-size: 13px;
          min-width: 0;
        }

        .plex-search-input::placeholder {
          color: ${theme === 'dark' ? '#7f8ba1' : '#9aa9bf'};
          font-weight: 600;
        }

        .plex-search-count {
          font-size: 11px;
          font-weight: 600;
          color: ${theme === 'dark' ? '#94a3b8' : '#64748b'};
          margin: 0 7px 0 5px;
        }

        .plex-tool-btn {
          width: 34px;
          height: 34px;
          display: flex;
          align-items: center;
          justify-content: center;
          border: 1px solid ${theme === 'dark' ? 'rgba(148, 163, 184, 0.28)' : '#dbe3ef'};
          border-radius: 7px;
          cursor: pointer;
          color: ${theme === 'dark' ? '#9fb0c8' : '#64748b'};
          background: ${theme === 'dark' ? 'rgba(15, 23, 42, 0.72)' : '#ffffff'};
          transition: all 0.15s;
        }

        .plex-tool-btn.ghost {
          width: 26px;
          height: 26px;
          border: none;
          border-radius: 6px;
          background: transparent;
          color: ${theme === 'dark' ? '#8ea0bb' : '#71839d'};
        }

        .plex-tool-btn.ghost:hover {
          border: none;
          background: ${theme === 'dark' ? 'rgba(59, 130, 246, 0.18)' : '#f3f7ff'};
          color: ${theme === 'dark' ? '#93c5fd' : '#3b82f6'};
        }

        .plex-tool-btn:hover {
          border-color: ${theme === 'dark' ? 'rgba(148, 163, 184, 0.45)' : '#c3d0e4'};
          color: ${theme === 'dark' ? '#e2e8f0' : '#334155'};
          background: ${theme === 'dark' ? 'rgba(30, 41, 59, 0.72)' : '#f8fbff'};
        }

        .plex-tool-btn.active {
          color: ${theme === 'dark' ? '#bfdbfe' : '#1d4ed8'};
          background: ${theme === 'dark' ? 'rgba(37, 99, 235, 0.25)' : '#f4f8ff'};
          border-color: ${theme === 'dark' ? 'rgba(96, 165, 250, 0.6)' : '#b7cdf7'};
        }

        .plex-action-btn {
          height: 34px;
          border: 1px solid ${theme === 'dark' ? 'rgba(148, 163, 184, 0.28)' : '#dbe3ef'};
          border-radius: 7px;
          background: ${theme === 'dark' ? 'rgba(15, 23, 42, 0.72)' : '#ffffff'};
          color: ${theme === 'dark' ? '#cbd5e1' : '#475569'};
          font-size: 12px;
          font-weight: 700;
          padding: 0 12px;
          cursor: pointer;
          transition: all 0.15s;
          white-space: nowrap;
        }

        .plex-action-btn:hover {
          border-color: ${theme === 'dark' ? 'rgba(96, 165, 250, 0.65)' : '#73a2e8'};
          color: ${theme === 'dark' ? '#bfdbfe' : '#1d4ed8'};
          background: ${theme === 'dark' ? 'rgba(30, 41, 59, 0.72)' : '#f8fbff'};
        }

        .plex-action-btn.primary {
          border-color: ${theme === 'dark' ? 'rgba(96, 165, 250, 0.55)' : '#2d5fc6'};
          background: ${theme === 'dark' ? 'linear-gradient(180deg, #2563eb 0%, #1d4ed8 100%)' : '#3b73d9'};
          color: #ffffff;
          min-width: 104px;
          justify-content: center;
        }

        .plex-action-btn.primary:hover {
          border-color: ${theme === 'dark' ? 'rgba(147, 197, 253, 0.7)' : '#2854af'};
          background: ${theme === 'dark' ? 'linear-gradient(180deg, #3b82f6 0%, #2563eb 100%)' : '#3469c8'};
          color: #ffffff;
        }

        .cm-search-highlight {
          background: rgba(250, 204, 21, 0.22) !important;
          border-bottom: 2px solid #facc15;
        }

        .cm-json-fold-placeholder {
          margin: 0 4px;
          padding: 0 8px;
          border-radius: 5px;
          font-size: 0.85em;
          font-weight: 700;
          letter-spacing: 0.02em;
          cursor: pointer;
          user-select: none;
          color: ${theme === 'dark' ? '#93c5fd' : '#2563eb'};
          background: ${theme === 'dark' ? 'rgba(59, 130, 246, 0.16)' : 'rgba(59, 130, 246, 0.1)'};
          border: 1px solid ${theme === 'dark' ? 'rgba(96, 165, 250, 0.35)' : 'rgba(59, 130, 246, 0.25)'};
          transition: all 0.15s;
        }
        .cm-json-fold-placeholder:hover {
          background: ${theme === 'dark' ? 'rgba(59, 130, 246, 0.28)' : 'rgba(59, 130, 246, 0.18)'};
          border-color: ${theme === 'dark' ? 'rgba(147, 197, 253, 0.6)' : 'rgba(59, 130, 246, 0.45)'};
        }

        .cm-json-fold-marker {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          width: 100%;
          font-size: 15px;
          line-height: 1;
          cursor: pointer;
          color: ${theme === 'dark' ? '#64748b' : '#94a3b8'};
          transition: color 0.15s, transform 0.15s;
        }
        .cm-json-fold-marker:hover {
          color: ${theme === 'dark' ? '#93c5fd' : '#2563eb'};
          transform: scale(1.15);
        }

        .plex-find-icon {
          color: ${theme === 'dark' ? '#8ea0bb' : '#71839d'};
          display: flex;
          align-items: center;
          justify-content: center;
          margin-right: 7px;
          flex-shrink: 0;
        }

      `}</style>
      
      {!showSearch && (
        <div className="editor-glass-pill" style={{
          position: 'absolute', top: 8, right: 16, zIndex: 100, display: 'flex', alignItems: 'center', gap: 2, 
          background: theme === 'dark' ? 'rgba(15, 17, 26, 0.85)' : 'rgba(255, 255, 255, 0.92)',
          backdropFilter: 'blur(16px)', padding: '4px', borderRadius: '8px', 
          border: `1px solid ${theme === 'dark' ? 'rgba(255,255,255,0.08)' : 'rgba(15,23,42,0.08)'}`,
          boxShadow: theme === 'dark' ? '0 8px 28px rgba(0,0,0,0.3)' : '0 6px 20px rgba(15,23,42,0.08)'
        }}>
          {canFormat && (
            <button
              className="ed-btn"
              style={btnStyle}
              onClick={handleFormat}
              title={`${t('editor.format', { language: currentLanguage.toUpperCase() })} (Ctrl+J)`}
              aria-label={t('editor.format', { language: currentLanguage.toUpperCase() })}
            >
              <Icons.Format />
            </button>
          )}
          {currentLanguage === 'json' && (
            <button
              className="ed-btn"
              style={btnStyle}
              onClick={handleCompressJson}
              title={t('editor.compressJson')}
              aria-label={t('editor.compressJson')}
            >
              <Icons.Compress />
            </button>
          )}
          <div style={{ position: 'relative' }} ref={toolsMenuRef}>
            <button
              className="ed-btn"
              style={{ ...btnStyle, gap: 4, padding: '5px 7px', fontSize: 10, fontWeight: 700 }}
              onClick={() => setShowToolsMenu(v => !v)}
              title={t('editor.tools')}
              aria-label={t('editor.tools')}
            >
              <Icons.Wrench />
            </button>
            {showToolsMenu && (
              <div className="tools-menu">
                <button type="button" className="tools-menu-item" onClick={() => applyTransform('editor.sortJsonKeys', input => formatJsonText(input, { sortKeys: true }))}>
                  <span>{t('editor.sortJsonKeys')}</span>
                </button>
                <button type="button" className="tools-menu-item" onClick={() => applyTransform('editor.unescapeJson', unescapeJsonText)}>
                  <span>{t('editor.unescapeJson')}</span>
                </button>
                <button type="button" className="tools-menu-item" onClick={() => applyTransform('editor.escapeJson', escapeJsonText)}>
                  <span>{t('editor.escapeJson')}</span>
                </button>
                <div className="tools-menu-divider" />
                <button type="button" className="tools-menu-item" onClick={() => applyTransform('editor.base64Encode', encodeBase64Utf8)}>
                  <span>{t('editor.base64Encode')}</span>
                </button>
                <button type="button" className="tools-menu-item" onClick={() => applyTransform('editor.base64Decode', decodeBase64Utf8)}>
                  <span>{t('editor.base64Decode')}</span>
                </button>
                <button type="button" className="tools-menu-item" onClick={() => applyTransform('editor.urlEncode', encodeUrlText)}>
                  <span>{t('editor.urlEncode')}</span>
                </button>
                <button type="button" className="tools-menu-item" onClick={() => applyTransform('editor.urlDecode', decodeUrlText)}>
                  <span>{t('editor.urlDecode')}</span>
                </button>
                <div className="tools-menu-divider" />
                <button type="button" className="tools-menu-item" onClick={() => applyTransform('editor.decodeJwt', decodeJwtToken)}>
                  <span>{t('editor.decodeJwt')}</span>
                </button>
                <button type="button" className="tools-menu-item" onClick={() => applyTransform('editor.timestampToDate', convertTimestampText)}>
                  <span>{t('editor.timestampToDate')}</span>
                </button>
                <div className="tools-menu-divider" />
                <button type="button" className="tools-menu-item" onClick={handleCompareWithClipboard}>
                  <span>{t('header.compareClipboard')}</span>
                </button>
                <button type="button" className="tools-menu-item" onClick={handleDownloadCurrent}>
                  <span>{t('editor.downloadFile')}</span>
                </button>
              </div>
            )}
          </div>
          <button className="ed-btn" style={btnStyle} onClick={handleCopy} title={t('editor.copyAll')} aria-label={t('editor.copyAll')}><Icons.Copy /></button>
          <button className="ed-btn" style={btnStyle} onClick={() => setWrap(!wrap)} title={t('editor.toggleWrap')} aria-label={t('editor.toggleWrap')}><Icons.Wrap /></button>
          {allNotes && allNotes.length > 0 && (
            <button
              className="ed-btn"
              style={btnStyle}
              onClick={() => {
                if (isPopup) {
                  try {
                    const url = (chrome as any).runtime.getURL('editor.html') +
                      `?compare=1${activeNoteId ? `&activeId=${activeNoteId}` : ''}`;
                    (chrome as any).tabs.create({ url });
                    window.close();
                  } catch {
                    setDiffRightNoteId(null);
                    setDiffRightText(null);
                    setShowDiff(true);
                  }
                } else {
                  setDiffRightNoteId(null);
                  setDiffRightText(null);
                  setShowDiff(true);
                }
              }}
              title={t(isPopup ? 'editor.compareNewTab' : 'editor.compareFile')}
              aria-label={t(isPopup ? 'editor.compareNewTab' : 'editor.compareFile')}
            >
              <Icons.Compare />
            </button>
          )}
          <button className="ed-btn-danger" style={btnStyle} onClick={handleClear} title={t('editor.clearAll')} aria-label={t('editor.clearAll')}><Icons.Clear /></button>
        </div>
      )}

      {showSearch && (
        <div
          className="plex-search-panel"
          onClick={e => e.stopPropagation()}
          onKeyDown={e => {
            if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              closeSearch();
            }
          }}
        >
          <div className="plex-search-row">
            <div className="plex-search-input-wrap">
              <span className="plex-find-icon"><Icons.Search /></span>
              <input
                autoFocus
                className="plex-search-input"
                placeholder={t('editor.find')}
                value={searchText}
                onChange={e => setSearchText(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter') {
                    performSearch(searchText, searchCaseSensitive, searchRegex, e.shiftKey ? 'prev' : 'next');
                  }
                }}
              />
              <span className="plex-search-count">{totalMatches > 0 ? `${currentMatch}/${totalMatches}` : ''}</span>
              <button className="plex-tool-btn ghost" onClick={() => performSearch(searchText, searchCaseSensitive, searchRegex, 'prev')} title={t('editor.previous')}>
                <Icons.ChevronUp />
              </button>
              <button className="plex-tool-btn ghost" onClick={() => performSearch(searchText, searchCaseSensitive, searchRegex, 'next')} title={t('editor.next')}>
                <Icons.ChevronDown />
              </button>
            </div>
            <button className={`plex-tool-btn ${searchCaseSensitive ? 'active' : ''}`} onClick={() => setSearchCaseSensitive(!searchCaseSensitive)} title={t('editor.matchCase')}>
              <Icons.CaseSensitive />
            </button>
            <button className={`plex-tool-btn ${searchRegex ? 'active' : ''}`} onClick={() => setSearchRegex(!searchRegex)} title={t('editor.useRegex')}>
              <Icons.Regex />
            </button>
            <button className="plex-tool-btn ghost" onClick={closeSearch} title={t('common.close')}>
              <Icons.Close />
            </button>
          </div>

          {showReplace && (
            <div className="plex-search-row">
              <div className="plex-search-input-wrap">
                <span className="plex-find-icon"><Icons.Search /></span>
                <input
                  className="plex-search-input"
                  placeholder={t('editor.replace')}
                  value={replaceText}
                  onChange={e => setReplaceText(e.target.value)}
                />
              </div>
              <button className="plex-action-btn primary" onClick={handleReplaceAll}>{t('editor.replaceAll')}</button>
            </div>
          )}
        </div>
      )}

      <div style={{ flex: 1, overflow: 'hidden', minHeight: 0, display: 'flex', flexDirection: 'column' }}>
        <CodeMirror
          ref={editorRef}
          value={value}
          height="100%"
          onChange={onChange}
          theme={theme === 'dark' ? oneDark : githubLight}
          extensions={[
            ...getLanguageExt(currentLanguage),
            ...sharedFoldingExt,
            ...(wrap ? [EditorView.lineWrapping] : []),
            searchHighlightField as Extension,
            searchKeyBindings as Extension,
            placeholderExt('Start typing...'),
            EditorView.theme({
              '&': { fontSize: `${fontSize}px`, height: '100%', background: 'transparent' },
              '.cm-scroller': { overflow: 'auto' },
              '.cm-content': { padding: '16px 0' },
              '.cm-gutters': { background: 'transparent', border: 'none', color: '#334155' },
              '.cm-lineNumbers .cm-gutterElement': { padding: '0 1px 0 6px', minWidth: '0' },
              '.cm-foldGutter': { minWidth: 'auto' },
              '.cm-foldGutter .cm-gutterElement': { padding: '0 4px 0 0' },
              // Compact the lint gutter so JSON's line-number → fold-arrow gap matches
              // languages without a linter (e.g. markdown). Default lint gutter reserves ~1.4em.
              '.cm-gutter-lint': { width: 'auto', minWidth: '0' },
              '.cm-gutter-lint .cm-gutterElement': { padding: '0' },
              '.cm-gutter-lint .cm-lint-marker': { width: '0.9em', height: '0.9em' },
              '.cm-activeLine': { background: theme === 'dark' ? 'rgba(59, 130, 246, 0.05)' : 'rgba(59, 130, 246, 0.03)' },
              '.cm-selectionBackground': { background: theme === 'dark' ? '#1e3a8a !important' : 'rgba(37, 99, 235, 0.22) !important' },
              '.cm-lint-point': { background: 'rgba(239, 68, 68, 0.1)' }
            })
          ]}
          basicSetup={{ searchKeymap: false, foldGutter: false }}
          style={{ height: '100%', width: '100%' }}
        />
      </div>
      
      <div style={{ 
        height: 32, padding: '0 12px', fontSize: '10px', display: 'flex', alignItems: 'center', 
        justifyContent: 'space-between',
        borderTop: `1px solid ${colors.footerBorder}`,
        background: colors.footerBg,
        flexShrink: 0
      }}>
        <div>
          {errorCount > 0 && (
            <button
              type="button"
              className="error-badge"
              title={t('editor.jumpToError')}
              onClick={() => {
                const view = getEditorView();
                if (view && firstErrorPos !== null) {
                  view.dispatch({
                    selection: { anchor: firstErrorPos },
                    effects: EditorView.scrollIntoView(firstErrorPos, { y: 'center' })
                  });
                  view.focus();
                }
              }}
            >
              <Icons.Alert /> {errorCount} {t(errorCount === 1 ? 'editor.error' : 'editor.errors')}
            </button>
          )}
        </div>
        <div style={{ display: 'flex', gap: 14, alignItems: 'center' }}>
          <span style={{ fontSize: '9px', fontWeight: '700', color: colors.textDim, opacity: 0.85, letterSpacing: '0.04em' }}>
            {t('editor.characters', { count: (value ?? '').length.toLocaleString() })}
          </span>
          <div style={{ width: 1, height: 12, background: theme === 'dark' ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.06)' }} />
          <div className="footer-lang-group" ref={languageMenuRef}>
            <button
              type="button"
              className={`footer-lang-trigger ${showLanguageMenu ? 'active' : ''}`}
              onClick={() => setShowLanguageMenu(v => !v)}
            >
              <span className="lang-label">
              {language
                ? getLanguageDisplayName(currentLanguage)
                : (autoDetectLanguage
                  ? `${t('editor.auto')} · ${getLanguageDisplayName(currentLanguage)}`
                  : getLanguageDisplayName(currentLanguage))}
              </span>
              <span className="chevron-icon">
                <Icons.ChevronDown />
              </span>
            </button>
            {showLanguageMenu && (
              <div className="lang-menu">
                <button
                  type="button"
                  className={`lang-menu-item ${!language ? 'active' : ''}`}
                  onClick={() => {
                    onLanguageChange?.('auto');
                    setShowLanguageMenu(false);
                  }}
                >
                  {t('editor.autoDetect')}
                </button>
                {getSupportedLanguages().map(l => (
                  <button
                    key={l.value}
                    type="button"
                    className={`lang-menu-item ${language === l.value ? 'active' : ''}`}
                    onClick={() => {
                      onLanguageChange?.(l.value as SupportedLanguage);
                      setShowLanguageMenu(false);
                    }}
                  >
                    {l.label}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {showDiff && createPortal(
        <DiffViewer
          notes={allNotes || []}
          currentNote={allNotes?.find(n => n.id === activeNoteId) || null}
          initialRightNoteId={diffRightNoteId}
          initialRightText={diffRightText}
          theme={theme}
          fontSize={fontSize}
          onSaveNote={onSaveNote}
          onCreateNote={onCreateNote}
          onClose={() => {
            setShowDiff(false);
            setDiffRightNoteId(null);
            setDiffRightText(null);
          }}
        />,
        document.body
      )}
    </div>
  );
}
