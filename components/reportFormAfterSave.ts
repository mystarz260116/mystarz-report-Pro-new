// 日報入力画面：保存後の扱い（画面の部品から切り離し、単体でテストできるようにしたもの）
// 保存後はページを再読み込みしない（オフラインで再読み込みすると画面が表示できなくなるため）。
// 入力欄だけを初期化する。部署・担当者は残し、未送信の日報（端末に保存済み）には一切触れない。
import type { SaveResult } from '../services/reportService';

export const DEFAULT_BREAK_MINUTES = 60;
export const DEFAULT_OTHER_SUB_ITEMS = ['トリミング', 'リリーフ', '上下接着'];

/** 保存後に初期化する入力欄（部署・担当者は含めない＝そのまま残す） */
export type ResettableInputs = {
  date: string;
  workStartTime: string;
  workEndTime: string;
  breakTime: number;
  remarks: string;
  issues: string;
  itemCounts: Record<string, number>;
  itemTimes: Record<string, number>;
  dentureDetails: Record<string, { insured: number; insuredComp: number; self: number; selfComp: number; time: number }>;
  otherSubItems: string[];
  activeSectionIndex: number;
};

/** 初期化後の入力欄。日付は今日、それ以外は画面を開いたときと同じ初期値 */
export const blankInputs = (today: string): ResettableInputs => ({
  date: today,
  workStartTime: '',
  workEndTime: '',
  breakTime: DEFAULT_BREAK_MINUTES,
  remarks: '',
  issues: '',
  itemCounts: {},
  itemTimes: {},
  dentureDetails: {},
  otherSubItems: [...DEFAULT_OTHER_SUB_ITEMS],
  activeSectionIndex: 0,
});

/** 端末の時刻での今日（YYYY-MM-DD） */
export const todayLocal = (now: Date = new Date()): string => {
  const offset = now.getTimezoneOffset() * 60000;
  return new Date(now.getTime() - offset).toISOString().split('T')[0];
};

/**
 * 保存結果を利用者向けの文言にまとめる。
 * ok=true：端末には保存できた → 入力欄を初期化してよい
 * ok=false：端末に保存できなかった → 入力内容を消さない
 */
export const describeSaveResults = (results: SaveResult[], successMessage: string): { ok: boolean; message: string } => {
  if (results.length === 0 || results.includes('failed')) return { ok: false, message: '⚠️ 保存に失敗しました' };
  if (results.every(r => r === 'sent')) return { ok: true, message: successMessage };
  if (results.includes('deleted')) {
    return { ok: true, message: '⚠️ この日報はほかの端末で削除されているため、送信できませんでした。\n内容はこの端末に残してあります（画面上部の赤い表示から確認できます）。' };
  }
  if (results.includes('conflict')) {
    return { ok: true, message: '⚠️ 日報はこの端末に保存しましたが、スプレッドシートに同じ日報の別の内容があったため送信できませんでした。\n画面上部の赤い表示から日報を開き、内容を確認して保存し直してください。' };
  }
  if (results.includes('rejected')) {
    return { ok: true, message: '⚠️ 日報はこの端末に保存しましたが、送信できない内容が含まれていたため送信できませんでした。\n管理者にお問い合わせください。' };
  }
  if (results.includes('auth')) {
    return { ok: true, message: '⚠️ 日報はこの端末に保存しました。\nパスワードの再入力が必要です。入力すると自動で送信します。' };
  }
  return { ok: true, message: '⚠️ 日報はこの端末に保存しましたが、まだ送信できていません。\n通信が回復すると自動で送信します（「最新同期」でも送信できます）。' };
};
