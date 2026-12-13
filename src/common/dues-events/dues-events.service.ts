import { Global, Injectable, Logger, Module } from '@nestjs/common';

/**
 * TAFSD-729: "this student's dues may have just reached zero".
 *
 * Money paths (counter deposit, family credit, UBL, Meezan, waiver, discount)
 * emit this after their transaction commits; the voucher Run listens and issues
 * a held student's voucher. A plain in-process bus keeps the money modules free
 * of any dependency on the Run module (which itself depends on bulk jobs and
 * vouchers), so no forwardRef cycle is needed.
 *
 * Emitting never throws and never delays the caller: listeners run on the next
 * tick and their errors are logged. A 15-minute sweep in the Run module catches
 * anything a listener missed.
 */
export type DuesSource = 'DEPOSIT' | 'FAMILY_CREDIT' | 'UBL' | 'MEEZAN' | 'WAIVER' | 'DISCOUNT';

export interface DuesMayHaveClearedEvent {
    studentId: number;
    source: DuesSource;
    depositId?: number | null;
    actor?: string | null;
}

type Listener = (event: DuesMayHaveClearedEvent) => Promise<unknown> | unknown;

@Injectable()
export class DuesEventsService {
    private readonly logger = new Logger(DuesEventsService.name);
    private readonly listeners: Listener[] = [];

    subscribe(listener: Listener): void {
        this.listeners.push(listener);
    }

    /** Fire-and-forget. Never throws. */
    emit(event: DuesMayHaveClearedEvent): void {
        if (!event || !Number.isFinite(event.studentId)) return;
        for (const listener of this.listeners) {
            setImmediate(() => {
                Promise.resolve()
                    .then(() => listener(event))
                    .catch((err) =>
                        this.logger.error(
                            `Dues listener failed for cc ${event.studentId} (${event.source}): ${(err as Error)?.message ?? err}`,
                        ),
                    );
            });
        }
    }
}

@Global()
@Module({
    providers: [DuesEventsService],
    exports: [DuesEventsService],
})
export class DuesEventsModule {}
