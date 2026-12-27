'use client';
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import type { EnrichedExpense, UserProfile } from "@/lib/types";
import { Skeleton } from "@/components/ui/skeleton";
import { Edit, Trash2, X, Loader2, Check, AlertCircle, Inbox, Clock, ListChecks, MoreVertical } from "lucide-react";
import { useDoc, useFirestore, useUser, useMemoFirebase } from "@/firebase";
import { doc } from "firebase/firestore";
import { getCurrencySymbol } from "@/lib/currencies";
import { useEffect, useMemo, useRef, useState, useCallback } from "react";
import { cn, formatAmount, generateColorStyle } from "@/lib/utils";
import { AddExpenseDialog } from "./AddExpenseDialog";
import { Button } from "@/components/ui/button";
import { useVirtualizer } from '@tanstack/react-virtual';
import { renderIcon } from '@/lib/render-icon';
import { format, isToday, isYesterday } from 'date-fns';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";

interface ExpensesTableProps {
  expenses: EnrichedExpense[];
  isLoading?: boolean;
  onDataChange: () => void;
  error?: string | null;
  onBadgeClick?: (type: 'category' | 'tag' | 'account', id: string) => void;
  selectedIds: string[];
  onSelectionChange: (ids: string[]) => void;
  isDeleting: boolean;
  onDeleteSelected: (ids?: string[]) => void;
  /** Older entries exist that are not in `expenses` yet. */
  hasMore?: boolean;
  onLoadMore?: () => void;
}

type VirtualRowData =
  // `dailyTotal` is null while some of that day's entries are not loaded yet.
  | { type: 'header'; label: string; key: string; dailyTotal: number | null }
  | { type: 'expense'; expense: EnrichedExpense };

function GroupedExpenseList({ expenses, currencySymbol, onDataChange, viewMode, onBadgeClick, selectedIds, onSelectionChange, onDeleteSelected, isDeleting, hasMore = false, onLoadMore }: { expenses: EnrichedExpense[], currencySymbol: string, onDataChange: () => void; viewMode: 'normal' | 'compact', onBadgeClick?: (type: 'category' | 'tag' | 'account', id: string) => void; selectedIds: string[]; onSelectionChange: (ids: string[]) => void; isDeleting: boolean; onDeleteSelected: (ids?: string[]) => void; hasMore?: boolean; onLoadMore?: () => void; }) {
    
    const [focusedId, setFocusedId] = useState<string | null>(null);
    const [editingExpense, setEditingExpense] = useState<EnrichedExpense | null>(null);
    const [expandedTagRows, setExpandedTagRows] = useState<Set<string>>(new Set());
    const parentRef = useRef<HTMLDivElement>(null);

    const handleSelection = (id: string) => {
        const newSelectedIds = selectedIds.includes(id)
            ? selectedIds.filter(i => i !== id)
            : [...selectedIds, id];
        onSelectionChange(newSelectedIds);
    };

    const handleIconClick = (e: React.MouseEvent, id: string) => {
        e.stopPropagation();
        e.preventDefault();
        
        if (selectedIds.length > 0) {
            handleSelection(id);
            return;
        }

        setFocusedId(prev => prev === id ? null : id);
    };

    const handleRowClick = (e: React.MouseEvent, expense: EnrichedExpense) => {
        if (selectedIds.length > 0) {
            e.stopPropagation();
            e.preventDefault();
            handleSelection(expense.id);
            return;
        }
        
        if (focusedId) {
            setFocusedId(null);
        }
    };

    const handleBadgeClickInternal = (e: React.MouseEvent, type: 'category' | 'tag' | 'account', id: string) => {
        e.stopPropagation();
        e.preventDefault();
        onBadgeClick?.(type, id);
    };

    const toggleTagsExpand = (e: React.MouseEvent, id: string) => {
        e.stopPropagation();
        e.preventDefault();
        setExpandedTagRows(prev => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });
    };

    const allRows = useMemo((): VirtualRowData[] => {
        const rows: VirtualRowData[] = [];
        const dailyTotals: Record<string, number> = {};
        expenses.forEach(expense => {
            const dateLabel = isToday(expense.date) 
                ? "Today" 
                : isYesterday(expense.date) 
                    ? "Yesterday" 
                    : format(expense.date, 'dd MMMM yyyy');
            
            const amountChange = expense.type === 'income' ? expense.amount : -expense.amount;
            dailyTotals[dateLabel] = (dailyTotals[dateLabel] || 0) + amountChange;
        });

        let lastDateLabel = "";
        expenses.forEach(expense => {
            const dateLabel = isToday(expense.date) 
                ? "Today" 
                : isYesterday(expense.date) 
                    ? "Yesterday" 
                    : format(expense.date, 'dd MMMM yyyy');
            
            if (dateLabel !== lastDateLabel) {
                rows.push({ 
                    type: 'header', 
                    label: dateLabel, 
                    dailyTotal: dailyTotals[dateLabel],
                    key: `header-${dateLabel}` 
                });
                lastDateLabel = dateLabel;
            }
            rows.push({ type: 'expense', expense });
        });

        if (hasMore) {
            for (let i = rows.length - 1; i >= 0; i--) {
                const row = rows[i];
                if (row.type === 'header') {
                    row.dailyTotal = null;
                    break;
                }
            }
        }
        return rows;
    }, [expenses, hasMore]);

    const firstTransactionId = useMemo(() => {
        const first = allRows.find(row => row.type === 'expense');
        return (first && 'expense' in first) ? first.expense.id : null;
    }, [allRows]);

    const rowVirtualizer = useVirtualizer({
        count: allRows.length,
        getScrollElement: () => parentRef.current,
        estimateSize: (index) => {
            const row = allRows[index];
            if (row && row.type === 'header') return 36;
            return viewMode === 'compact' ? 85 : 115;
        },
        overscan: 10,
    });

    const visibleRows = rowVirtualizer.getVirtualItems();
    const lastVisibleIndex = visibleRows.length > 0 ? visibleRows[visibleRows.length - 1].index : -1;
    useEffect(() => {
        if (hasMore && lastVisibleIndex >= allRows.length - 1) onLoadMore?.();
    }, [hasMore, lastVisibleIndex, allRows.length, onLoadMore]);
    
    return (
        <div className="relative">
            {selectedIds.length > 0 && (
                <div className="sticky top-0 z-30 bg-card/95 backdrop-blur-md p-3 rounded-2xl border border-border shadow-xl flex justify-between items-center mb-4 transition-all animate-in slide-in-from-top-4">
                    <div className="flex items-center gap-3 pl-2 text-foreground">
                        <div className="h-5 w-5 rounded-full bg-primary/10 text-primary flex items-center justify-center">
                            <Check className="h-3 w-3" />
                        </div>
                        <span className="font-bold text-sm uppercase tracking-widest">{selectedIds.length} Selected</span>
                    </div>
                    <div className="flex items-center gap-2">
                         <AlertDialog>
                            <AlertDialogTrigger asChild>
                                <Button variant="destructive" size="sm" className="h-9 px-4 rounded-xl" disabled={selectedIds.length === 0 || isDeleting}>
                                    <Trash2 className="mr-2 h-4 w-4" />
                                    Delete
                                </Button>
                            </AlertDialogTrigger>
                            <AlertDialogContent className="rounded-[24px]">
                                <AlertDialogHeader>
                                    <AlertDialogTitle>Are you sure?</AlertDialogTitle>
                                    <AlertDialogDescription>This will permanently delete {selectedIds.length} transaction(s).</AlertDialogDescription>
                                </AlertDialogHeader>
                                <AlertDialogFooter>
                                    <AlertDialogCancel onClick={(e) => e.stopPropagation()}>Cancel</AlertDialogCancel>
                                    <AlertDialogAction onClick={() => onDeleteSelected()} className="bg-destructive hover:bg-destructive/90">
                                        {isDeleting ? <Loader2 className="h-4 w-4 animate-spin"/> : "Confirm Delete"}
                                    </AlertDialogAction>
                                </AlertDialogFooter>
                            </AlertDialogContent>
                         </AlertDialog>
                        <Button variant="ghost" size="sm" className="h-9 px-4 text-muted-foreground hover:text-foreground" onClick={() => { onSelectionChange([]); }}>Cancel</Button>
                    </div>
                </div>
            )}
             <div ref={parentRef} style={{ height: `calc(100dvh - 140px)`, overflow: 'auto' }} className="no-scrollbar pr-1">
                <div
                    style={{
                        height: `${rowVirtualizer.getTotalSize()}px`,
                        width: '100%',
                        position: 'relative',
                    }}
                >
                    {rowVirtualizer.getVirtualItems().map(virtualItem => {
                        const row = allRows[virtualItem.index];
                        
                        if (row.type === 'header') {
                            return (
                                <div
                                    key={virtualItem.key}
                                    data-index={virtualItem.index}
                                    style={{
                                        position: 'absolute',
                                        top: 0,
                                        left: 0,
                                        width: '100%',
                                        transform: `translateY(${virtualItem.start}px)`,
                                    }}
                                    className="pt-2 pb-1 px-1 flex items-center gap-3"
                                >
                                    <h3 className="text-[10px] font-bold uppercase tracking-[0.2em] text-muted-foreground/50">
                                        {row.label}
                                    </h3>
                                    {row.dailyTotal !== null && <Badge variant="secondary" className={cn(
                                        "h-5 text-[9px] font-bold px-2 rounded-full border-none shrink-0",
                                        row.dailyTotal >= 0 ? "bg-primary/10 text-primary" : "bg-destructive/10 text-destructive"
                                    )}>
                                        {row.dailyTotal >= 0 ? '+' : '-'}{currencySymbol}{formatAmount(Math.abs(row.dailyTotal))}
                                    </Badge>}
                                </div>
                            );
                        }

                        const isFocused = focusedId === row.expense.id;
                        const isSelected = selectedIds.includes(row.expense.id);
                        const isTagsExpanded = expandedTagRows.has(row.expense.id);
                        const isFirstTransaction = row.expense.id === firstTransactionId;

                        return (
                            <div
                                key={virtualItem.key}
                                data-index={virtualItem.index}
                                style={{
                                    position: 'absolute',
                                    top: 0,
                                    left: 0,
                                    width: '100%',
                                    transform: `translateY(${virtualItem.start}px)`,
                                }}
                            >
                                <div 
                                    onClick={(e) => handleRowClick(e, row.expense)}
                                    className={cn(
                                        "flex items-center gap-4 transition-all duration-200 mb-2 p-4 rounded-[18px] bg-card border border-border/40 group relative cursor-pointer",
                                        "shadow-md",
                                        isSelected ? "bg-primary/5 ring-1 ring-primary/30" : "hover:shadow-lg",
                                        isFocused && "ring-1 ring-primary/20 bg-primary/[0.02]",
                                        isFirstTransaction && "shadow-[0_-8px_24px_rgba(0,0,0,0.06),0_8px_24px_rgba(0,0,0,0.08)]"
                                    )}
                                >
                                    <button
                                        onClick={(e) => handleIconClick(e, row.expense.id)}
                                        className={cn(
                                            "flex-shrink-0 rounded-full flex items-center justify-center transition-all",
                                            viewMode === 'compact' ? 'w-10 h-10' : 'w-12 h-12',
                                            row.expense.type === 'income' ? 'bg-primary/10 text-primary' : 'bg-muted text-muted-foreground',
                                            isSelected ? 'bg-primary text-primary-foreground' : 'hover:scale-110 active:scale-95'
                                        )}
                                    >
                                        {isSelected ? (
                                            <Check className="h-5 w-5" />
                                        ) : (
                                            renderIcon(row.expense.category?.icon, viewMode === 'compact' ? 'h-5 w-5' : 'h-6 w-6')
                                        )}
                                    </button>

                                    <div className="flex-grow min-w-0">
                                        <div className="flex justify-between items-start">
                                            <div className="min-w-0">
                                                <h4 className="font-bold text-sm truncate tracking-tight text-foreground/90">
                                                    {row.expense.description || (row.expense.type === 'income' ? 'Income' : row.expense.category?.name || 'Transaction')}
                                                </h4>
                                                <div className="flex items-center gap-1.5 mt-0.5">
                                                    <button 
                                                        onClick={(e) => row.expense.account && handleBadgeClickInternal(e, 'account', row.expense.account.id)}
                                                        className="text-[11px] font-bold text-muted-foreground/60 uppercase tracking-widest hover:text-primary transition-colors"
                                                    >
                                                        {row.expense.account?.name}
                                                    </button>
                                                    <span className="opacity-30 text-[11px] font-bold text-muted-foreground/60">•</span>
                                                    <span className="text-[11px] font-bold text-muted-foreground/60 flex items-center gap-1">
                                                        <Clock className="h-2.5 w-2.5" />
                                                        {row.expense.date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                                                    </span>
                                                </div>
                                            </div>
                                            <div className="text-right flex flex-col items-end min-w-[100px] justify-center h-full">
                                                {isFocused ? (
                                                    <div className="flex items-center gap-1.5 animate-in fade-in zoom-in-95" onClick={(e) => e.stopPropagation()}>
                                                        <Button 
                                                            variant="outline" 
                                                            size="icon" 
                                                            className={cn(
                                                                "h-8 w-8 rounded-full border-primary/20 text-primary hover:bg-primary/5 shadow-none",
                                                                isSelected && "bg-primary text-primary-foreground border-none"
                                                            )}
                                                            onClick={(e) => {
                                                                e.stopPropagation();
                                                                handleSelection(row.expense.id);
                                                            }}
                                                        >
                                                            <ListChecks className="h-3.5 w-3.5" />
                                                        </Button>
                                                        {selectedIds.length < 2 && (
                                                            <Button 
                                                                variant="outline" 
                                                                size="icon" 
                                                                className="h-8 w-8 rounded-full border-primary/20 text-primary hover:bg-primary/5 shadow-none"
                                                                onClick={(e) => { e.stopPropagation(); setEditingExpense(row.expense); }}
                                                            >
                                                                <Edit className="h-3.5 w-3.5" />
                                                            </Button>
                                                        )}
                                                        <AlertDialog>
                                                            <AlertDialogTrigger asChild>
                                                                <Button 
                                                                    variant="outline" 
                                                                    size="icon" 
                                                                    className="h-8 w-8 rounded-full border-destructive/20 text-destructive hover:bg-destructive/5 shadow-none"
                                                                    onClick={(e) => e.stopPropagation()}
                                                                >
                                                                    <Trash2 className="h-3.5 w-3.5" />
                                                                </Button>
                                                            </AlertDialogTrigger>
                                                            <AlertDialogContent className="rounded-[24px]" onClick={(e) => e.stopPropagation()}>
                                                                <AlertDialogHeader>
                                                                    <AlertDialogTitle>Delete transaction?</AlertDialogTitle>
                                                                    <AlertDialogDescription>This will remove the record and update your account balance. This action cannot be undone.</AlertDialogDescription>
                                                                </AlertDialogHeader>
                                                                <AlertDialogFooter>
                                                                    <AlertDialogCancel onClick={(e) => e.stopPropagation()}>Cancel</AlertDialogCancel>
                                                                    <AlertDialogAction
                                                                        onClick={(e) => {
                                                                            e.stopPropagation();
                                                                            onDeleteSelected([row.expense.id]);
                                                                        }}
                                                                        className="bg-destructive hover:bg-destructive/90"
                                                                    >
                                                                        Delete
                                                                    </AlertDialogAction>
                                                                </AlertDialogFooter>
                                                            </AlertDialogContent>
                                                        </AlertDialog>
                                                    </div>
                                                ) : (
                                                    <>
                                                        <p className={cn('font-bold text-[15px] leading-none', row.expense.type === 'income' ? 'text-primary' : 'text-destructive')}>
                                                            {row.expense.type === 'income' ? '+' : '-'}{currencySymbol}{formatAmount(row.expense.amount)}
                                                        </p>
                                                        {typeof row.expense.runningBalance === 'number' && (
                                                            <p className="text-[10px] font-bold text-muted-foreground/60 mt-1.5 tracking-tighter">
                                                                Bal: {currencySymbol}{formatAmount(row.expense.runningBalance)}
                                                            </p>
                                                        )}
                                                    </>
                                                )}
                                            </div>
                                        </div>
                                        
                                        <div className="flex flex-wrap items-center gap-1.5 pt-2">
                                            {row.expense.category && (
                                                <Badge 
                                                    variant="secondary" 
                                                    onClick={(e) => handleBadgeClickInternal(e, 'category', row.expense.category!.id)}
                                                    className="h-5 px-2 bg-muted/50 text-muted-foreground hover:bg-primary/10 hover:text-primary transition-colors cursor-pointer text-[9px] font-bold uppercase tracking-widest border-none"
                                                >
                                                    {row.expense.category.name}
                                                </Badge>
                                            )}

                                            {(() => {
                                                const tags = row.expense.tags || [];
                                                const tagsToShow = isTagsExpanded ? tags : tags.slice(0, 2);
                                                const hasMore = !isTagsExpanded && tags.length > 2;

                                                return (
                                                    <>
                                                        {tagsToShow.map(tag => (
                                                            <Badge 
                                                                key={tag.id} 
                                                                variant="outline" 
                                                                onClick={(e) => handleBadgeClickInternal(e, 'tag', tag.id)}
                                                                style={generateColorStyle(tag.name)} 
                                                                className="badge-colorful text-[9px] px-2 h-5 font-bold uppercase cursor-pointer hover:opacity-80 transition-opacity border-none"
                                                            >
                                                                {tag.name}
                                                            </Badge>
                                                        ))}
                                                        {hasMore && (
                                                            <Badge 
                                                                variant="outline" 
                                                                className="h-5 px-1.5 text-[9px] font-bold text-muted-foreground border-none bg-muted/30 cursor-pointer hover:bg-muted/50 transition-colors"
                                                                onClick={(e) => toggleTagsExpand(e, row.expense.id)}
                                                            >
                                                                +{tags.length - 2}
                                                            </Badge>
                                                        )}
                                                        {isTagsExpanded && tags.length > 2 && (
                                                            <Badge 
                                                                variant="outline"
                                                                className="h-5 px-1.5 text-[9px] font-bold text-muted-foreground border-none bg-muted/30 cursor-pointer hover:bg-muted/50 transition-colors"
                                                                onClick={(e) => toggleTagsExpand(e, row.expense.id)}
                                                            >
                                                                <X className="h-2 w-2" />
                                                            </Badge>
                                                        )}
                                                    </>
                                                );
                                            })()}
                                        </div>
                                    </div>
                                </div>
                            </div>
                        )
                    })}
                </div>
            </div>
            
            {/* Lifted Edit Dialog ensures it doesn't unmount on list updates */}
            {editingExpense && (
                <AddExpenseDialog 
                    expenseToEdit={editingExpense} 
                    onSaveSuccess={() => { onDataChange(); setEditingExpense(null); }}
                    open={!!editingExpense}
                    onOpenChange={(open) => !open && setEditingExpense(null)}
                >
                    <span className="hidden" />
                </AddExpenseDialog>
            )}
        </div>
    );
}

export function ExpensesTable({ expenses, isLoading, onDataChange, error, onBadgeClick, selectedIds, onSelectionChange, isDeleting, onDeleteSelected, hasMore, onLoadMore }: ExpensesTableProps) {
  const { user } = useUser();
  const firestore = useFirestore();
  const userProfileRef = useMemoFirebase(() => user ? doc(firestore, 'users', user.uid) : null, [user, firestore]);
  const { data: userProfile } = useDoc<UserProfile>(userProfileRef);
  const currencySymbol = getCurrencySymbol(userProfile?.defaultCurrency);
  const viewMode = userProfile?.dashboardSettings?.transactionViewMode || 'normal';
  
  if (isLoading) {
    return (
        <div className="space-y-3">
            {Array.from({ length: 5 }).map((_, i) => (
                <Skeleton key={i} className="h-20 w-full rounded-[18px]" />
            ))}
        </div>
    )
  }

  if (error) {
    return (
        <Card className="rounded-[20px] border-none shadow-sm bg-card">
            <CardContent className="flex flex-col items-center justify-center p-12 text-center text-destructive">
               <AlertCircle className="h-12 w-12 mb-4 opacity-50" />
               <h3 className="font-bold">Connection Lost</h3>
               <p className="text-sm text-muted-foreground mt-1">We couldn't load your transactions. Please check your network.</p>
            </CardContent>
        </Card>
    );
  }

  if (expenses.length === 0) {
    return (
       <div className="flex flex-col items-center justify-center text-center p-16 border-2 border-dashed rounded-[24px] bg-card/50">
          <Inbox className="h-12 w-12 mb-4 text-muted-foreground/30" />
          <h3 className="text-lg font-bold text-foreground/80">Clear Skies</h3>
          <p className="text-sm text-muted-foreground mt-1">No transactions found for the selected filters.</p>
       </div>
    );
  }

  return <GroupedExpenseList expenses={expenses} currencySymbol={currencySymbol} onDataChange={onDataChange} viewMode={viewMode} onBadgeClick={onBadgeClick} selectedIds={selectedIds} onSelectionChange={onSelectionChange} isDeleting={isDeleting} onDeleteSelected={onDeleteSelected} hasMore={hasMore} onLoadMore={onLoadMore} />;
}