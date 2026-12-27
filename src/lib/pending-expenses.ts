import { collection, doc, Firestore, increment, runTransaction, serverTimestamp, Timestamp, WriteBatch } from 'firebase/firestore';
import { addExpenseMirrorToBatch } from '@/lib/shared-space';

/**
 * Entries saved in the expense form that the server hasn't confirmed yet.
 *
 * Firestore already queues writes while offline, but only in memory: if the phone closes the app
 * before the connection is back, they are gone. A copy is kept in localStorage until the server
 * confirms the write, and the next session finishes whatever an earlier one left behind.
 */
export type PendingExpenseValues = {
  type: 'expense' | 'income';
  amount: number;
  date: Date;
  accountId: string;
  categoryId?: string;
  description?: string;
  tagIds?: string[];
};

/** A debt record made together with a new entry. It gets the entry's id, so it can't be made twice. */
export type NewDebt = Pick<PendingExpenseValues, 'amount' | 'date' | 'description'> & {
  personName: string;
  type: 'lent' | 'borrowed';
};

type StoredExpense = {
  token: string;
  session: string;
  expenseId: string;
  // The server may not have this entry yet.
  isNew: boolean;
  // What the entry should end up as. null: deleted.
  values: (Omit<PendingExpenseValues, 'date'> & { date: number }) | null;
  linkedSpaceIds: string[];
  debt?: Omit<NewDebt, 'date'> & { date: number };
  savedAt: number;
};

const randomId = () => Math.random().toString(36).slice(2) + Date.now().toString(36);
const SESSION = randomId();
const sessionLock = (session: string) => `expensewise-session-${session}`;
const keyPrefix = (uid: string) => `expensewise-pending:${uid}:`;
const signedAmount = (entry: { type: string; amount: number }) => entry.type === 'income' ? entry.amount : -entry.amount;

let holdsSessionLock = false;
/** Held for as long as this session lives, so another tab can tell that its writes are still on their way. */
function holdSessionLock() {
  if (holdsSessionLock || !navigator.locks) return;
  holdsSessionLock = true;
  navigator.locks.request(sessionLock(SESSION), () => new Promise<void>(() => {})).catch(() => {});
}

function read(key: string): StoredExpense | null {
  try {
    return JSON.parse(localStorage.getItem(key) || 'null');
  } catch {
    return null;
  }
}

/** The document a new debt record is saved as, like the ones added on the Debts screen. */
export function newDebtDocument(uid: string, expenseId: string, debt: NewDebt) {
  return {
    id: expenseId,
    userId: uid,
    personName: debt.personName,
    amount: debt.amount,
    type: debt.type,
    description: debt.description || '',
    date: Timestamp.fromDate(debt.date),
    status: 'pending',
    createdAt: serverTimestamp(),
  };
}

/** Call right before the write is sent. Returns a function to call once the server has answered. */
export function rememberPendingExpense(
  uid: string,
  expenseId: string,
  entry: { isNew: boolean; values: PendingExpenseValues | null; linkedSpaceIds?: string[]; debt?: NewDebt }
): () => void {
  const key = keyPrefix(uid) + expenseId;
  const token = randomId();
  try {
    holdSessionLock();
    const earlier = read(key);
    const stored: StoredExpense = {
      token,
      session: SESSION,
      expenseId,
      isNew: entry.isNew || !!earlier?.isNew,
      values: entry.values && { ...entry.values, date: entry.values.date.getTime() },
      linkedSpaceIds: entry.linkedSpaceIds ?? earlier?.linkedSpaceIds ?? [],
      debt: entry.debt ? { ...entry.debt, date: entry.debt.date.getTime() } : earlier?.debt,
      savedAt: Date.now(),
    };
    localStorage.setItem(key, JSON.stringify(stored));
  } catch (error) {
    // Storage is full or blocked. The write itself still goes ahead.
    console.warn('Could not keep a copy of the unsent entry', error);
  }
  return () => {
    // A later change to the same entry has its own copy, which has to stay.
    if (read(key)?.token === token) localStorage.removeItem(key);
  };
}

/** For entries deleted outside the form, so an unsent copy doesn't bring them back. */
export function forgetPendingExpenses(uid: string, expenseIds: string[]) {
  expenseIds.forEach(id => localStorage.removeItem(keyPrefix(uid) + id));
}

/**
 * Brings one entry to its stored state. The balance change is worked out from what the server has
 * now, so nothing is counted twice when the write had arrived after all or this runs again.
 */
async function finish(firestore: Firestore, uid: string, stored: StoredExpense) {
  const expenseRef = doc(collection(firestore, `users/${uid}/expenses`), stored.expenseId);
  await runTransaction(firestore, async transaction => {
    const snapshot = await transaction.get(expenseRef);
    const current = snapshot.exists() ? snapshot.data() as { type: string; amount: number; accountId?: string } : null;
    const { values } = stored;
    // Deleted already, or an edit of an entry that has been deleted since.
    if (!current && (!values || !stored.isNew)) return;

    const changes = new Map<string, number>();
    const change = (accountId: string | undefined, amount: number) => {
      if (accountId) changes.set(accountId, (changes.get(accountId) ?? 0) + amount);
    };
    if (current) change(current.accountId, -signedAmount(current));
    if (values) change(values.accountId, signedAmount(values));

    const accounts = await Promise.all([...changes.keys()].map(id => transaction.get(doc(firestore, `users/${uid}/accounts`, id))));
    accounts.forEach(account => {
      const amount = changes.get(account.id)!;
      if (account.exists() && amount !== 0) transaction.update(account.ref, { balance: increment(amount) });
    });

    if (!values) {
      transaction.delete(expenseRef);
      return;
    }
    const data = { ...values, date: Timestamp.fromMillis(values.date), updatedAt: serverTimestamp() };
    if (current) {
      transaction.update(expenseRef, data);
      return;
    }
    transaction.set(expenseRef, { ...data, id: stored.expenseId, userId: uid, createdAt: Timestamp.fromMillis(stored.savedAt) });
    if (stored.debt) {
      const debt = { ...stored.debt, date: new Date(stored.debt.date) };
      transaction.set(doc(firestore, `users/${uid}/debts`, stored.expenseId), newDebtDocument(uid, stored.expenseId, debt));
    }
    stored.linkedSpaceIds.forEach(spaceId => addExpenseMirrorToBatch(transaction as unknown as WriteBatch, firestore, spaceId, {
      id: stored.expenseId,
      userId: uid,
      amount: values.amount,
      description: values.description,
      date: data.date,
    }));
  });
}

const isOfflineError = (error: any) => error?.code === 'unavailable' || error?.code === 'deadline-exceeded' || /offline/i.test(error?.message ?? '');

/** Sends what earlier sessions could not. Entries of this session, or of another open tab, are left to it. */
export async function finishPendingExpenses(firestore: Firestore, uid: string) {
  let synced = 0;
  let failed = 0;
  const keys = Object.keys(localStorage).filter(key => key.startsWith(keyPrefix(uid)));

  for (const key of keys) {
    const stored = read(key);
    if (!stored || stored.session === SESSION) continue;

    const run = async () => {
      // Another tab may have finished it in the meantime.
      if (read(key)?.token !== stored.token) return;
      try {
        await finish(firestore, uid, stored);
        if (read(key)?.token === stored.token) localStorage.removeItem(key);
        synced++;
      } catch (error) {
        if (isOfflineError(error)) return;
        console.error('Could not send a saved entry', error);
        failed++;
      }
    };
    if (navigator.locks) {
      await navigator.locks.request(sessionLock(stored.session), { ifAvailable: true }, lock => lock ? run() : undefined);
    } else {
      await run();
    }
  }
  return { synced, failed };
}
