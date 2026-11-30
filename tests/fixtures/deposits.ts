import * as X from 'xlsx';
import type { Bank } from '../../src/finance/statements.ts';

export const columns = {
  fubon: '帳務日期 交易時間 摘要 支出金額 存入金額 即時餘額 附註'.split(' '),
  first: [...'交易日期 交易類別 支出金額 存入金額 餘額 狀態 備註'.split(' '), '摘要 '],
  esun: '交易日期 交易時間 摘要 提 手續費 存 帳戶餘額 存摺備註 銀行代號/帳號 轉帳留言 財金序號'.split(' ')
};
export type Cells = (string | number | null)[][];
export function sheet(bank: Bank, rows: Cells) {
  const data: Cells = Array.from({ length: bank === 'first' ? 3 : 6 }, () => []);
  const account = { fubon: '12345678901234', first: '45678901234', esun: '2345678901234' }[bank];
  const period = '2026/03/01 ~ 2026/03/31';
  if (bank === 'first') data[0] = ['帳號', account, null, null, null, period.replace('~', '-')];
  else { data[2] = ['帳號', account + '（測試戶）']; data[bank === 'esun' ? 3 : 4] = ['查詢期間', period]; }
  data.push(columns[bank], ...rows);
  if (bank === 'first') data.push([], [], ['明細說明']);
  if (bank === 'esun') data.push(['1. 星號說明']);
  const ws = X.utils.aoa_to_sheet(data);
  if (bank === 'first') ws['!merges'] = ['F1:G1', 'A3:H3'].map(X.utils.decode_range);
  if (bank === 'esun') ws['!merges'] = [X.utils.decode_range('A' + data.length + ':K' + data.length)];
  return ws;
}
export function deposit(bank: Bank, rows: Cells) {
  const wb = X.utils.book_new();
  X.utils.book_append_sheet(wb, sheet(bank, rows), bank === 'esun' ? '2345678901234' : '明細');
  if (bank === 'first') for (const name of ['Sheet2', 'Sheet3']) X.utils.book_append_sheet(wb, X.utils.aoa_to_sheet([]), name);
  return Buffer.from(X.write(wb, { type: 'buffer', bookType: bank === 'esun' ? 'xlsx' : 'biff8' }));
}
export const fubonRows: Cells = [
  ['2026/03/03', '2026/03/03 08:45:00', '行動跨轉', '1,234.00', null, '2,000.00', '私密附註'],
  ['2026/03/04', '2026/03/04 08:46:00', '儲值', '100.00', null, '1,900.00', '********567890'],
  ['2026/03/05', '2026/03/05 08:47:00', '利息', null, '10.25', '1,910.25', '']
];
export const firstRows: Cells = [
  ['2026/03/04 07:15:02', '晶片金融卡轉帳存入', 0, 1234, 3234, '正常', '98765432101', '合成姓名私人留言'],
  ['2026/03/05 07:15:02', '整批存入', 0, 100, 3334, '正常', '', '']
];
export const esunRows: Cells = [
  ['*2026/03/04', '12:20:00', '　ＡＴＭ跨行轉', ' 1,200', ' 15', null, ' 3,000', '存摺備註', '1234567890123', '私密留言', '序號'],
  ['2026/03/05', '12:20:00', '　玉山卡款扣繳', ' 300', null, null, ' 2,700', '', '', '', '']
];
