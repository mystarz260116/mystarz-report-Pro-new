
import { DailyReport, Department } from '../types';
import { GOOGLE_SCRIPT_URL } from '../constants';

const STORAGE_KEY = 'dental_lab_reports';

/**
 * 日付文字列を YYYY-MM-DD 形式に標準化します
 */
export const standardizeDate = (d: any): string => {
  if (!d) return '';
  const str = String(d).trim();

  if (str.includes('T')) {
    const dateObj = new Date(str);
    if (!isNaN(dateObj.getTime())) {
      const y = dateObj.getFullYear();
      const m = String(dateObj.getMonth() + 1).padStart(2, '0');
      const day = String(dateObj.getDate()).padStart(2, '0');
      return `${y}-${m}-${day}`;
    }
  }

  const datePart = str.split(/[T ]/)[0].replace(/\//g, '-');
  const parts = datePart.split('-');
  if (parts.length === 3) {
    const y = parts[0];
    const m = parts[1].padStart(2, '0');
    const day = parts[2].padStart(2, '0');
    return `${y}-${m}-${day}`;
  }
  return datePart;
};

const normalizeStaffName = (name: string): string =>
  name.replace(/\(/g, '（').replace(/\)/g, '）');

// 端末に保存しきれなかったときだけ使う「画面表示用の控え」（メモリ上のみ・再読み込みで消える）
// iPhoneのSafariは端末の保存容量が小さく、読み込んだデータを保存できないことがある。
// その場合も取得したデータは画面に表示し、端末の保存内容（未送信の日報を含む）は前のまま残す。
let displayCache: DailyReport[] | null = null;

export const getReports = (): DailyReport[] => (displayCache ? displayCache.slice() : readStoredReports());

/** 端末に保存されている日報（画面表示用の控えではなく、端末の保存内容そのもの） */
const readStoredReports = (): DailyReport[] => {
  try {
    const data = localStorage.getItem(STORAGE_KEY);
    if (!data) return [];
    const parsed = JSON.parse(data);
    if (!Array.isArray(parsed)) return [];
    return parsed.map((r: DailyReport) => ({ ...r, staffName: normalizeStaffName(r.staffName || '') }));
  } catch (e) {
    return [];
  }
};

// ===================== 認証（通行証） =====================
// PINの照合はGASで行い、合っていればGASが署名付きの通行証（30日・自動延長なし）を発行する。
// 画面側はPINを持たない。通行証は読み込み・保存・削除のすべてに付けて送る。
const TOKEN_KEY = 'mystarz_token';
const OLD_TOKEN_KEY = 'mystarz_old_token';   // 期限切れ・無効になった通行証（再ログイン時にGASへ添える）
const LEGACY_AUTH_KEY = 'mystarz_auth';      // 旧方式のフラグ（使わない。ログイン成功時に削除）
const PENDING_KEY = 'mystarz_pending_ids';   // 未送信の日報ID
export const AUTH_REQUIRED_EVENT = 'mystarz-auth-required';
const EXP_MARGIN_MS = 60 * 1000;

type StoredToken = { token: string; exp: number };
type GasResponse = {
  status?: string; code?: string; message?: string; data?: unknown;
  token?: string; expiresAt?: number; deleted?: number;
};

class AuthRequiredError extends Error {}

const readToken = (): StoredToken | null => {
  try {
    const t = JSON.parse(localStorage.getItem(TOKEN_KEY) || 'null');
    return t && typeof t.token === 'string' && typeof t.exp === 'number' ? t : null;
  } catch {
    return null;
  }
};

export const hasValidToken = (): boolean => {
  const t = readToken();
  return !!t && Date.now() < t.exp - EXP_MARGIN_MS;
};

// 通行証が使えなくなったとき：控えに移してPIN画面を出す（日報データは消さない）
const invalidateToken = () => {
  const t = readToken();
  if (t) localStorage.setItem(OLD_TOKEN_KEY, t.token);
  localStorage.removeItem(TOKEN_KEY);
  window.dispatchEvent(new Event(AUTH_REQUIRED_EVENT));
};

export const logout = () => {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(OLD_TOKEN_KEY);
  localStorage.removeItem(LEGACY_AUTH_KEY);
};

const gasPost = async (body: Record<string, unknown>): Promise<GasResponse> => {
  const response = await fetch(GOOGLE_SCRIPT_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify(body),
    redirect: 'follow',
  });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  const json = (await response.json()) as GasResponse; // JSON以外（ログイン画面など）は例外＝失敗扱い
  if (json && json.code === 'AUTH_REQUIRED') {
    invalidateToken();
    throw new AuthRequiredError();
  }
  return json || {};
};

const authedPost = async (body: Record<string, unknown>): Promise<GasResponse> => {
  const t = readToken();
  if (!t || Date.now() >= t.exp - EXP_MARGIN_MS) {
    invalidateToken();
    throw new AuthRequiredError();
  }
  return gasPost({ ...body, token: t.token });
};

export type LoginResult = { ok: boolean; reason?: 'BAD_PIN' | 'LOCKED' | 'UNAVAILABLE'; message: string };

export const login = async (pin: string): Promise<LoginResult> => {
  const oldToken = readToken()?.token || localStorage.getItem(OLD_TOKEN_KEY) || undefined;
  try {
    const r = await gasPost({ action: 'login', pin, oldToken });
    if (r.status === 'success' && typeof r.token === 'string' && typeof r.expiresAt === 'number') {
      localStorage.setItem(TOKEN_KEY, JSON.stringify({ token: r.token, exp: r.expiresAt }));
      localStorage.removeItem(OLD_TOKEN_KEY);
      localStorage.removeItem(LEGACY_AUTH_KEY);
      return { ok: true, message: '' };
    }
    if (r.code === 'BAD_PIN') return { ok: false, reason: 'BAD_PIN', message: 'パスワードが正しくありません' };
    if (r.code === 'LOCKED') {
      return { ok: false, reason: 'LOCKED', message: r.message || '入力の誤りが続いたため、しばらくログインできません。10分ほど待ってから再度お試しください' };
    }
  } catch {
    // 通信失敗は下の共通メッセージ
  }
  return { ok: false, reason: 'UNAVAILABLE', message: '通信できませんでした。時間をおいて再度お試しください' };
};

// ===================== 未送信の日報 =====================
// 未送信リスト（PENDING_KEY）：届いたと確認できるまで自動で再送する日報ID
// 送信できない日報（PROBLEM_KEY）：GASが受け付けなかった日報。自動では再送せず、端末に残して画面上部に表示する
//   CONFLICT … 同じ保存日時で別の内容がすでに届いている → 開いて保存し直す（新しい保存日時で送る）
//   DELETED  … ほかの端末で削除済み → 内容を確認して、この端末から消す
//   REJECTED … 送れない内容（入力チェックで拒否）→ 開いて保存し直す／管理者に相談
const PROBLEM_KEY = 'mystarz_send_problems';
export type SendProblemCode = 'CONFLICT' | 'DELETED' | 'REJECTED';
type ProblemMap = Record<string, { code: SendProblemCode; savedAt: string }>;

const getProblemMap = (): ProblemMap => {
  try {
    const m = JSON.parse(localStorage.getItem(PROBLEM_KEY) || '{}');
    return m && typeof m === 'object' && !Array.isArray(m) ? m : {};
  } catch {
    return {};
  }
};
const setProblemMap = (m: ProblemMap) => {
  if (Object.keys(m).length) localStorage.setItem(PROBLEM_KEY, JSON.stringify(m));
  else localStorage.removeItem(PROBLEM_KEY);
};
const clearProblem = (id: string) => {
  const m = getProblemMap();
  if (m[id]) { delete m[id]; setProblemMap(m); }
};

/** 送信できない日報の一覧（端末に内容が残っているものだけ） */
export const getSendProblems = (): { report: DailyReport; code: SendProblemCode }[] => {
  const m = getProblemMap();
  return getReports().filter(r => m[r.id]).map(r => ({ report: r, code: m[r.id].code }));
};

/** 保存日時を発行する：現在時刻。ただし前の版以下になる場合（端末の時計が戻った等）は前の版＋1ミリ秒 */
const nextSavedAt = (...prev: (string | undefined)[]): string => {
  let t = Date.now();
  for (const p of prev) {
    const ms = p ? Date.parse(p) : NaN;
    if (!isNaN(ms) && t <= ms) t = ms + 1;
  }
  return new Date(t).toISOString();
};

/** 端末内の日報を書き換える。端末への保存に失敗したら例外のまま返す（握りつぶさない）。成功したら表示用の控えにも同じ変更を反映 */
const updateLocalReports = (change: (list: DailyReport[]) => DailyReport[]) => {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(change(readStoredReports())));
  if (displayCache) displayCache = change(displayCache);
};

/** 端末内の日報を1件だけ書き換える（他の日報はそのまま） */
const putLocalReport = (report: DailyReport) => {
  updateLocalReports(list => [report, ...list.filter(r => r.id !== report.id)]);
};

// 送信は1件ずつ順番に行う（同じ端末から同じ日報が同時に送られないようにする）
let sendChain: Promise<unknown> = Promise.resolve();
const runExclusive = <T>(fn: () => Promise<T>): Promise<T> => {
  const p = sendChain.then(fn, fn);
  sendChain = p.catch(() => undefined);
  return p;
};

const getPendingIds = (): string[] => {
  try {
    const a = JSON.parse(localStorage.getItem(PENDING_KEY) || '[]');
    return Array.isArray(a) ? a.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
};
const setPendingIds = (ids: string[]) => {
  const uniq = Array.from(new Set(ids));
  if (uniq.length) localStorage.setItem(PENDING_KEY, JSON.stringify(uniq));
  else localStorage.removeItem(PENDING_KEY);
};
const removePending = (id: string) => setPendingIds(getPendingIds().filter(x => x !== id));
export const getPendingCount = (): number => getPendingIds().length;

const REPORT_HEADERS = [
  '保存日時', 'ID', '日付', '部署', '担当者',
  '項目名', '数量(合計)',
  '保険数', '保険完成', '自費数', '自費完成', '製作時間',
  '作業開始時刻', '作業終了時刻', '休憩(分)',
  '備考', '問題点'
];

type SendOutcome = 'sent' | 'rejected' | 'conflict' | 'deleted';
/** 1件送る。保存日時は report.savedAt をそのまま使う（送るたびに付け直さない） */
const sendReport = async (report: DailyReport): Promise<SendOutcome> => {
  const timestamp = report.savedAt;
  if (!timestamp) throw new Error('savedAt missing'); // 呼び出し側で必ず決めてから送る
  const rows = report.items.map(item => [
    timestamp, report.id, report.date, report.department, report.staffName,
    item.itemName, item.count || 0,
    item.countInsured || 0,
    item.countInsuredCompleted || 0,
    item.countSelf || 0,
    item.countSelfCompleted || 0,
    item.timeMinutes || 0,
    report.workStartTime || '', report.workEndTime || '', report.totalBreakTimeMinutes || 0,
    report.remarks || '', report.issues || ''
  ]);
  const r = await authedPost({ action: 'save', rows, headers: REPORT_HEADERS });
  if (r.status === 'success') return 'sent';
  if (r.code === 'BAD_INPUT') return 'rejected';
  if (r.code === 'CONFLICT') return 'conflict';
  if (r.code === 'DELETED') return 'deleted';
  throw new Error(r.code || 'save failed'); // 混雑・サーバーエラーなど一時的な失敗 → 未送信のまま再送
};

/**
 * 送った版が端末の最新の版と同じときだけ、未送信リストから外す／送信できない日報として控える。
 * 送信中に同じ日報が保存し直された場合は、新しい版を未送信のまま残す（新しい版を失わない）。
 */
const settle = (id: string, savedAt: string, outcome: SendOutcome) => {
  const cur = getReports().find(r => r.id === id);
  if (cur && cur.savedAt !== savedAt) return;
  removePending(id);
  if (outcome === 'sent') { clearProblem(id); return; }
  if (!cur) return;
  const code: SendProblemCode = outcome === 'conflict' ? 'CONFLICT' : outcome === 'deleted' ? 'DELETED' : 'REJECTED';
  setProblemMap({ ...getProblemMap(), [id]: { code, savedAt } });
};

/**
 * 保存結果
 *  sent     : スプレッドシートに届いた
 *  queued   : 端末には保存済み。通信できなかったので、次に開いたとき・同期時・通信回復時に自動で再送する
 *  auth     : 端末には保存済み。PINの再入力が必要（入力後に自動で再送する）
 *  rejected : 送れない内容だった（端末には残っている）
 *  conflict : 同じ保存日時の別の内容がすでに届いていた（端末には残っている。開いて保存し直す）
 *  deleted  : ほかの端末で削除済みだった（端末には残っている）
 *  failed   : 端末への保存もできなかった
 */
export type SaveResult = 'sent' | 'queued' | 'auth' | 'rejected' | 'conflict' | 'deleted' | 'failed';

/** 保存ボタン：この版の保存日時をここで1回だけ決めて端末に保存し、送信する */
export const saveReport = async (input: DailyReport): Promise<SaveResult> => {
  let report: DailyReport;
  try {
    const prev = getReports().find(r => r.id === input.id);
    // 前の版（端末の版・編集元の版）より必ず後の保存日時にする → 編集は常に新しい版として扱われる
    report = { ...input, savedAt: nextSavedAt(prev?.savedAt, input.savedAt) };
    putLocalReport(report);
    setPendingIds([...getPendingIds(), report.id]); // 届いたと確認できるまで未送信として控える
    clearProblem(report.id);                         // 保存し直したので、前の版の問題は解消
  } catch (error) {
    console.error('保存処理エラー:', error);
    return 'failed';
  }
  try {
    const outcome = await runExclusive(() => sendReport(report));
    settle(report.id, report.savedAt!, outcome);
    return outcome;
  } catch (error) {
    return error instanceof AuthRequiredError ? 'auth' : 'queued';
  }
};

export type FlushResult = { sent: number; remaining: number; problems: number };
let flushing: Promise<FlushResult> | null = null;

/**
 * 未送信の日報を送り直す（PIN再入力が必要になったら中断）。
 * 実行中にもう一度呼ばれたら、新しく送り始めずに実行中の結果を返す（同時実行の防止）。
 */
export const flushPendingReports = (): Promise<FlushResult> => {
  if (!flushing) {
    flushing = doFlush().finally(() => { flushing = null; });
  }
  return flushing;
};

const doFlush = async (): Promise<FlushResult> => {
  let sent = 0;
  for (const id of getPendingIds()) {
    let report = getReports().find(r => r.id === id); // 送る直前の最新の版を使う
    if (!report) { removePending(id); continue; }     // 端末から削除済み
    if (!report.savedAt) {
      // この修正より前に保存された未送信の日報：保存日時をここで1回だけ決め、送る前に端末へ保存する
      report = { ...report, savedAt: nextSavedAt() };
      try { putLocalReport(report); } catch { continue; } // 保存できなければ送らない（次回に持ち越す）
    }
    const r = report;
    try {
      const outcome = await runExclusive(() => sendReport(r));
      settle(r.id, r.savedAt!, outcome);
      if (outcome === 'sent') sent++;
    } catch (error) {
      if (error instanceof AuthRequiredError) break;
    }
  }
  return { sent, remaining: getPendingIds().length, problems: getSendProblems().length };
};

export type DeleteResult = 'deleted' | 'auth' | 'failed';

/** 削除：先にスプレッドシートから消し、成功したときだけ端末からも消す */
export const deleteReport = async (id: string): Promise<DeleteResult> => {
  try {
    const r = await authedPost({ action: 'delete', id });
    if (r.status !== 'success') return 'failed';
  } catch (error) {
    return error instanceof AuthRequiredError ? 'auth' : 'failed';
  }
  try {
    updateLocalReports(list => list.filter(r => r.id !== id));
  } catch { /* 端末側は次回の読み込みで整合する */ }
  removePending(id);
  clearProblem(id);
  return 'deleted';
};

/** ほかの端末で削除済みだった日報を、この端末からも消す（利用者が内容を確認したあとに実行） */
export const discardLocalReport = (id: string) => {
  updateLocalReports(list => list.filter(r => r.id !== id));
  removePending(id);
  clearProblem(id);
};

export type LoadResult = 'ok' | 'auth' | 'failed';

export const loadReportsFromGoogleSheets = async (): Promise<LoadResult> => {
  try {
    let result: GasResponse;
    try {
      result = await authedPost({ action: 'load' });
    } catch (error) {
      return error instanceof AuthRequiredError ? 'auth' : 'failed';
    }
    if (result.status === 'success' && Array.isArray(result.data)) {
      const reportsMap = new Map<string, DailyReport>();
      
      // 同一IDの中で「最新の保存日時」を持つものを特定するためのマップ
      const latestTimestampMap = new Map<string, string>();

      result.data.forEach((row: any) => {
        const id = String(row['ID'] || '').trim();
        const ts = String(row['保存日時'] || '');
        if (!id) return;
        
        if (!latestTimestampMap.has(id) || ts >= latestTimestampMap.get(id)!) {
          latestTimestampMap.set(id, ts);
        }
      });

      result.data.forEach((row: any) => {
        const id = String(row['ID'] || '').trim();
        const ts = String(row['保存日時'] || '');
        if (!id || ts !== latestTimestampMap.get(id)) return;

        let r = reportsMap.get(id);
        if (!r) {
          r = {
            id,
            date: standardizeDate(row['日付']),
            department: row['部署'] as Department,
            staffName: normalizeStaffName(String(row['担当者'] || '')),
            startTime: '',
            endTime: '',
            workStartTime: String(row['作業開始時刻'] || ''),
            workEndTime: String(row['作業終了時刻'] || ''),
            totalBreakTimeMinutes: Number(row['休憩(分)']) || 0,
            items: [],
            remarks: String(row['備考'] || ''),
            issues: String(row['問題点'] || ''),
            createdAt: new Date(ts).getTime() || Date.now(),
            savedAt: ts || undefined, // この版の保存日時（編集するときは、これより後の保存日時を発行する）
          };
          reportsMap.set(id, r);
        }

        if (row['項目名']) {
            r.items.push({
                itemId: Math.random().toString(),
                itemName: String(row['項目名']),
                count: Number(row['数量(合計)']) || 0,
                countInsured: Number(row['保険数']) || 0,
                countInsuredCompleted: Number(row['保険完成']) || 0,
                countSelf: Number(row['自費数']) || 0,
                countSelfCompleted: Number(row['自費完成']) || 0,
                timeMinutes: Number(row['製作時間']) || 0
            });
        }
      });

      // GASデータとローカルデータをマージ（ローカルにしかないデータ＝未同期分を保護）
      // 未送信の日報・送信できない日報は端末側の内容を優先（スプレッドシート側の内容で上書きしない）
      const pending = new Set([...getPendingIds(), ...Object.keys(getProblemMap())]);
      const gasIds = new Set(reportsMap.keys());
      const localReports = getReports();
      const localKeep = localReports.filter(r => !gasIds.has(r.id) || pending.has(r.id));
      const serverReports = Array.from(reportsMap.values()).filter(r => !pending.has(r.id));
      const merged = [...serverReports, ...localKeep];
      const sorted = merged.sort((a, b) => b.date.localeCompare(a.date));

      // localStorage容量節約のため直近3ヶ月分のみ保持（全データはGoogle Sheetsに存在）
      const cutoff = new Date();
      cutoff.setMonth(cutoff.getMonth() - 3);
      cutoff.setDate(1);
      const cutoffStr = `${cutoff.getFullYear()}-${String(cutoff.getMonth() + 1).padStart(2, '0')}-01`;
      const recent = sorted.filter(r => r.date >= cutoffStr || pending.has(r.id)); // 未送信分は期間外でも残す
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(recent));
        displayCache = null;
      } catch (e) {
        // 端末の保存容量不足など：取得したデータは画面に表示する（端末の保存内容は前のまま）
        console.warn('端末への保存に失敗したため、取得データを画面表示のみに使います:', e);
        displayCache = recent;
      }
      return 'ok';
    }
    return 'failed';
  } catch (e) {
    console.error('データ読み込み失敗:', e);
    return 'failed';
  }
};

export const downloadCSV = () => {
  const reports = getReports();
  if (reports.length === 0) return;
  let csv = "\uFEFF日付,部署,担当者,項目名,数量合計,保険数,保険完成,自費数,自費完成,製作時間,備考,問題点\n";
  reports.forEach(r => {
    r.items.forEach(i => {
      csv += `${r.date},${r.department},${r.staffName},${i.itemName},${i.count},${i.countInsured || 0},${i.countInsuredCompleted || 0},${i.countSelf || 0},${i.countSelfCompleted || 0},${i.timeMinutes || 0},"${r.remarks}","${r.issues}"\n`;
    });
  });
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `daily_reports_${new Date().toISOString().split('T')[0]}.csv`;
  link.click();
};

export const exportDataJSON = () => {
  const data = localStorage.getItem(STORAGE_KEY);
  if (!data) return;
  const blob = new Blob([data], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `lab_reports_backup_${new Date().getTime()}.json`;
  link.click();
};

// JSON形式でのデータをマージ（既存のデータに上書きせず追加）
export const mergeDataJSON = async (data: any): Promise<boolean> => {
  try {
    if (!Array.isArray(data)) return false;
    const existing = getReports();
    const existingIds = new Set(existing.map(r => r.id));
    
    // 既存IDと重複しないデータのみ抽出
    const newReports = data.filter((r: any) => r && r.id && !existingIds.has(r.id));
    const merged = [...existing, ...newReports];
    
    localStorage.setItem(STORAGE_KEY, JSON.stringify(merged));
    displayCache = null;
    return true;
  } catch (error) {
    console.error('Merge error:', error);
    return false;
  }
};

// JSON形式でのデータをインポート（既存のデータを上書き）
export const importDataJSON = (data: any): boolean => {
  try {
    if (!Array.isArray(data)) return false;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    displayCache = null;
    return true;
  } catch (error) {
    console.error('Import error:', error);
    return false;
  }
};

export const clearAllReports = () => {
  if (window.confirm('ブラウザに保存されているすべての日報データを削除しますか？')) {
    localStorage.removeItem(STORAGE_KEY);
    window.location.reload();
  }
};
