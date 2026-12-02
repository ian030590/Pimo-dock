import type { Context } from '../../src/core/modules.ts';
import type { z } from 'zod';
import { bankEdit, commitImport, editBank, importInput, undoBankEdit, undoImport } from '../../src/finance/import.ts';
import { monthInput, monthReceipt } from '../../src/finance/quick.ts';

export const actions = {
  'finance.import': {
    schema: importInput, risk: 'reversible', redact: ['token'], describe: () => '匯入存款明細',
    run: (input: z.infer<typeof importInput>, { db }: Context) => commitImport(db, input),
    undo: (ids: Parameters<typeof undoImport>[1], { db }: Context) => undoImport(db, ids)
  },
  'finance.edit': {
    schema: bankEdit, risk: 'reversible', describe: () => '修改銀行交易分類或項目',
    run: (input: z.infer<typeof bankEdit>, { db }: Context) => editBank(db, input),
    undo: (data: ReturnType<typeof editBank>['undo'], { db }: Context) => undoBankEdit(db, data)
  },
  'finance.month': {
    schema: monthInput, risk: 'read', describe: () => '查看每月收支',
    run: ({ month }: z.infer<typeof monthInput>, ctx: Context) => ({ result: monthReceipt(month, { ...ctx, ledger: true }) })
  }
};
