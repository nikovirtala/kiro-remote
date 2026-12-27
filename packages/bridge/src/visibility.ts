/**
 * The visibility timeout of one message of the command queue, set by the function that holds it.
 *
 * A command that fails comes back from the queue when its visibility timeout ends: 15 minutes for
 * this queue, set on the queue. A delete that Kiro did not confirm is tried again sooner than that
 * at first (docs/design/delete-during-a-turn.md, 5.5), so the function that holds the message sets
 * its timeout to the wait it wants before it reports the failure. The Lambda event source does not
 * delete or reset a message that the function reports as failed, so the timeout set here is the one
 * that counts (checked on the AWS Emulator, docs/deploy.md). When the call fails, the message comes
 * back after the queue's 15 minutes, as every failed command does.
 */

import { ChangeMessageVisibilityCommand, type SQSClient } from "@aws-sdk/client-sqs";

/** Sets how long a message that a function holds stays hidden. */
export interface MessageVisibility {
  /** Throws when the queue does not take it (the receipt handle is no longer valid, or the call failed). */
  set(receiptHandle: string, seconds: number): Promise<void>;
}

/** {@link MessageVisibility} for the command queue, over SQS `ChangeMessageVisibility`. */
export class SqsMessageVisibility implements MessageVisibility {
  private readonly sqs: SQSClient;
  private readonly queueUrl: string;

  constructor(deps: { sqs: SQSClient; queueUrl: string }) {
    this.sqs = deps.sqs;
    this.queueUrl = deps.queueUrl;
  }

  async set(receiptHandle: string, seconds: number): Promise<void> {
    await this.sqs.send(
      new ChangeMessageVisibilityCommand({
        QueueUrl: this.queueUrl,
        ReceiptHandle: receiptHandle,
        VisibilityTimeout: seconds,
      }),
    );
  }
}
