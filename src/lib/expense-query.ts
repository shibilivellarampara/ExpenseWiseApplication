import {
  collection,
  orderBy,
  query,
  where,
  Firestore,
  Query,
  QueryConstraint,
  Timestamp,
} from 'firebase/firestore';
import { endOfDay, startOfDay } from 'date-fns';
import type { Filters } from '@/components/expenses/ExpensesFilters';

// Firestore turns a query with several `in` / `array-contains-any` filters into one
// branch per combination of values, and allows at most 30 of them.
const MAX_QUERY_BRANCHES = 30;

type FilterableExpense = {
  type: string;
  amount: number;
  description?: string;
  accountId?: string;
  categoryId?: string;
  tagIds?: string[];
};

export function dateConstraints({ dateRange }: Filters): QueryConstraint[] {
  const constraints: QueryConstraint[] = [];
  if (dateRange.from) constraints.push(where('date', '>=', Timestamp.fromDate(startOfDay(dateRange.from))));
  if (dateRange.to) constraints.push(where('date', '<=', Timestamp.fromDate(endOfDay(dateRange.to))));
  return constraints;
}

function matchAny(field: 'accountId' | 'categoryId', values: string[]): QueryConstraint[] {
  if (values.length === 0) return [];
  return [values.length === 1 ? where(field, '==', values[0]) : where(field, 'in', values)];
}

/** Every filter except `type`, which the totals set for themselves (one sum per type). */
export function fieldConstraints(filters: Filters): QueryConstraint[] {
  const tags: QueryConstraint[] =
    filters.tags.length === 0
      ? []
      : [
          filters.tags.length === 1
            ? where('tagIds', 'array-contains', filters.tags[0])
            : where('tagIds', 'array-contains-any', filters.tags),
        ];
  return [...matchAny('accountId', filters.accounts), ...matchAny('categoryId', filters.categories), ...tags];
}

/** The list query, newest first and without a limit. */
export function buildListQuery(firestore: Firestore, uid: string, filters: Filters): Query {
  return query(
    collection(firestore, `users/${uid}/expenses`),
    ...fieldConstraints(filters),
    ...(filters.type === 'all' ? [] : [where('type', '==', filters.type)]),
    ...dateConstraints(filters),
    orderBy('date', 'desc')
  );
}

/**
 * Firestore can't search inside text, and can't run very wide filter combinations.
 * Those cases load every entry in the date range and filter in the browser.
 */
export function needsFullList(filters: Filters): boolean {
  if (filters.searchQuery) return true;
  const branches = [filters.accounts, filters.categories, filters.tags].reduce(
    (product, values) => product * Math.max(values.length, 1),
    1
  );
  return branches > MAX_QUERY_BRANCHES;
}

/** Same rules as the server query, plus the text search. */
export function matchesFilters(expense: FilterableExpense, filters: Filters): boolean {
  if (filters.type !== 'all' && expense.type !== filters.type) return false;
  if (filters.accounts.length > 0 && !filters.accounts.includes(expense.accountId || '')) return false;
  if (filters.categories.length > 0 && !filters.categories.includes(expense.categoryId || '')) return false;
  if (filters.tags.length > 0 && !filters.tags.some(tagId => expense.tagIds?.includes(tagId))) return false;
  if (filters.searchQuery) {
    const search = filters.searchQuery.toLowerCase();
    return !!expense.description?.toLowerCase().includes(search) || String(expense.amount).includes(search);
  }
  return true;
}

/** Firestore reports a missing composite index with this code. */
export function isMissingIndexError(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === 'failed-precondition';
}
