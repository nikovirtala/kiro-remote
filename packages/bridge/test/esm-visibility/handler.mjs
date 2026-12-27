/**
 * The function of the check in run.sh: a stand-in for the bridge's consumer on the AWS Emulator.
 * A message whose body says `fail` is reported in `batchItemFailures` (the way the consumer reports
 * a delete that Kiro did not confirm), after the function set its visibility timeout to `vis`
 * seconds when the body has one. Every delivery is logged to the queue named in LOGQ, with the time.
 * The runtime provides the AWS SDK.
 */
import { ChangeMessageVisibilityCommand, SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";

const sqs = new SQSClient({ endpoint: process.env.AWS_ENDPOINT_URL });
const log = (entry) =>
  sqs.send(
    new SendMessageCommand({
      QueueUrl: process.env.LOGQ,
      MessageBody: JSON.stringify({ t: Date.now(), ...entry }),
    }),
  );

export const handler = async (event) => {
  const failures = [];
  for (const record of event.Records) {
    const body = JSON.parse(record.body);
    await log({
      id: body.id,
      count: record.attributes.ApproximateReceiveCount,
      group: record.attributes.MessageGroupId,
    });
    // `times`: fail until this delivery.
    if (body.fail && Number(record.attributes.ApproximateReceiveCount) < (body.times ?? 99)) {
      if (body.vis) {
        await sqs.send(
          new ChangeMessageVisibilityCommand({
            QueueUrl: process.env.QURL,
            ReceiptHandle: record.receiptHandle,
            VisibilityTimeout: body.vis,
          }),
        );
        await log({ id: body.id, setVisibility: body.vis });
      }
      failures.push({ itemIdentifier: record.messageId });
      break;
    }
  }
  return { batchItemFailures: failures };
};
