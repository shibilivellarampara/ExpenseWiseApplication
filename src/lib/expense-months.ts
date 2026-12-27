import {
  collection,
  getCountFromServer,
  getDocsFromServer,
  limit,
  orderBy,
  query,
  waitForPendingWrites,
  where,
  Firestore,
  OrderByDirection,
  Timestamp,
} from 'firebase/firestore';
import { addMonths, differenceInCalendarMonths, format, startOfMonth } from 'date-fns';

// An entry with a wrong date, such as 1970, must not cause hundreds of empty counts.
const MAX_PARALLEL_MONTHS = 240;

export interface MonthCount {
  key: string;
  display: string;
  year: string;
  month: string;
  count: number;
}

/** Months that have entries, newest first, counted by Firestore without loading the entries. */
export async function countExpensesByMonth(firestore: Firestore, uid: string): Promise<MonthCount[]> {
  const expenses = collection(firestore, `users/${uid}/expenses`);
  await waitForPendingWrites(firestore);

  const firstDate = async (direction: OrderByDirection, before?: Date) => {
    const snapshot = await getDocsFromServer(
      query(
        expenses,
        ...(before ? [where('date', '<', Timestamp.fromDate(before))] : []),
        orderBy('date', direction),
        limit(1)
      )
    );
    return snapshot.empty ? null : (snapshot.docs[0].data().date as Timestamp).toDate();
  };
  const [oldest, newest] = await Promise.all([firstDate('asc'), firstDate('desc')]);
  if (!oldest || !newest) return [];

  const months: Date[] = [];
  if (differenceInCalendarMonths(newest, oldest) < MAX_PARALLEL_MONTHS) {
    for (let month = startOfMonth(newest); month >= startOfMonth(oldest); month = addMonths(month, -1)) {
      months.push(month);
    }
  } else {
    // Step from one month with entries to the next.
    for (let date: Date | null = newest; date; date = await firstDate('desc', startOfMonth(date))) {
      months.push(startOfMonth(date));
    }
  }

  const counts = await Promise.all(
    months.map(async month => {
      const snapshot = await getCountFromServer(
        query(
          expenses,
          where('date', '>=', Timestamp.fromDate(month)),
          where('date', '<', Timestamp.fromDate(addMonths(month, 1)))
        )
      );
      return snapshot.data().count;
    })
  );

  return months
    .map((month, index) => ({
      key: format(month, 'yyyy-MM'),
      display: format(month, 'MMMM yyyy'),
      year: format(month, 'yyyy'),
      month: format(month, 'MM'),
      count: counts[index],
    }))
    .filter(({ count }) => count > 0);
}
