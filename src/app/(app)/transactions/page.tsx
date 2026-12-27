'use client';

import { PageHeader } from "@/components/PageHeader";
import { useCollection, useFirestore, useUser, useMemoFirebase } from "@/firebase";
import { Account } from "@/lib/types";
import { countExpensesByMonth, MonthCount } from "@/lib/expense-months";
import { collection } from "firebase/firestore";
import { useCallback, useEffect, useState } from "react";
import { Card, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import Link from "next/link";
import { ChevronRight, Plus, Minus } from "lucide-react";
import { AddExpenseDialog } from "@/components/expenses/AddExpenseDialog";
import { Button } from "@/components/ui/button";

export default function TransactionsByMonthPage() {
    const { user } = useUser();
    const firestore = useFirestore();

    // Adding, editing or deleting an entry changes an account balance, so this tells when to count again.
    const accountsQuery = useMemoFirebase(() => user ? collection(firestore, `users/${user.uid}/accounts`) : null, [firestore, user]);
    const { data: accounts } = useCollection<Account>(accountsQuery);

    const [months, setMonths] = useState<MonthCount[] | null>(null);
    const [hasError, setHasError] = useState(false);
    const [saveCount, setSaveCount] = useState(0);
    const handleDataChange = useCallback(() => setSaveCount(count => count + 1), []);

    useEffect(() => {
        if (!user || !firestore || !accounts) return;
        let cancelled = false;
        countExpensesByMonth(firestore, user.uid)
            .then(result => {
                if (cancelled) return;
                setMonths(result);
                setHasError(false);
            })
            .catch(error => {
                if (cancelled) return;
                console.error('Could not count transactions', error);
                setHasError(true);
            });
        return () => { cancelled = true; };
    }, [user, firestore, accounts, saveCount]);

    return (
        <div className="w-full space-y-8">
            {hasError ? (
                <p className="text-sm text-muted-foreground">Couldn't load your months. Please check your network.</p>
            ) : !months ? (
                <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
                    {Array.from({ length: 6 }).map((_, i) => (
                        <Skeleton key={i} className="h-24 w-full" />
                    ))}
                </div>
            ) : (
                <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
                    {months.map(month => (
                         <Link key={month.key} href={`/transactions/${month.year}/${month.month}`} passHref>
                            <Card className="hover:bg-accent transition-colors cursor-pointer">
                                <CardHeader className="flex flex-row items-center justify-between">
                                    <div>
                                        <CardTitle>{month.display}</CardTitle>
                                        <CardDescription>{month.count} transactions</CardDescription>
                                    </div>
                                    <ChevronRight className="h-5 w-5 text-muted-foreground" />
                                </CardHeader>
                            </Card>
                        </Link>
                    ))}
                </div>
            )}
            
            <div className="fixed bottom-6 right-6 z-10 hidden md:flex md:flex-col md:gap-3">
                <AddExpenseDialog initialType="income" onSaveSuccess={handleDataChange}>
                     <Button size="icon" className="h-14 w-14 rounded-full bg-green-600 hover:bg-green-700 text-white shadow-lg">
                        <Plus className="h-6 w-6" />
                        <span className="sr-only">Add Income</span>
                    </Button>
                </AddExpenseDialog>
                <AddExpenseDialog initialType="expense" onSaveSuccess={handleDataChange}>
                     <Button size="icon" className="h-14 w-14 rounded-full bg-destructive hover:bg-destructive/90 text-destructive-foreground shadow-lg">
                        <Minus className="h-6 w-6" />
                        <span className="sr-only">Add Expense</span>
                    </Button>
                </AddExpenseDialog>
            </div>
        </div>
    );
}
