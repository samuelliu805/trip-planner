import type { DurableOutbox, OutboxOperation } from "../editing/outbox";
import { isTransientReadFailure } from "../../platform/transient-read.ts";

/** Plan and route writes can be confirmed before their workspace refresh completes. */
export function workspaceReadRecovery(
  queue: DurableOutbox,
  apply: (op: OutboxOperation) => Promise<void>,
) {
  // A storage event can resume the account repeatedly. Only retry an existing
  // network failure once per owner, and only with a durable server response.
  const resumed = new Set<string>();
  return () => {
    for (const op of queue.operations) {
      if (op.ack === undefined) continue;
      if (op.status === "failed" && isTransientReadFailure(op.error) && !resumed.has(op.id)) {
        resumed.add(op.id);
        // The outbox replays the stored response without resending the write,
        // then records completion so other queues can release dependent edits.
        queue.retry(op.id);
      } else if (op.status === "acknowledged") {
        void apply(op).catch(() => {
          /* The response remains recoverable on the next resume. */
        });
      }
    }
  };
}
