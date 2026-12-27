'use client';

import { AddExpenseDialog } from "@/components/expenses/AddExpenseDialog";
import { ExpensesTable } from "@/components/expenses/ExpensesTable";
import { Button } from "@/components/ui/button";
import { useCollection, useFirestore, useUser, useMemoFirebase, useDoc, commitBatchNonBlocking } from "@/firebase";
import { Expense, EnrichedExpense, Category, Account, Tag, UserProfile } from "@/lib/types";
import { collection, orderBy, query, doc, writeBatch, increment, limit, Query } from "firebase/firestore";
import { Plus } from "lucide-react";
import { useMemo, useState, useCallback, useEffect, useRef, Suspense } from "react";
import { ExpensesFilters, Filters } from "@/components/expenses/ExpensesFilters";
import { ExpensesSummary } from "@/components/expenses/ExpensesSummary";
import { useDebounce } from "use-debounce";
import { useSearchParams } from "next/navigation";
import { useMediaQuery } from "@/hooks/use-media-query";
import { useToast } from "@/hooks/use-toast";
import { useExpenseTotals } from "@/hooks/use-expense-totals";
import { buildListQuery, isMissingIndexError, matchesFilters, needsFullList } from "@/lib/expense-query";
import { PageHeader } from "@/components/PageHeader";
import { forgetPendingExpenses } from "@/lib/pending-expenses";

type ProcessedExpense = Omit<Expense, 'date'> & { date: Date };

const PAGE_SIZE = 50;
const NO_FIELD_FILTERS: Omit<Filters, 'dateRange'> = { type: 'all', categories: [], accounts: [], tags: [], searchQuery: '' };

const getAmountChange = (tx: { type: string; amount: number }) => (tx.type === 'income' ? tx.amount : -tx.amount);

/** Running balance per account, added up from the oldest entry. Needs the whole list. */
function withBalancesFromStart(expenses: ProcessedExpense[]): ProcessedExpense[] {
    const transactionsByAccount: Record<string, ProcessedExpense[]> = {};
    expenses.forEach(tx => {
        if (!tx.accountId) return;
        (transactionsByAccount[tx.accountId] ??= []).push(tx);
    });

    return Object.values(transactionsByAccount).flatMap(accountTransactions => {
        let running = 0;
        return accountTransactions
            .sort((a, b) => a.date.getTime() - b.date.getTime())
            .map(tx => {
                running += getAmountChange(tx);
                return { ...tx, runningBalance: running };
            });
    });
}

/** Running balance per account, taken back from the latest one. Works on a partly loaded list, newest first. */
function withBalancesFromLatest(expenses: ProcessedExpense[], latestBalances: Map<string, number>): ProcessedExpense[] {
    const running = new Map(latestBalances);
    return expenses.map(tx => {
        const balance = running.get(tx.accountId);
        if (balance === undefined) return { ...tx, runningBalance: undefined };
        running.set(tx.accountId, balance - getAmountChange(tx));
        return { ...tx, runningBalance: balance };
    });
}

function ExpensesPageContent() {
    const { user } = useUser();
    const firestore = useFirestore();
    const { toast } = useToast();
    const isMobile = useMediaQuery("(max-width: 768px)");
    const [selectedExpenseIds, setSelectedExpenseIds] = useState<string[]>([]);
    const [isDeleting, setIsDeleting] = useState(false);

    const searchParams = useSearchParams();

    const [filters, setFilters] = useState<Filters>({
        dateRange: { from: undefined, to: undefined },
        type: 'all',
        categories: [],
        accounts: [],
        tags: [],
        searchQuery: '',
    });
    
    useEffect(() => {
        const accountId = searchParams.get('accounts');
        const type = searchParams.get('type');

        setFilters(prev => ({
            ...prev,
            accounts: accountId ? [accountId] : [],
            type: (type === 'income' || type === 'expense') ? type : 'all',
        }));
    }, [searchParams]);

    
    const [debouncedSearchQuery] = useDebounce(filters.searchQuery, 300);

    const activeFilters = useMemo<Filters>(
        () => ({ ...filters, searchQuery: debouncedSearchQuery }),
        [filters, debouncedSearchQuery]
    );

    // Normally only recent entries are loaded and Firestore adds up the totals. The whole list is
    // loaded, as a fallback, for a text search or while a Firestore index is missing.
    const [isIndexMissing, setIsIndexMissing] = useState(false);
    const loadsFullList = isIndexMissing || needsFullList(activeFilters);

    const { type, accounts: accountFilter, categories: categoryFilter, tags: tagFilter, dateRange } = filters;
    const dateKey = `${dateRange.from?.getTime() ?? ''}-${dateRange.to?.getTime() ?? ''}`;
    const listKey = loadsFullList
        ? `full:${dateKey}`
        : `recent:${dateKey}:${JSON.stringify([type, accountFilter, categoryFilter, tagFilter])}`;

    const [page, setPage] = useState({ listKey, size: PAGE_SIZE });
    const pageSize = page.listKey === listKey ? page.size : PAGE_SIZE;

    const queryKeys = useRef(new WeakMap<Query, string>());
    const expensesQuery = useMemoFirebase(() => {
        if (!user) return null;
        const q = loadsFullList
            ? buildListQuery(firestore, user.uid, { ...NO_FIELD_FILTERS, dateRange })
            : query(buildListQuery(firestore, user.uid, filters), limit(pageSize));
        queryKeys.current.set(q, listKey);
        return q;
        // `listKey` stands for the filters, so an equal filter object doesn't load the list again.
    }, [user, firestore, listKey, pageSize]);
    
    const categoriesQuery = useMemoFirebase(() => user ? query(collection(firestore, `users/${user.uid}/categories`), orderBy('name', 'asc')) : null, [firestore, user]);
    const accountsQuery = useMemoFirebase(() => user ? query(collection(firestore, `users/${user.uid}/accounts`), orderBy('name', 'asc')) : null, [firestore, user]);
    const tagsQuery = useMemoFirebase(() => user ? query(collection(firestore, `users/${user.uid}/tags`), orderBy('name', 'asc')) : null, [firestore, user]);
    const userProfileRef = useMemoFirebase(() => user ? doc(firestore, 'users', user.uid) : null, [user, firestore]);

    const { data: allExpenses, isLoading: expensesLoading, error: expensesError, source: expensesSource } = useCollection<Expense>(expensesQuery);
    const { data: categories, isLoading: categoriesLoading } = useCollection<Category>(categoriesQuery);
    const { data: accounts, isLoading: accountsLoading } = useCollection<Account>(accountsQuery);
    const { data: tags, isLoading: tagsLoading } = useCollection<Tag>(tagsQuery);
    const { data: userProfile, isLoading: profileLoading } = useDoc<UserProfile>(userProfileRef);

    const handleDataChange = useCallback(() => {
        setSelectedExpenseIds([]);
    }, []);

    useEffect(() => {
        setSelectedExpenseIds([]);
    }, [listKey]);

    useEffect(() => {
        if (isMissingIndexError(expensesError)) {
            console.warn('This filter needs a Firestore index. Deploy firestore.indexes.json.', expensesError);
            setIsIndexMissing(true);
        }
    }, [expensesError]);

    // False while the entries on screen still belong to the previous filter.
    const isListCurrent = !!expensesSource && queryKeys.current.get(expensesSource) === listKey;
    const hasMore = !loadsFullList && (expensesLoading || (allExpenses?.length ?? 0) >= pageSize);
    const handleLoadMore = useCallback(() => {
        if (!expensesLoading && isListCurrent) setPage({ listKey, size: pageSize + PAGE_SIZE });
    }, [expensesLoading, isListCurrent, listKey, pageSize]);

    // Counts live changes to the loaded entries. Loading more entries changes no total.
    const [changeCount, setChangeCount] = useState(0);
    const lastSource = useRef<Query | null>(null);
    useEffect(() => {
        if (expensesSource && lastSource.current === expensesSource) setChangeCount(count => count + 1);
        lastSource.current = expensesSource;
    }, [allExpenses, expensesSource]);

    const isLoading = expensesLoading || categoriesLoading || accountsLoading || tagsLoading || profileLoading;

    const categoryMap = useMemo(() => new Map(categories?.map(c => [c.id, c])), [categories]);
    const accountMap = useMemo(() => new Map(accounts?.map(a => [a.id, a])), [accounts]);
    const tagMap = useMemo(() => new Map(tags?.map(t => [t.id, t])), [tags]);
    
    const selectedAccount = useMemo(() => {
        if (filters.accounts.length === 1 && accounts) {
            return accounts.find(acc => acc.id === filters.accounts[0]);
        }
        return undefined;
    }, [filters.accounts, accounts]);

    // Between two entries of one account there may be others that a category, tag or type filter
    // hides, so the balance after each entry is only known without those filters.
    const showsBalances = type === 'all' && categoryFilter.length === 0 && tagFilter.length === 0;
    const balanceAccountIds = useMemo(
        () => (showsBalances && !loadsFullList && isListCurrent
            ? [...new Set((allExpenses ?? []).map(tx => tx.accountId).filter(Boolean))]
            : []),
        [showsBalances, loadsFullList, isListCurrent, allExpenses]
    );

    const { totals, balanceOffsets, status: totalsStatus } = useExpenseTotals({
        firestore,
        uid: user?.uid,
        filters,
        enabled: !loadsFullList,
        changeSignals: [accounts, changeCount],
        accounts,
        balanceAccountIds,
        onMissingIndex: useCallback(() => setIsIndexMissing(true), []),
    });

    const latestBalances = useMemo(() => {
        const balances = new Map<string, number>();
        // In a date range, an entry outside it also moves the stored balance, so wait for fresh sums.
        const hasDateRange = !!(dateRange.from || dateRange.to);
        if (!balanceOffsets || !isListCurrent || (hasDateRange && totalsStatus !== 'ready')) return balances;
        balanceAccountIds.forEach(id => {
            const offset = balanceOffsets[id];
            const account = accountMap.get(id);
            if (offset !== undefined) balances.set(id, (account?.balance ?? 0) + offset);
        });
        return balances;
    }, [balanceOffsets, isListCurrent, dateRange, totalsStatus, balanceAccountIds, accountMap]);

    const filteredAndEnrichedExpenses = useMemo(() => {
        if (!allExpenses || !accounts) return [];

        const processed = allExpenses
            .filter(tx => tx.accountId)
            .map((tx): ProcessedExpense => ({ ...tx, date: (tx.date as any).toDate() }));
        const allWithBalances = loadsFullList
            ? withBalancesFromStart(processed)
            : withBalancesFromLatest(processed, latestBalances);

        return allWithBalances
            .filter(expense => matchesFilters(expense, activeFilters))
            .map((expense): EnrichedExpense => ({
                ...expense,
                category: expense.categoryId ? categoryMap.get(expense.categoryId) : undefined,
                account: expense.accountId ? accountMap.get(expense.accountId) : undefined,
                tags: expense.tagIds?.map(tagId => tagMap.get(tagId)).filter(Boolean) as Tag[] || [],
            }))
            .sort((a, b) => b.date.getTime() - a.date.getTime());

    }, [allExpenses, activeFilters, loadsFullList, latestBalances, categoryMap, accountMap, tagMap, accounts]);
    
    const handleFiltersChange = (newFilters: Filters) => {
        setFilters(newFilters);
    };

    const handleBadgeClick = (type: 'category' | 'tag' | 'account', id: string) => {
        if (type === 'category') {
            setFilters(prev => ({
                ...prev,
                categories: [id],
                tags: [],
                accounts: [],
            }));
        } else if (type === 'tag') {
            setFilters(prev => ({
                ...prev,
                tags: [id],
                categories: [],
                accounts: [],
            }));
        } else { // account
             setFilters(prev => ({
                ...prev,
                accounts: [id],
                categories: [],
                tags: [],
            }));
        }
    };
    
    const handleDeleteSelected = async (ids?: string[]) => {
        const idsToDelete = ids ?? selectedExpenseIds;
        if (!user || !firestore || idsToDelete.length === 0) return;

        setIsDeleting(true);
        try {
            const batch = writeBatch(firestore);
            const accountBalanceUpdates = new Map<string, number>();

            idsToDelete.forEach(id => {
                const expense = filteredAndEnrichedExpenses.find(e => e.id === id);
                if (expense) {
                    const expenseRef = doc(firestore, `users/${user.uid}/expenses`, id);
                    batch.delete(expenseRef);

                    if (expense.account) {
                        const amountChange = expense.type === 'income' ? -expense.amount : expense.amount;
                        accountBalanceUpdates.set(
                            expense.account.id,
                            (accountBalanceUpdates.get(expense.account.id) || 0) + amountChange
                        );
                    }
                }
            });

            accountBalanceUpdates.forEach((amountChange, accountId) => {
                const accountRef = doc(firestore, `users/${user.uid}/accounts`, accountId);
                batch.update(accountRef, { balance: increment(amountChange) });
            });

            forgetPendingExpenses(user.uid, idsToDelete);
            await commitBatchNonBlocking(batch, `users/${user.uid}/expenses`);
            toast({
                title: `${idsToDelete.length} Transaction(s) Deleted`,
                description: "The selected transactions have been removed.",
            });
            setSelectedExpenseIds([]);

        } catch (error: any) {
            toast({ variant: 'destructive', title: 'Delete Failed', description: error.message });
        } finally {
            setIsDeleting(false);
        }
    };

    return (
        <div className="w-full space-y-4 pb-24">
            <ExpensesSummary 
                expenses={filteredAndEnrichedExpenses}
                currency={userProfile?.defaultCurrency} 
                isLoading={loadsFullList ? isLoading || !isListCurrent : accountsLoading || profileLoading}
                selectedAccount={selectedAccount} 
                serverTotals={loadsFullList ? undefined : { totals, status: totalsStatus }}
            />

            <div className="space-y-2">
                <ExpensesFilters 
                    filters={filters}
                    onFiltersChange={handleFiltersChange}
                    accounts={accounts || []}
                    categories={categories || []}
                    tags={tags || []}
                />
                
                <ExpensesTable 
                    expenses={filteredAndEnrichedExpenses} 
                    isLoading={isLoading && filteredAndEnrichedExpenses.length === 0} 
                    onDataChange={handleDataChange} 
                    error={expensesError && (loadsFullList || !isMissingIndexError(expensesError)) ? 'Error loading transactions' : null}
                    onBadgeClick={handleBadgeClick}
                    selectedIds={selectedExpenseIds}
                    onSelectionChange={setSelectedExpenseIds}
                    isDeleting={isDeleting}
                    onDeleteSelected={handleDeleteSelected}
                    hasMore={hasMore}
                    onLoadMore={handleLoadMore}
                />
            </div>

             <div className="fixed bottom-6 right-6 z-10 hidden md:flex md:flex-col md:gap-3">
                <AddExpenseDialog initialType="income" onSaveSuccess={handleDataChange}>
                     <Button size="icon" className="h-14 w-14 rounded-full bg-green-600 hover:bg-green-700 text-white shadow-lg">
                        <Plus className="h-6 w-6" />
                        <span className="sr-only">Add Income</span>
                    </Button>
                </AddExpenseDialog>
                <AddExpenseDialog initialType="expense" onSaveSuccess={handleDataChange}>
                     <Button size="icon" className="h-14 w-14 rounded-full bg-destructive hover:bg-destructive/90 text-destructive-foreground shadow-lg">
                        <Plus className="h-6 w-6" />
                        <span className="sr-only">Add Expense</span>
                    </Button>
                </AddExpenseDialog>
            </div>
        </div>
    );
}

export default function ExpensesPage() {
    return (
        <Suspense fallback={null}>
            <ExpensesPageContent />
        </Suspense>
    );
}
