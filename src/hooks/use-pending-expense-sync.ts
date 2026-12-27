'use client';

import { useEffect } from 'react';
import { Firestore } from 'firebase/firestore';
import { useToast } from '@/hooks/use-toast';
import { finishPendingExpenses } from '@/lib/pending-expenses';

/** Sends entries that were saved offline before the app was closed, on opening and on coming back online. */
export function usePendingExpenseSync(firestore: Firestore | null, uid: string | undefined) {
  const { toast } = useToast();

  useEffect(() => {
    if (!firestore || !uid) return;
    let isRunning = false;

    const sync = async () => {
      if (isRunning || navigator.onLine === false) return;
      isRunning = true;
      try {
        const { synced, failed } = await finishPendingExpenses(firestore, uid);
        if (failed > 0) {
          toast({ variant: 'destructive', title: 'Offline changes not synced', description: `${failed} saved change(s) could not be sent. They are kept on this device.` });
        } else if (synced > 0) {
          toast({ title: 'Offline changes synced', description: `${synced} change(s) saved earlier are now up to date.` });
        }
      } finally {
        isRunning = false;
      }
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') sync();
    };

    sync();
    window.addEventListener('online', sync);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('online', sync);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [firestore, uid, toast]);
}
