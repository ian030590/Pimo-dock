WITH candidates AS (
  SELECT id, direction, label || note AS memo FROM m_finance_transactions
  WHERE import_id IS NOT NULL AND transfer_id IS NULL AND kind <> 'transfer'
)
UPDATE m_finance_transactions SET kind = 'transfer', pairable = 0
WHERE id IN (
  SELECT id FROM candidates WHERE
    (direction = 'out' AND (memo LIKE '%提款%' OR memo LIKE '%跨提%' OR memo LIKE '%提現%'
      OR memo LIKE '%領現%' OR memo LIKE '%無卡提%'))
    OR (direction = 'in' AND (memo LIKE '%現金存%' OR memo LIKE '%存現%' OR memo LIKE '%無卡存%'
      OR replace(replace(replace(replace(replace(replace(memo,
        'Ａ', 'A'), 'Ｔ', 'T'), 'Ｍ', 'M'), 'ａ', 'a'), 'ｔ', 't'), 'ｍ', 'm') LIKE '%ATM存%'))
);
