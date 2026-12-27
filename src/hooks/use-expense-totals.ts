'use client';

import { useEffect, useRef, useState } from 'react';
import {
  collection,
  getAggregateFromServer,
  orderBy,
  query,
  sum,
  waitForPendingWrites,
  where,
  Firestore,
  QueryConstraint,
} from 'firebase/firestore';
import type { Filters } from '@/components/expenses/ExpensesFilters';
import type { Account } from '@/lib/types';
import { dateConstraints, fieldConstraints, isMissingIndexError } from '@/lib/expense-query';

export interface ExpenseTotals {
  totalIn: number;
  totalOut: number;
}

// - refreshing: an entry or filter just changed, so the last totals may be out of date
// - unavailable: the server can't be reached, so there are no totals to show
export type TotalsStatus = 'refreshing' | 'ready' | 'unavailable';

interface UseExpenseTotalsArgs {
  firestore: Firestore | null | undefined;
  uid: string | null | undefined;
  filters: Filters;
  /** False when the whole list is loaded and the browser adds it up instead. */
  enabled: boolean;
  /** Any value that changes when an entry is added, edited or deleted. */
  changeSignals: unknown[];
  accounts: Account[] | null;
  /** Accounts that need a running balance in the list. */
  balanceAccountIds: string[];
  onMissingIndex: () => void;
}

const DEBOUNCE_MS = 150;
const UNAVAILABLE_AFTER_MS = 8000;

/**
 * IN and OUT for every entry that matches the filters, added up by Firestore. Sums have no
 * live updates, so they are fetched again whenever something that can change them changes.
 */
export function useExpenseTotals({
  firestore,
  uid,
  filters,
  enabled,
  changeSignals,
  accounts,
  balanceAccountIds,
  onMissingIndex,
}: UseExpenseTotalsArgs) {
  const [result, setResult] = useState<{
    key: string;
    totals: ExpenseTotals;
    balanceOffsets: Record<string, number>;
  } | null>(null);
  const [status, setStatus] = useState<TotalsStatus>('refreshing');
  const [wakeCount, setWakeCount] = useState(0);

  const latest = useRef({ filters, accounts, onMissingIndex });
  latest.current = { filters, accounts, onMissingIndex };

  const { type, dateRange } = filters;
  const key = JSON.stringify([
    uid, type, filters.accounts, filters.categories, filters.tags,
    dateRange.from?.getTime(), dateRange.to?.getTime(),
  ]);
  const accountsKey = [...balanceAccountIds].sort().join(',');

  // Coming back to the app, or back online, may bring changes made elsewhere.
  useEffect(() => {
    const wake = () => {
      if (document.visibilityState === 'visible') setWakeCount(count => count + 1);
    };
    window.addEventListener('online', wake);
    document.addEventListener('visibilitychange', wake);
    return () => {
      window.removeEventListener('online', wake);
      document.removeEventListener('visibilitychange', wake);
    };
  }, []);

  useEffect(() => {
    if (!firestore || !uid || !enabled) return;

    let cancelled = false;
    setStatus('refreshing');
    const unavailableTimer = setTimeout(() => !cancelled && setStatus('unavailable'), UNAVAILABLE_AFTER_MS);

    const sumOf = async (entryType: 'income' | 'expense', constraints: QueryConstraint[]) => {
      const snapshot = await getAggregateFromServer(
        query(
          collection(firestore, `users/${uid}/expenses`),
          ...constraints,
          where('type', '==', entryType),
          ...dateConstraints(latest.current.filters),
          orderBy('date')
        ),
        { total: sum('amount') }
      );
      return snapshot.data().total;
    };

    const refresh = async () => {
      try {
        // Sums skip writes that are still on their way, so let those land first.
        await waitForPendingWrites(firestore);
        if (cancelled) return;

        const constraints = fieldConstraints(latest.current.filters);
        const accountIds = accountsKey ? accountsKey.split(',') : [];
        const balances = new Map(latest.current.accounts?.map(account => [account.id, account.balance]));

        const [totalIn, totalOut, ...accountSums] = await Promise.all([
          type === 'expense' ? 0 : sumOf('income', constraints),
          type === 'income' ? 0 : sumOf('expense', constraints),
          ...accountIds.map(async id => {
            const account = [where('accountId', '==', id)];
            const [income, expense] = await Promise.all([sumOf('income', account), sumOf('expense', account)]);
            return income - expense;
          }),
        ]);
        if (cancelled) return;

        clearTimeout(unavailableTimer);
        setResult({
          key,
          totals: { totalIn, totalOut },
          balanceOffsets: Object.fromEntries(
            accountIds.map((id, index) => [id, accountSums[index] - (balances.get(id) ?? 0)])
          ),
        });
        setStatus('ready');
      } catch (error) {
        if (cancelled) return;
        clearTimeout(unavailableTimer);
        if (isMissingIndexError(error)) {
          console.warn('Totals need a Firestore index. Deploy firestore.indexes.json.', error);
          latest.current.onMissingIndex();
          return;
        }
        console.error('Could not load totals', error);
        setStatus('unavailable');
      }
    };

    const debounceTimer = setTimeout(refresh, DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(debounceTimer);
      clearTimeout(unavailableTimer);
    };
    // `key` stands for the filters. `changeSignals` has a fixed length for each caller.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [firestore, uid, enabled, key, accountsKey, wakeCount, ...changeSignals]);

  // Totals of the previous filter are never shown for the current one.
  const current = result?.key === key ? result : null;
  return {
    totals: status === 'unavailable' ? null : current?.totals ?? null,
    /**
     * Per account: the sum of its entries in the date range, minus its stored balance. Adding
     * or removing an entry moves both by the same amount, so stored balance + offset stays right
     * straight away, before the sums are fetched again.
     */
    balanceOffsets: current?.balanceOffsets ?? null,
    status,
  };
}
