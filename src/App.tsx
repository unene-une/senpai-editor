import { useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo } from "react";
import "./App.css";
import Editor from "./components/Editor";
import Sidebar from "./components/Sidebar";
import StatusBar from "./components/StatusBar";
import { askDialog, messageDialog, saveDialog, openDialog } from './utils/dialog';
import { writeTextFile, readDir } from '@tauri-apps/plugin-fs';
import { openUrl } from '@tauri-apps/plugin-opener';
import { WebviewWindow } from '@tauri-apps/api/webviewWindow';
import { encodeForSave, SaveEncoding } from './utils/textEncoding';
import { writeFileAtomic, runExclusiveForPath } from './utils/fileSave';
import { defaultSettings, AppSettings, createSettingsBackup, parseSettingsBackup, sanitizeSettings } from './settings';

// Define FileItem type locally for now
interface FileItem {
  name: string;
  path: string;
  type: 'file' | 'folder';
  children?: FileItem[];
}

interface FolderItem {
  name: string;
  path: string;
  files: FileItem[];
}

// ファイルバッファの型定義（コンポーネント外に定義してレンダリングごとの再定義を回避）
// caret*/scroll* は既存バッファとの互換のため省略可能。無い場合は 0 として扱う
type FileBuffer = {
  content: string;
  encoding: string;
  isDirty: boolean;
  originalContent: string;
  caretStart?: number;
  caretEnd?: number;
  scrollTop?: number;
  scrollLeft?: number;
};

// saveBuffer の結果。unrepresentable はディスクに触る前に止めたことを表す
type SaveResult =
  | { ok: true }
  | { ok: false; reason: 'unrepresentable'; chars: string[]; total: number }
  | { ok: false; reason: 'io'; error: unknown };

const toSaveEncoding = (encoding: string): SaveEncoding =>
  encoding === 'Shift-JIS' ? 'Shift-JIS' : 'UTF-8';

const fileNameOf = (path: string) => path.split(/[\\/]/).pop() ?? path;

import { checkProofing, ProofingIssue } from "./utils/proofreader";
import { countPureChars } from "./utils/textStats";
import { scrollCaretIntoView } from "./utils/caret";
import { focusForIme } from "./utils/textarea";
import { validateFileName } from "./utils/fileName";
import ProofingPanel from "./components/ProofingPanel";
import SettingsModal from "./components/SettingsModal";
import NewProjectModal from "./components/NewProjectModal";
import SearchBar from "./components/SearchBar";
import { CustomDialog } from "./components/CustomDialog";
import { CheckCircle } from "lucide-react";
import Encoding from 'encoding-japanese';

interface ProjectConfig {
  parentDir: string;
  folderName: string;
  fileBaseName: string;
  fileCount: number;
  encoding: 'UTF-8' | 'Shift-JIS';
}

// 全角=2、半角=1 で文字幅を計算する
function getStringWidth(str: string): number {
  let width = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    // 半角: ASCII, 半角カナ (0xFF61-0xFF9F)
    if (code <= 0x7E || (code >= 0xFF61 && code <= 0xFF9F)) {
      width += 1;
    } else {
      width += 2;
    }
  }
  return width;
}

/**
 * 16進数カラーコードをRGBに変換
 */
function hexToRgb(hex: string) {
  const result = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
  return result ? {
    r: parseInt(result[1], 16),
    g: parseInt(result[2], 16),
    b: parseInt(result[3], 16)
  } : { r: 0, g: 0, b: 0 };
}

/**
 * 背景色に基づいて適切なコントラストのカラーを返す
 */
function getContrastColor(hex: string, strength: number = 0.3) {
  const rgb = hexToRgb(hex);
  // YIQ方式で明るさを判定 (0-255)
  const yiq = ((rgb.r * 299) + (rgb.g * 587) + (rgb.b * 114)) / 1000;
  // 暗い背景には白っぽく、明るい背景には黒っぽく
  if (yiq < 128) {
    return `rgba(255, 255, 255, ${strength})`;
  } else {
    return `rgba(0, 0, 0, ${strength})`;
  }
}

function App() {
  const [content, setContent] = useState("");
  // await をまたぐ保存処理から最新の本文を読むための参照（無題の「名前を付けて保存」で使う）
  const contentRef = useRef(content);
  contentRef.current = content;
  const [currentFilePath, setCurrentFilePath] = useState<string | null>(null);
  const [folders, setFolders] = useState<FolderItem[]>([]);
  const [settings, setSettings] = useState(defaultSettings);
  // 設定インポート後に Sidebar を強制的に再マウントし、localStorage の sidebarWidth を読み直させる
  const [sidebarKey, setSidebarKey] = useState(0);


  const [currentEncoding, setCurrentEncoding] = useState("UTF-8");
  const [showNewProjectModal, setShowNewProjectModal] = useState(false);
  // isDirty state を廃止し dirtyFileSet に一本化

  // textarea への参照（querySelectorでの都度探索を廃止し一本化）
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // 選択範囲（ステータスバーの選択文字数表示用）。選択が無ければ null
  const [selectionRange, setSelectionRange] = useState<{ start: number; end: number } | null>(null);

  // ファイルバッファ: ファイルパス -> { content, encoding, isDirty, originalContent }
  const fileBuffers = useRef<Map<string, FileBuffer>>(new Map());
  // 未保存ファイルセット（再描画のためにstateにも持つ）
  const [dirtyFileSet, setDirtyFileSet] = useState<Set<string>>(new Set());
  const dirtyFileSetRef = useRef<Set<string>>(new Set()); // onCloseRequested用
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showToast = (message: string, durationMs: number) => {
    if (toastTimerRef.current !== null) clearTimeout(toastTimerRef.current);
    setToastMessage(message);
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = null;
      setToastMessage(null);
    }, durationMs);
  };

  const markDirty = (path: string) => {
    dirtyFileSetRef.current = new Set(dirtyFileSetRef.current).add(path);
    setDirtyFileSet(prev => { const s = new Set(prev); s.add(path); return s; });
  };
  const unmarkDirty = (path: string) => {
    const next = new Set(dirtyFileSetRef.current); next.delete(path);
    dirtyFileSetRef.current = next;
    setDirtyFileSet(prev => { const s = new Set(prev); s.delete(path); return s; });
  };

  // Settings Persistence Logic (localStorage使用 - Tauriの権限に依存しない)
  useEffect(() => {
    try {
      const saved = localStorage.getItem('app-settings');
      if (saved) {
        const savedSettings = JSON.parse(saved);
        // 以前のバージョンで保存された壊れた値（0やNaNなど）も、ここで通すことで起動時に修復する
        setSettings(sanitizeSettings(savedSettings));

      }
    } catch (err) {
      console.error("[Settings] Failed to load settings:", err);
    }
  }, []);

  const saveSettingsToFile = (newSettings: AppSettings) => {
    try {
      localStorage.setItem('app-settings', JSON.stringify(newSettings));

    } catch (err) {
      console.error("[Settings] Failed to save settings:", err);
    }
  };

  // ウィンドウサイズの保存・復元
  useEffect(() => {
    const restoreWindowSize = async () => {
      try {
        const saved = localStorage.getItem('window-size');
        if (!saved) return;
        const parsed = JSON.parse(saved);
        // 保存値は論理px（unit: 'logical'）のものだけを信頼する。
        // 旧形式（unitが無い = 物理pxがそのまま入っている値）は
        // 表示スケール分だけ膨張した壊れた値なので、変換せず無視する。
        if (parsed.unit !== 'logical') return;
        const { width, height } = parsed;
        if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return;

        const { getCurrentWindow, currentMonitor } = await import('@tauri-apps/api/window');
        const { LogicalSize } = await import('@tauri-apps/api/dpi');

        const monitor = await currentMonitor();
        if (!monitor) return; // モニタ情報が取れない場合はデフォルトサイズのままにする（誤ったサイズを適用するより安全）

        // 画面の作業領域（タスクバーを除く）を超えるサイズにはしない。
        // これを怠るとWebView2が描画面を確保できずフリーズすることがある。
        const bounds = monitor.workArea.size.toLogical(monitor.scaleFactor);
        const w = Math.min(Math.max(width, 400), bounds.width);
        const h = Math.min(Math.max(height, 300), bounds.height);

        const win = getCurrentWindow();
        await win.setSize(new LogicalSize(w, h));
      } catch (err) {
        console.error("[Window] Failed to restore window size:", err);
      }
    };
    restoreWindowSize();
  }, []);

  useEffect(() => {
    let unlisten: any;
    let saveTimer: ReturnType<typeof setTimeout> | undefined;
    const setupResizeListener = async () => {
      try {
        const { getCurrentWindow } = await import('@tauri-apps/api/window');
        const win = getCurrentWindow();
        unlisten = await win.onResized(({ payload: size }) => {
          // onResized はドラッグ中に連続発火するため、保存はデバウンスしてIPCの連打を避ける
          if (saveTimer) clearTimeout(saveTimer);
          saveTimer = setTimeout(async () => {
            try {
              // size は物理px（PhysicalSize）。そのまま保存すると復元時に
              // LogicalSizeとして適用され、表示スケール分だけ膨張してしまうため
              // 論理pxに変換してから保存する。
              const factor = await win.scaleFactor();
              const logical = size.toLogical(factor);
              localStorage.setItem('window-size', JSON.stringify({
                width: Math.round(logical.width),
                height: Math.round(logical.height),
                unit: 'logical',
              }));
            } catch (err) {
              console.error("[Window] Failed to save window size:", err);
            }
          }, 300);
        });
      } catch (err) {
        console.error("[Window] Failed to setup resize listener:", err);
      }
    };
    setupResizeListener();
    return () => {
      if (saveTimer) clearTimeout(saveTimer);
      if (typeof unlisten === 'function') unlisten();
    };
  }, []);

  // onCloseRequested クロージャ内で参照できるように ref で持つ
  const currentFilePathRef = useRef<string | null>(null);
  useEffect(() => { currentFilePathRef.current = currentFilePath; }, [currentFilePath]);

  const currentEncodingRef = useRef<string>("UTF-8");
  useEffect(() => { currentEncodingRef.current = currentEncoding; }, [currentEncoding]);


  // UseEffect for Close Confirmation
  const isClosingRef = useRef(false);
  useEffect(() => {
    let unlisten: any;

    const setupListener = async () => {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      const win = getCurrentWindow();

      unlisten = await win.onCloseRequested((event) => {
        if (isClosingRef.current) return;

        // dirtyFileSetRef で全ダーティファイルを確認
        const dirtyPaths = Array.from(dirtyFileSetRef.current);

        if (dirtyPaths.length > 0) {
          event.preventDefault();
          const names = dirtyPaths.map(p => p.split(/[\\/]/).pop()).join('\n');
          const msg = dirtyPaths.length === 1
            ? '変更が保存されていません。終了しますか？'
            : `${dirtyPaths.length}件のファイルに未保存の変更があります:\n${names}\n\n終了しますか？`;
          askDialog(msg, {
            title: '警告',
            kind: 'warning',
            okLabel: 'はい',
            cancelLabel: 'いいえ'
          }).then(async (confirmed) => {
            if (confirmed) {
              isClosingRef.current = true;
              try {
                await win.destroy();
              } catch (e) {
                console.error("destroy() failed, falling back to close():", e);
                try { await win.close(); } catch (e2) { console.error(e2); }
              }
            }
          });
        }
      });
    };

    setupListener();
    return () => {
      if (typeof unlisten === 'function') unlisten();
    };
  }, []);

  // 外部変更検出: currentFilePath が変わるたびにウォッチャーをセットアップ
  // isAskingReloadRef は「読み込み〜ダイアログ表示〜応答待ち」の間ずっと立てておくガードで、
  // handleExternalChange の先頭で即座に true にし、抜けるルート全てを finally で戻す
  const isAskingReloadRef = useRef(false);
  // パスごとに「自アプリが最後に書き込んだ時刻」を記録し、直後の watch イベントを無視する。
  // グローバルな真偽値だと、あるファイルの保存中は他ファイルの本当の外部変更まで握りつぶしてしまう
  const recentlySavedRef = useRef<Map<string, number>>(new Map());
  const markSaved = (path: string) => {
    recentlySavedRef.current.set(path, Date.now());
  };
  const wasRecentlySaved = (path: string, withinMs = 2000) => {
    const savedAt = recentlySavedRef.current.get(path);
    return savedAt !== undefined && Date.now() - savedAt < withinMs;
  };
  // 「いいえ」で見送った外部変更の内容を記憶し（パス→正規化済み内容）、
  // 同じ内容について何度も再確認しないようにする
  const declinedExternalContentRef = useRef<Map<string, string>>(new Map());
  useEffect(() => {
    if (!currentFilePath) return;

    let unwatchFn: (() => void) | null = null;
    const watchedPath = currentFilePath;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;

    const setupWatch = async () => {
      try {
        const { watchImmediate } = await import('@tauri-apps/plugin-fs');
        unwatchFn = await watchImmediate(watchedPath, (_event) => {

          if (isAskingReloadRef.current || wasRecentlySaved(watchedPath)) return;
          // Windows は1回の保存で複数イベントを投げるのでまとめる
          if (debounceTimer !== null) clearTimeout(debounceTimer);
          debounceTimer = setTimeout(() => {
            debounceTimer = null;
            handleExternalChange(watchedPath);
          }, 500);
        }, { recursive: false });

      } catch (err) {
        console.error('[Watch] Failed to watch file:', err);
      }
    };

    const handleExternalChange = async (filePath: string) => {
      // 読み込み前にガードを立てる。debounce 後とはいえ、読み込み〜ダイアログ応答待ちの間に
      // 届いたイベントがすり抜けて何度もダイアログを出してしまわないようにするため
      if (isAskingReloadRef.current || wasRecentlySaved(filePath)) return;
      isAskingReloadRef.current = true;

      try {
        const { readFile } = await import('@tauri-apps/plugin-fs');
        const uint8Array = await readFile(filePath);
        const encoding = Encoding.detect(uint8Array);
        const decoded = Encoding.convert(uint8Array, {
          to: 'UNICODE',
          from: encoding || 'AUTO',
          type: 'string'
        });
        const normalized = (decoded as string).replace(/\r\n/g, '\n');

        const existingBuffer = fileBuffers.current.get(filePath);
        if (existingBuffer && (existingBuffer.content === normalized || existingBuffer.originalContent === normalized)) {
          // 前回保存時あるいは現在のエディタ内容と同一なら、自アプリの保存イベントの遅延か実質無変更とみなして無視する
          return;
        }

        if (declinedExternalContentRef.current.get(filePath) === normalized) {
          // 直前に「いいえ」で見送った内容と同じなら再度は尋ねない
          return;
        }

        const fileName = filePath.split(/[\\/]/).pop();
        // この関数は useEffect のクロージャ内にあるため、state の dirtyFileSet ではなく ref を見る
        const hasUnsavedChanges =
          dirtyFileSetRef.current.has(filePath) || existingBuffer?.isDirty === true;
        const confirmed = hasUnsavedChanges
          ? await askDialog(
            `ファイルが外部で変更されました:\n${fileName}\n\nエディタには未保存の変更があります。再読み込みすると未保存の変更は失われます。\n再読み込みしますか？`,
            { title: 'ファイル変更検出（未保存の変更あり）', kind: 'warning', okLabel: '破棄して再読み込み', cancelLabel: 'キャンセル' }
          )
          : await askDialog(
            `ファイルが外部で変更されました:\n${fileName}\n\n再読み込みしますか？`,
            { title: 'ファイル変更検出', kind: 'info', okLabel: 'はい', cancelLabel: 'いいえ' }
          );
        if (confirmed) {
          declinedExternalContentRef.current.delete(filePath);
          await readFileWithEncoding(filePath);
        } else {
          declinedExternalContentRef.current.set(filePath, normalized);
        }
      } catch (err) {
        console.error('[Watch] Failed to handle external change:', err);
        // 読み込めない(削除・リネームで消えた)ファイルなどもここに来るが、ダイアログは出さず終了する
      } finally {
        isAskingReloadRef.current = false;
      }
    };

    setupWatch();
    return () => {
      if (unwatchFn) unwatchFn();
      if (debounceTimer !== null) clearTimeout(debounceTimer);
    };
  }, [currentFilePath]);

  // オートセーブ機能(20分間隔)
  useEffect(() => {
    const intervalId = setInterval(async () => {
      const dirtyPaths = Array.from(dirtyFileSetRef.current);
      if (dirtyPaths.length === 0) return;

      let savedCount = 0;
      const skippedNames: string[] = [];
      const failedNames: string[] = [];
      for (const path of dirtyPaths) {
        const buf = fileBuffers.current.get(path);
        // 保存不要ならスキップ
        if (!buf || !buf.isDirty) continue;

        // 自動保存ではダイアログを出さない。保存できなかったファイルは dirty のまま残し、トーストで知らせる
        const result = await saveBuffer(path, buf.content, toSaveEncoding(buf.encoding));
        if (result.ok) {
          savedCount++;
        } else if (result.reason === 'unrepresentable') {
          skippedNames.push(fileNameOf(path));
        } else {
          console.error(`Auto-save failed for ${path}:`, result.error);
          failedNames.push(fileNameOf(path));
        }
      }

      const problems: string[] = [];
      if (skippedNames.length > 0) {
        problems.push(`Shift-JIS で保存できない文字があるため自動保存しませんでした: ${skippedNames.join(', ')}（Ctrl+S で保存方法を選べます）`);
      }
      if (failedNames.length > 0) {
        problems.push(`自動保存に失敗しました: ${failedNames.join(', ')}`);
      }
      if (problems.length > 0) {
        showToast(problems.join(' / '), 8000);
      } else if (savedCount > 0) {
        showToast('自動保存完了', 3000);
      }
    }, 20 * 60 * 1000);

    return () => clearInterval(intervalId);
  }, []);

  // Handle content change to set dirty + バッファ同期
  const handleContentChange = useCallback((newContent: string) => {
    setContent(newContent);
    contentRef.current = newContent;
    if (currentFilePathRef.current) {
      const path = currentFilePathRef.current;
      const existing = fileBuffers.current.get(path);
      const original = existing?.originalContent ?? '';
      const isChanged = newContent !== original;
      fileBuffers.current.set(path, {
        content: newContent,
        encoding: currentEncodingRef.current,
        isDirty: isChanged,
        originalContent: original,
      });
      if (isChanged) {
        markDirty(path);
      } else {
        unmarkDirty(path);
      }
    }
    // Refを使うので依存なし（意図的）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Context Menu State
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; text: string; type?: 'editor' | 'file'; targetFile?: FileItem } | null>(null);
  useEffect(() => {
    const handleClick = () => setContextMenu(null);
    document.addEventListener('click', handleClick);
    return () => document.removeEventListener('click', handleClick);
  }, []);

  // キーボードショートカット（handleSave/handleOpenFolderは後方定義なのでRefで参照）
  const handleSaveRef = useRef<(() => void) | null>(null);
  const handleOpenFolderRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const ctrl = e.ctrlKey || e.metaKey;
      if (!ctrl) return;
      switch (e.key) {
        case 'f':
          e.preventDefault();
          setShowSearch(true);
          break;
        case 's':
          e.preventDefault();
          handleSaveRef.current?.();
          break;
        case 'o':
          e.preventDefault();
          handleOpenFolderRef.current?.();
          break;
        case 'n':
          e.preventDefault();
          setShowNewProjectModal(true);
          break;
        case ',':
          e.preventDefault();
          setShowSettings(true);
          break;
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, []);

  // 本文にフォーカスを戻してよい状態（どこにもフォーカスが無く、モーダルやダイアログが開いていない）なら当て直す
  const restoreEditorFocusIfIdle = useCallback(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    const active = document.activeElement;
    const nothingFocused = !active || active === document.body;
    const overlayOpen = document.querySelector('.modal-overlay, .custom-dialog-overlay') !== null;
    if (nothingFocused && !overlayOpen) focusForIme(ta);
  }, []);

  // Alt+Tab などで戻ってきたとき、本文にフォーカスが残っていても IME が入力欄を見失っていることがある場合と、
  // 別アプリへ切り替えていた間に本文からフォーカスが完全に外れてしまっている場合の両方に対応して当て直す
  useEffect(() => {
    const handler = () => {
      const ta = textareaRef.current;
      if (ta && document.activeElement === ta) {
        requestAnimationFrame(() => focusForIme(ta));
      } else {
        requestAnimationFrame(restoreEditorFocusIfIdle);
      }
    };
    window.addEventListener('focus', handler);
    return () => window.removeEventListener('focus', handler);
  }, [restoreEditorFocusIfIdle]);

  // 選択範囲の追跡（ステータスバーの「選択: n字」表示用）。
  // selectionchange はマウス・キーボード・setSelectionRange のいずれによる
  // textarea の選択変更でも発火するため、このリスナー1つで全経路をカバーできる。
  useEffect(() => {
    let rafId: number | null = null;
    const handler = () => {
      if (rafId !== null) return; // 1フレームにつき1回に間引く
      rafId = requestAnimationFrame(() => {
        rafId = null;
        const ta = textareaRef.current;
        if (ta && document.activeElement === ta && ta.selectionStart !== ta.selectionEnd) {
          setSelectionRange({ start: ta.selectionStart, end: ta.selectionEnd });
        } else {
          setSelectionRange(null);
        }
      });
    };
    document.addEventListener('selectionchange', handler);
    return () => {
      document.removeEventListener('selectionchange', handler);
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, []);

  useEffect(() => {
    const root = document.documentElement;
    if (settings.theme === 'dark') {
      root.style.setProperty('--app-bg', '#2f2f2f');
      root.style.setProperty('--app-text', '#f6f6f6');
      root.style.setProperty('--content-bg', '#1a1a1a');
      root.style.setProperty('--sidebar-bg', '#252525');
      root.style.setProperty('--sidebar-border', '#444');
      root.style.setProperty('--statusbar-bg', '#333');
      root.style.setProperty('--statusbar-border', '#444');
      root.style.setProperty('--editor-bg', '#1a1a1a');
      root.style.setProperty('--editor-text', '#f0f0f0');
      root.style.setProperty('--ws-color', '#555');
      root.style.setProperty('--ws-newline-color', '#444');
      root.style.setProperty('--menu-hover', '#444');
      root.style.setProperty('--accent-color', '#3a8ee6');
    } else if (settings.theme === 'rainbow') {
      root.style.setProperty('--app-bg', 'transparent');
      root.style.setProperty('--app-text', '#fff');
      root.style.setProperty('--content-bg', 'rgba(255, 255, 255, 0.1)');
      root.style.setProperty('--sidebar-bg', 'rgba(0, 0, 0, 0.3)');
      root.style.setProperty('--sidebar-border', 'rgba(255, 255, 255, 0.3)');
      root.style.setProperty('--statusbar-bg', 'rgba(0, 0, 0, 0.4)');
      root.style.setProperty('--statusbar-border', 'rgba(255, 255, 255, 0.3)');
      root.style.setProperty('--editor-bg', 'transparent');
      root.style.setProperty('--editor-text', '#fff');
      root.style.setProperty('--ws-color', 'rgba(255, 255, 255, 0.5)');
      root.style.setProperty('--ws-newline-color', 'rgba(255, 255, 255, 0.5)');
      root.style.setProperty('--menu-hover', 'rgba(255, 255, 255, 0.2)');
      root.style.setProperty('--accent-color', 'rgba(255, 255, 255, 0.4)');
    } else if (settings.theme === 'custom') {
      const c = settings.customColors;
      root.style.setProperty('--app-bg', c.appBg);
      root.style.setProperty('--app-text', c.editorText);
      root.style.setProperty('--content-bg', c.contentBg);
      root.style.setProperty('--sidebar-bg', c.sidebarBg);
      root.style.setProperty('--statusbar-bg', c.statusbarBg);
      root.style.setProperty('--editor-bg', c.contentBg);
      root.style.setProperty('--editor-text', c.editorText);
      root.style.setProperty('--sidebar-border', 'rgba(0,0,0,0.1)');
      root.style.setProperty('--statusbar-border', 'rgba(0,0,0,0.1)');
      root.style.setProperty('--ws-color', getContrastColor(c.contentBg, 0.4));
      root.style.setProperty('--ws-newline-color', getContrastColor(c.contentBg, 0.6));
      root.style.setProperty('--accent-color', '#4a9eff');
    } else {
      root.style.removeProperty('--app-bg');
      root.style.removeProperty('--app-text');
      root.style.removeProperty('--content-bg');
      root.style.removeProperty('--sidebar-bg');
      root.style.removeProperty('--sidebar-border');
      root.style.removeProperty('--statusbar-bg');
      root.style.removeProperty('--statusbar-border');
      root.style.removeProperty('--editor-bg');
      root.style.removeProperty('--editor-text');
      root.style.removeProperty('--ws-color');
      root.style.removeProperty('--ws-newline-color');
      root.style.removeProperty('--menu-hover');
    }
  }, [settings.theme, settings.customColors]);

  // フォルダパスをlocalStorageに保存するヘルパー
  const saveFolderPaths = (updatedFolders: FolderItem[]) => {
    const paths = updatedFolders.map(f => f.path);
    localStorage.setItem('open-folders', JSON.stringify(paths));
  };

  // フォルダパスの比較用キー（Windows の \ と / の混在・末尾スラッシュ・大文字小文字の差を吸収）
  const normalizePathKey = (p: string) =>
    p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const isSameFolderPath = (a: string, b: string) =>
    normalizePathKey(a) === normalizePathKey(b);

  // フォルダを読み込む共通処理
  const loadFolderFromPath = async (folderPath: string): Promise<FolderItem | null> => {
    try {
      const folderName = folderPath.split(/[\\/]/).pop() || folderPath;
      const entries = await readDir(folderPath);
      const folderItems: FileItem[] = entries
        .filter(e => e.name)
        .map(e => ({
          name: e.name,
          path: `${folderPath}/${e.name}`,
          type: (e.isDirectory ? 'folder' : 'file') as 'file' | 'folder',
        }))
        .filter(e => e.type === 'file' && e.name.endsWith('.txt'))
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
      return { name: folderName, path: folderPath, files: folderItems };
    } catch {
      return null; // フォルダが見つからない場合はスキップ
    }
  };

  // 起動時にフォルダを復元
  useEffect(() => {
    const restoreFolders = async () => {
      try {
        const savedPaths = localStorage.getItem('open-folders');
        if (!savedPaths) return;
        const paths: string[] = JSON.parse(savedPaths);
        const loaded = await Promise.all(paths.map(loadFolderFromPath));
        const valid = loaded.filter((f): f is FolderItem => f !== null);
        if (valid.length > 0) setFolders(valid);
      } catch (err) {
        console.error("[Folder] Failed to restore folders:", err);
      }
    };
    restoreFolders();
  }, []);

  // File Operations
  const handleOpenFolder = async () => {
    try {
      const selected = await openDialog({
        directory: true,
        multiple: false,
      });
      if (selected && typeof selected === 'string') {
        const folder = await loadFolderFromPath(selected);
        if (!folder) return;
        setFolders(prev => {
          if (prev.some(f => f.path === selected)) return prev;
          const next = [...prev, folder];
          saveFolderPaths(next);
          return next;
        });
      }
    } catch (err) {
      console.error("Failed to open folder:", err);
    } finally {
      // ダイアログが閉じた後（選択・キャンセル・失敗のいずれでも）はフォーカスが宙に浮くので本文に戻す
      restoreEditorFocusIfIdle();
    }
  };
  useEffect(() => {
    handleOpenFolderRef.current = handleOpenFolder;
  });

  const handleRemoveFolder = (folderPath: string) => {
    setFolders(prev => {
      const next = prev.filter(f => f.path !== folderPath);
      saveFolderPaths(next);
      return next;
    });
  };

  // Improved read with encoding
  const readFileWithEncoding = async (path: string) => {
    try {
      const { readFile } = await import('@tauri-apps/plugin-fs');
      const uint8Array = await readFile(path);
      const encoding = Encoding.detect(uint8Array);
      const decoded = Encoding.convert(uint8Array, {
        to: 'UNICODE',
        from: encoding || 'AUTO',
        type: 'string'
      });
      const normalized = (decoded as string).replace(/\r\n/g, '\n');
      setContent(normalized);
      setCurrentEncoding(encoding === 'SJIS' ? 'Shift-JIS' : 'UTF-8');
      setCurrentFilePath(path);
      // 読み込み後はバッファに originalContent をセット（正規化済み）
      fileBuffers.current.set(path, {
        content: normalized,
        encoding: encoding === 'SJIS' ? 'Shift-JIS' : 'UTF-8',
        isDirty: false,
        originalContent: normalized,
        caretStart: 0,
        caretEnd: 0,
        scrollTop: 0,
        scrollLeft: 0,
      });
      unmarkDirty(path);
      // 新規に読み込んだ内容が基準になるので、これまでの「いいえ」の記憶は破棄する
      declinedExternalContentRef.current.delete(path);
    } catch (err) {
      console.error("Failed to read file with encoding:", err);
    }
  };

  const handleSelectFileWrapper = async (file: FileItem) => {
    if (file.type !== 'file') return;

    // 1. 現在ファイルの状態をバッファに保存（content/isDirty は handleContentChange が
    //    毎回更新済みなので再計算せず、既存バッファに caret/スクロール位置だけ足し込む）
    if (currentFilePathRef.current) {
      const path = currentFilePathRef.current;
      const existing = fileBuffers.current.get(path);
      const textarea = textareaRef.current;
      const caretFields = {
        caretStart: textarea?.selectionStart ?? 0,
        caretEnd: textarea?.selectionEnd ?? 0,
        scrollTop: textarea?.scrollTop ?? 0,
        scrollLeft: textarea?.scrollLeft ?? 0,
      };
      fileBuffers.current.set(path, existing
        ? { ...existing, ...caretFields }
        : {
          content,
          encoding: currentEncoding,
          isDirty: dirtyFileSet.has(path),
          originalContent: content,
          ...caretFields,
        });
    }

    // 2. 新ファイルがバッファにあれば従下保存済みの内容を復元
    const buffered = fileBuffers.current.get(file.path);
    if (buffered) {
      setContent(buffered.content);
      setCurrentFilePath(file.path);
      setCurrentEncoding(buffered.encoding);
      // isDirty stateはないので何もしない（dirtyFileSetに入っていれば殊画される）
    } else {
      // 3. バッファになければディスクから読み込ゅ
      await readFileWithEncoding(file.path);
    }
  };

  // ファイル切替後、DOM更新が確定してから（描画前に）カーソル位置とスクロール位置を復元する
  useLayoutEffect(() => {
    if (!currentFilePath) return;
    const textarea = textareaRef.current;
    if (!textarea) return;
    const buffer = fileBuffers.current.get(currentFilePath);
    if (!buffer) return;

    const caretStart = buffer.caretStart ?? 0;
    const caretEnd = buffer.caretEnd ?? 0;
    textarea.setSelectionRange(caretStart, caretEnd);
    textarea.scrollTop = buffer.scrollTop ?? 0;
    textarea.scrollLeft = buffer.scrollLeft ?? 0;
    // 復元直後のカーソルは通常コラプス（選択なし）だが、念のため一旦クリアしておく。
    // 実際に選択範囲だった場合は setSelectionRange により selectionchange イベントが
    // 発火し、上の useEffect が selectionRange を再設定する
    setSelectionRange(null);
    // サイドバークリックでフォーカスが失われているため、戻さないと次のクリックで選択範囲が上書きされる
    focusForIme(textarea);
  }, [currentFilePath]);

  /**
   * 自動保存・手動保存・名前を付けて保存で共通の書き込み処理。
   * 1. Shift-JIS で表せない文字があれば、ディスクに触らずに止める（H3）
   * 2. 同じフォルダの一時ファイルに書いてから rename で置き換える（H6）
   * 3. 書き終えた時点の最新のバッファと書いた内容を比べ、保存中に入力があれば dirty のまま残す（H5）
   * 同じパスへの保存は順番に実行する。
   * untitled は無題の本文を新しいパスに保存する場合（名前を付けて保存）。
   */
  const saveBuffer = async (
    path: string,
    text: string,
    encoding: SaveEncoding,
    untitled = false,
  ): Promise<SaveResult> => {
    const encoded = encodeForSave(text, encoding);
    if (!encoded.ok) {
      return { ok: false, reason: 'unrepresentable', chars: encoded.chars, total: encoded.total };
    }
    try {
      await runExclusiveForPath(path, async () => {
        // 自分の書き込みで外部変更の検出が発火しないよう、書く前・置き換える直前・後に記録する
        markSaved(path);
        await writeFileAtomic(path, encoded.bytes, () => markSaved(path));
        markSaved(path);
        declinedExternalContentRef.current.delete(path);

        if (untitled) {
          // 書いている間に別のファイルへ切り替えていたら、無題の本文を結び付けない
          if (currentFilePathRef.current !== null) return;
          const latest = contentRef.current;
          const stillDirty = latest !== text;
          fileBuffers.current.set(path, {
            content: latest, encoding, isDirty: stillDirty, originalContent: text,
          });
          // effect を待たずに ref も更新し、直後の入力がこのファイルのバッファに入るようにする
          currentFilePathRef.current = path;
          setCurrentFilePath(path);
          if (stillDirty) markDirty(path); else unmarkDirty(path);
        } else {
          const latest = fileBuffers.current.get(path);
          // 保存中にリネームなどでバッファが無くなっていたら作り直さない
          if (!latest) return;
          const stillDirty = latest.content !== text;
          fileBuffers.current.set(path, {
            ...latest, encoding, isDirty: stillDirty, originalContent: text,
          });
          if (stillDirty) markDirty(path); else unmarkDirty(path);
        }

        // 「UTF-8 で保存」を選んだ場合など、表示中のファイルの文字コードが変わったら合わせる。
        // ref も直接更新しないと、次の入力で handleContentChange が古い文字コードをバッファに戻してしまう
        if (currentFilePathRef.current === path && currentEncodingRef.current !== encoding) {
          currentEncodingRef.current = encoding;
          setCurrentEncoding(encoding);
        }
      });
      return { ok: true };
    } catch (error) {
      return { ok: false, reason: 'io', error };
    }
  };

  // 手動保存・名前を付けて保存：Shift-JIS で表せない文字があれば「UTF-8 で保存／キャンセル」を選ばせる
  const saveWithPrompt = async (path: string, encoding: SaveEncoding, untitled: boolean) => {
    const latestText = () => untitled
      ? contentRef.current
      : (fileBuffers.current.get(path)?.content ?? contentRef.current);

    let result = await saveBuffer(path, latestText(), encoding, untitled);
    if (!result.ok && result.reason === 'unrepresentable') {
      const more = result.total > result.chars.length
        ? `（ほか ${result.total - result.chars.length} 種類）`
        : '';
      const useUtf8 = await askDialog(
        `次の文字は Shift-JIS で保存できません:\n${result.chars.join(' ')}${more}\n\n` +
        `UTF-8 で保存すると、このファイルの文字コードは UTF-8 に変わります。\n` +
        `「キャンセル」を選ぶと保存しません。`,
        { title: '文字コードの警告', kind: 'warning', okLabel: 'UTF-8 で保存', cancelLabel: 'キャンセル' }
      );
      if (!useUtf8) return;
      if (untitled && currentFilePathRef.current !== null) return;
      result = await saveBuffer(path, latestText(), 'UTF-8', untitled);
    }
    if (!result.ok && result.reason === 'io') {
      console.error('Failed to save file:', result.error);
      await messageDialog(
        `保存に失敗しました:\n${result.error}\n\n保存先のファイルは書き換えていません。`,
        { title: 'エラー', kind: 'error' }
      );
    }
  };

  // Ctrl+S の連打でダイアログが重ならないようにする
  const isManualSavingRef = useRef(false);
  const handleSave = async () => {
    if (isManualSavingRef.current) return;
    isManualSavingRef.current = true;
    try {
      const path = currentFilePathRef.current;
      const encoding = toSaveEncoding(currentEncodingRef.current);
      if (path) {
        await saveWithPrompt(path, encoding, false);
      } else {
        const selected = await saveDialog({
          filters: [{ name: 'Text', extensions: ['txt'] }]
        });
        if (selected) await saveWithPrompt(selected, encoding, true);
      }
    } catch (err) {
      console.error('Failed to save file:', err);
      await messageDialog(`保存に失敗しました:\n${err}`, { title: 'エラー', kind: 'error' });
    } finally {
      isManualSavingRef.current = false;
      // Ctrl+S 実行後にフォーカスがどこにも無い状態になることがあるため、本文に戻す
      restoreEditorFocusIfIdle();
    }
  };
  useEffect(() => {
    handleSaveRef.current = handleSave;
  });

  const handleHelpClick = async () => {
    try {
      // Create a new window for the help manual.
      new WebviewWindow('help-manual', {
        url: '/help.html',
        title: 'Senpai Editor ヘルプマニュアル',
        width: 900,
        height: 700,
        resizable: true,
      });
      // window.open('help.html', '_blank'); fallback removed or kept?
    } catch (err) {
      console.error("Failed to open help:", err);
      try {
        window.open('/help.html', '_blank');
      } catch (err2) {
        console.error("Failed to open help fallback:", err2);
        await messageDialog(`ヘルプマニュアルを開けませんでした。\nエラー: ${err}`, { title: 'エラー', kind: 'error' });
      }
    }
  };

  const [showProofing, setShowProofing] = useState(false);
  const [proofingIssues, setProofingIssues] = useState<ProofingIssue[]>([]);
  const [showSettings, setShowSettings] = useState(false);
  const [showSearch, setShowSearch] = useState(false);

  const handleProofing = () => {
    const issues = checkProofing(content);
    setProofingIssues(issues);
    setShowProofing(true);
  };

  const handleJumpToLine = (lineNumber: number) => {
    const textarea = textareaRef.current;
    if (!textarea || lineNumber <= 0) return;

    // 対象行の先頭文字インデックスを計算
    const lines = textarea.value.split('\n');
    const targetLine = Math.min(lineNumber - 1, lines.length - 1);
    let charIndex = 0;
    for (let i = 0; i < targetLine; i++) {
      charIndex += lines[i].length + 1; // +1 for '\n'
    }

    // カーソルを該当行の先頭に移動
    focusForIme(textarea);
    textarea.setSelectionRange(charIndex, charIndex + (lines[targetLine]?.length ?? 0));

    // スクロール位置を実測して合わせる（縦書き・横書きどちらにも対応）
    scrollCaretIntoView(textarea, charIndex);
  };

  const handleSaveSettings = (newSettings: AppSettings) => {
    setSettings(newSettings);
    saveSettingsToFile(newSettings);
  };

  // 設定をJSONファイルに書き出す
  const handleExportSettings = async (settingsToExport: AppSettings) => {
    try {
      const path = await saveDialog({
        defaultPath: 'senpai-editor-settings.json',
        filters: [{ name: 'JSON', extensions: ['json'] }]
      });
      if (!path) return; // キャンセル

      const openFolders = folders.map(f => f.path);
      const savedWidth = parseInt(localStorage.getItem('sidebarWidth') || '', 10);
      const sidebarWidth = Number.isFinite(savedWidth) ? savedWidth : null;

      const backup = createSettingsBackup(settingsToExport, openFolders, sidebarWidth);
      await writeTextFile(path, JSON.stringify(backup, null, 2));
      await messageDialog('設定を書き出しました。', { title: '完了' });
    } catch (err) {
      console.error('[Settings] Failed to export settings:', err);
      await messageDialog(`設定の書き出しに失敗しました:\n${err}`, { title: 'エラー', kind: 'error' });
    }
  };

  // JSONファイルから設定を読み込み、検証・適用する
  const handleImportSettings = async (): Promise<AppSettings | null> => {
    try {
      const selected = await openDialog({
        multiple: false,
        directory: false,
        filters: [{ name: 'JSON', extensions: ['json'] }]
      });
      if (!selected || typeof selected !== 'string') return null; // キャンセル

      const { readFile } = await import('@tauri-apps/plugin-fs');
      const bytes = await readFile(selected);
      const text = new TextDecoder().decode(bytes);
      const parsed = parseSettingsBackup(text);

      // 設定を適用
      handleSaveSettings(parsed.settings);

      // フォルダをマージ（既に開いているものは除外し、見つからなかったものは数える）
      const newPaths = parsed.openFolders.filter(p => !folders.some(f => f.path === p));
      const loadedResults = await Promise.all(newPaths.map(loadFolderFromPath));
      const loaded = loadedResults.filter((f): f is FolderItem => f !== null);
      const skipped = loadedResults.length - loaded.length;

      const next = [...folders, ...loaded];
      saveFolderPaths(next);
      setFolders(next);

      // サイドバー幅を復元
      if (parsed.sidebarWidth !== null) {
        localStorage.setItem('sidebarWidth', String(parsed.sidebarWidth));
        setSidebarKey(k => k + 1);
      }

      await messageDialog(
        `設定を読み込みました。\nフォルダ: ${loaded.length}件復元${skipped > 0 ? `（見つからなかったフォルダ: ${skipped}件）` : ''}`,
        { title: '完了' }
      );

      return parsed.settings;
    } catch (err) {
      console.error('[Settings] Failed to import settings:', err);
      await messageDialog(`設定の読み込みに失敗しました:\n${err instanceof Error ? err.message : String(err)}`, { title: 'エラー', kind: 'error' });
      return null;
    }
  };

  const handleCreateProject = async (config: ProjectConfig) => {
    try {
      const { mkdir, writeFile } = await import('@tauri-apps/plugin-fs');
      const { join } = await import('@tauri-apps/api/path');
      const projectPath = await join(config.parentDir, config.folderName);

      const plannedNames = Array.from(
        { length: config.fileCount },
        (_, idx) => `${config.fileBaseName}${idx + 1}.txt`,
      );

      // 既存フォルダを指定された場合に既存の章ファイルを空で上書きしないよう、
      // 作成予定のファイル名との衝突を書き込み前にまとめて調べる（1つでもあれば何も作らない）
      let existingEntries: Awaited<ReturnType<typeof readDir>> | null = null;
      try {
        existingEntries = await readDir(projectPath);
      } catch {
        // フォルダがまだ存在しない場合は readDir が失敗するので、そのまま作成へ進む
      }
      if (existingEntries) {
        const existingLower = new Set(
          existingEntries.filter(e => e.name).map(e => e.name.toLowerCase()),
        );
        const conflicts = plannedNames.filter(name => existingLower.has(name.toLowerCase()));
        if (conflicts.length > 0) {
          await messageDialog(
            `次のファイルが既に存在するため、新規タイトルを作成できません:\n${conflicts.join(', ')}\n\n別のフォルダ名またはファイル名の基本名を指定してください。`,
            { title: '新規タイトル', kind: 'warning' },
          );
          return; // モーダルは閉じず、入力内容を保持したまま戻る
        }
      }

      await mkdir(projectPath, { recursive: true });

      const encoder = new TextEncoder();
      for (const fileName of plannedNames) {
        const filePath = await join(projectPath, fileName);

        try {
          const data = config.encoding === 'Shift-JIS'
            ? new Uint8Array(Encoding.convert(Encoding.stringToCode(""), { to: 'SJIS', from: 'UNICODE' }))
            : encoder.encode("");
          // createNew: 事前チェック後に同名ファイルができていても OS レベルで上書きしない
          await writeFile(filePath, data, { createNew: true });
        } catch (fileErr) {
          console.error(`Failed to create file ${fileName}:`, fileErr);
          const isExistsErr = /already exists|eexist|os error 80\b|os error 17\b/i.test(String(fileErr));
          throw new Error(
            isExistsErr
              ? `ファイル ${fileName} は既に存在するため、上書きせずに中止しました`
              : `ファイル ${fileName} の作成に失敗しました: ${fileErr}`,
          );
        }
      }

      setShowNewProjectModal(false);

      // 作成したフォルダをサイドバーに反映し、再起動後も残るよう保存する。
      // 既に開いているフォルダならエントリを差し替え（重複登録しない）、なければ追加する
      const existing = folders.find(f => isSameFolderPath(f.path, projectPath));
      const folder = await loadFolderFromPath(existing?.path ?? projectPath);
      if (folder) {
        setFolders(prev => {
          const existsIndex = prev.findIndex(f => isSameFolderPath(f.path, folder.path));
          const next = existsIndex >= 0
            ? prev.map((f, idx) => (idx === existsIndex ? folder : f))
            : [...prev, folder];
          saveFolderPaths(next);
          return next;
        });
      }

    } catch (err) {
      console.error("Failed to create project:", err);
      await messageDialog(`プロジェクトの作成に失敗しました。\n理由: ${err instanceof Error ? err.message : String(err)}`, { title: 'エラー', kind: 'error' });
    }
  };

  // リネーム用ダイアログの対象（開いているときだけ非null）。window.prompt は WebView2 で
  // 常に null を返すため、アプリ内蔵の CustomDialog で入力を受け取る
  const [renameTarget, setRenameTarget] = useState<FileItem | null>(null);

  const handleRenameFile = (file: FileItem) => {
    setRenameTarget(file);
    setContextMenu(null);
  };

  const performRename = async (file: FileItem, newName: string) => {
    if (!newName || newName === file.name) return;

    const err = validateFileName(newName);
    if (err) {
      await messageDialog(err, { title: '名前の変更', kind: 'warning' });
      return;
    }

    try {
      const { rename, readDir } = await import('@tauri-apps/plugin-fs');
      const { join, dirname } = await import('@tauri-apps/api/path');

      const parentDir = await dirname(file.path);
      const newPath = await join(parentDir, newName);

      // Windows の rename は同名の既存ファイルを黙って置き換えるため、実ファイルシステムで
      // 同じフォルダに同名のファイル／フォルダがないか確かめる（サイドバーは .txt しか持たないので使わない）。
      // NTFS は大文字小文字を区別しないので小文字にそろえて比べる。リネーム対象そのものは除くことで、
      // chapter1.txt → Chapter1.txt のような大文字小文字だけの変更は止めない。
      // exists() ではなく readDir() を使うのは、既存の fs:allow-read-dir（**）だけで動き、権限を増やさずに済むため
      const newNameLower = newName.toLowerCase();
      const entries = await readDir(parentDir);
      const conflict = entries.find(e =>
        e.name !== file.name && e.name.toLowerCase() === newNameLower
      );
      if (conflict) {
        await messageDialog(
          `「${conflict.name}」が同じフォルダに既にあるため、名前を変更できません。\n別の名前を指定してください。`,
          { title: '名前の変更', kind: 'warning' }
        );
        return;
      }

      // リネームは自アプリの変更なので、旧パス・新パスの両方で発生するwatchイベントを無視させる
      markSaved(file.path);
      markSaved(newPath);
      await rename(file.path, newPath);

      // Update folder list
      setFolders(prev => prev.map(folder => {
        if (file.path.startsWith(folder.path)) {
          return {
            ...folder,
            files: folder.files.map(f => f.path === file.path ? { ...f, name: newName, path: newPath } : f)
          };
        }
        return folder;
      }));

      // バッファを旧パスから新パスに移し替える
      const oldBuffer = fileBuffers.current.get(file.path);
      if (oldBuffer) {
        fileBuffers.current.set(newPath, oldBuffer);
        fileBuffers.current.delete(file.path);
      }
      // dirtyフラグも移し替える
      if (dirtyFileSetRef.current.has(file.path)) {
        unmarkDirty(file.path);
        markDirty(newPath);
      }

      // Update current file path if renamed
      if (currentFilePath === file.path) {
        setCurrentFilePath(newPath);
      }
    } catch (err) {
      console.error("Failed to rename file:", err);
      await messageDialog(`リネームに失敗しました: ${err}`, { title: 'エラー', kind: 'error' });
    }
  };

  // Context Menu Logic
  const handleContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    const selection = window.getSelection()?.toString();
    if (selection) {
      setContextMenu({ x: e.clientX, y: e.clientY, text: selection, type: 'editor' });
    }
  };

  const handleFileContextMenu = (e: React.MouseEvent, file: FileItem) => {
    e.preventDefault();
    setContextMenu({ x: e.clientX, y: e.clientY, text: file.name, type: 'file', targetFile: file });
  };

  // Page calculation logic
  // Calculate total logical lines based on countLineLength
  const calculateTotalLines = () => {
    const lines = content.split('\n');
    let totalLines = 0;
    lines.forEach(line => {
      // Empty line still counts as 1 line
      if (line.length === 0) {
        totalLines += 1;
      } else {
        totalLines += Math.ceil(getStringWidth(line) / (settings.countLineLength * 2));
      }
    });
    return totalLines;
  };

  const totalLinesCount = calculateTotalLines();
  const pageCount = totalLinesCount / (settings.countLinesPerPage * settings.columnsPerPage);

  // 改行・空白を除いた実文字数（なろう・pixiv・入稿の字数基準に合わせる）
  const pureCharCount = useMemo(() => countPureChars(content), [content]);
  // 選択範囲がある場合のみ、その範囲の実文字数を計算する
  const selectionCharCount = useMemo(
    () => selectionRange ? countPureChars(content.slice(selectionRange.start, selectionRange.end)) : null,
    [content, selectionRange]
  );

  return (
    <main className={`app-container ${settings.theme === 'rainbow' ? 'theme-rainbow' : ''}`}>
      <Sidebar
        key={sidebarKey}
        folders={folders}
        onSelect={handleSelectFileWrapper}
        onSettingsClick={() => setShowSettings(true)}
        onOpenFolder={handleOpenFolder}
        onNewProject={() => setShowNewProjectModal(true)}
        onRemoveFolder={handleRemoveFolder}
        onFileContextMenu={handleFileContextMenu}
        onHelpClick={handleHelpClick}
        currentFilePath={currentFilePath}
        dirtyFiles={dirtyFileSet}
      />
      <div className="content-area">
        <Editor
          textareaRef={textareaRef}
          content={content}
          onChange={handleContentChange}
          settings={{
            lineLength: settings.visualLineLength,
            fontSize: settings.fontSize,
            showWhitespace: settings.showWhitespace,
            verticalWriting: settings.verticalWriting
          }}
          onContextMenu={handleContextMenu}
        />

        {/* フローティングツールバー */}
        <div style={{ position: 'absolute', top: '10px', right: '10px', zIndex: 100, display: 'flex', gap: '10px' }}>
          <button onClick={handleProofing} style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
            <CheckCircle size={16} /> 校正
          </button>
          <button onClick={() => setShowSearch(v => !v)} style={{ display: 'flex', alignItems: 'center', gap: '5px' }} title="検索 (Ctrl+F)">
            検索
          </button>
          <button onClick={handleSave}>保存</button>
        </div>

        {showSearch && (
          <SearchBar
            textareaRef={textareaRef}
            content={content}
            onContentChange={handleContentChange}
            onClose={() => setShowSearch(false)}
          />
        )}

        <StatusBar
          charCount={pureCharCount}
          rawCharCount={content.length}
          selectionCount={selectionCharCount}
          lineCount={content.split('\n').length}
          pageCount={pageCount}
          encoding={currentEncoding}
        />
      </div>

      {toastMessage && (
        <div style={{
          position: 'fixed',
          bottom: '40px',
          right: '20px',
          background: 'var(--app-text, #333)',
          color: 'var(--app-bg, #fff)',
          padding: '8px 16px',
          borderRadius: '4px',
          boxShadow: '0 2px 8px rgba(0,0,0,0.2)',
          zIndex: 9999,
          animation: 'fadeIn 0.3s'
        }}>
          {toastMessage}
        </div>
      )}

      {showProofing && (
        <ProofingPanel
          issues={proofingIssues}
          onJump={handleJumpToLine}
          onClose={() => setShowProofing(false)}
        />
      )}

      {showSettings && (
        <SettingsModal
          settings={settings}
          onSave={handleSaveSettings}
          onClose={() => setShowSettings(false)}
          onExport={handleExportSettings}
          onImport={handleImportSettings}
        />
      )}

      {showNewProjectModal && (
        <NewProjectModal
          onSave={handleCreateProject}
          onClose={() => setShowNewProjectModal(false)}
        />
      )}

      {/* Context Menu ... */}
      {contextMenu && (
        <div style={{
          position: 'fixed',
          top: contextMenu.y,
          left: contextMenu.x,
          background: 'var(--content-bg, white)',
          color: 'var(--app-text)',
          border: '1px solid var(--sidebar-border, #ccc)',
          boxShadow: '0 2px 5px rgba(0,0,0,0.2)',
          zIndex: 1000,
          display: 'flex',
          flexDirection: 'column'
        }}>
          {contextMenu.type === 'file' ? (
            <>
              <button
                onClick={() => contextMenu.targetFile && handleRenameFile(contextMenu.targetFile)}
                style={{ padding: '8px 16px', border: 'none', background: 'none', cursor: 'pointer', textAlign: 'left' }}
              >
                名前の変更
              </button>
            </>
          ) : (
            <button
              onClick={async () => {
                await openUrl(`https://www.google.com/search?q=${encodeURIComponent(contextMenu.text)}`);
                setContextMenu(null);
              }}
              style={{ padding: '8px 16px', border: 'none', background: 'none', cursor: 'pointer', textAlign: 'left' }}
            >
              Google検索: "{contextMenu.text.substring(0, 20)}{contextMenu.text.length > 20 ? '...' : ''}"
            </button>
          )}
          <button
            onClick={() => setContextMenu(null)}
            style={{ padding: '8px 16px', border: 'none', background: 'none', cursor: 'pointer', textAlign: 'left', borderTop: '1px solid var(--sidebar-border, #eee)' }}
          >
            キャンセル
          </button>
        </div>
      )}

      <CustomDialog
        open={!!renameTarget}
        inputMode
        title="名前の変更"
        message="新しいファイル名を入力してください (拡張子 .txt を含む):"
        defaultValue={renameTarget?.name}
        onConfirm={(value) => {
          const target = renameTarget;
          setRenameTarget(null);
          if (target && value && value !== target.name) {
            performRename(target, value);
          }
        }}
        onCancel={() => setRenameTarget(null)}
      />
    </main>
  );
}

export default App;
