#!/usr/bin/env bash
# Does the Lambda event source keep a visibility timeout that the function sets for its own message
# on a FIFO queue, and what does a failed message do to the others behind it in its group?
# (docs/deploy.md, "A delete that Kiro does not confirm"; design 5.5; issue 4v8fxyc0.)
#
# Run it against a running AWS Emulator, with the connection variables of its skill set (the
# AWS CLI reaches it) and `zip` and `node` installed:  ./run.sh
# It makes a FIFO queue (visibility timeout 30 s), a function (handler.mjs) and an event source
# mapping with batch size 1 and ReportBatchItemFailures, sends four messages, waits 40 seconds and
# prints each delivery with its time in seconds from the first send:
#   A  group g1, fails and sets its visibility to 5 s, twice
#   B  group g1, behind A
#   C  group g2
#   N  group g3, fails and sets nothing, once
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cp "$here/handler.mjs" "$work/index.mjs"
(cd "$work" && zip -q fn.zip index.mjs)

queue=$(aws sqs create-queue --queue-name "vt-$$.fifo" \
  --attributes FifoQueue=true,VisibilityTimeout=30,ContentBasedDeduplication=true \
  --query QueueUrl --output text)
logq=$(aws sqs create-queue --queue-name "vt-log-$$" --query QueueUrl --output text)
arn=$(aws sqs get-queue-attributes --queue-url "$queue" --attribute-names QueueArn \
  --query Attributes.QueueArn --output text)
fn="vt-$$"
aws lambda create-function --function-name "$fn" --runtime nodejs22.x --handler index.handler \
  --role arn:aws:iam::000000000000:role/r --zip-file "fileb://$work/fn.zip" --timeout 20 \
  --environment "Variables={QURL=$queue,LOGQ=$logq,AWS_ENDPOINT_URL=$AWS_ENDPOINT_URL}" \
  --query FunctionArn --output text >/dev/null
for _ in $(seq 30); do
  [ "$(aws lambda get-function --function-name "$fn" --query Configuration.State --output text)" = Active ] && break
  sleep 1
done
uuid=$(aws lambda create-event-source-mapping --function-name "$fn" --event-source-arn "$arn" \
  --batch-size 1 --function-response-types ReportBatchItemFailures --query UUID --output text)
for _ in $(seq 30); do
  [ "$(aws lambda get-event-source-mapping --uuid "$uuid" --query State --output text)" = Enabled ] && break
  sleep 1
done

t0=$(date +%s%3N)
send() { aws sqs send-message --queue-url "$queue" --message-group-id "$1" --message-body "$2" >/dev/null; }
send g1 '{"id":"A","fail":true,"vis":5,"times":3}'
send g1 '{"id":"B"}'
send g2 '{"id":"C"}'
send g3 '{"id":"N","fail":true,"times":2}'
sleep 40

for _ in 1 2 3 4 5 6; do
  aws sqs receive-message --queue-url "$logq" --max-number-of-messages 10 --wait-time-seconds 1 \
    --query 'Messages[].Body' --output text | tr '\t' '\n'
done | T0="$t0" node -e '
  const lines = require("node:fs").readFileSync(0, "utf8").split("\n").filter((l) => l.startsWith("{"));
  const rows = lines.map((l) => JSON.parse(l)).sort((a, b) => a.t - b.t);
  for (const r of rows) {
    const { t, ...rest } = r;
    console.log(((t - Number(process.env.T0)) / 1000).toFixed(1).padStart(5), JSON.stringify(rest));
  }'

aws lambda delete-event-source-mapping --uuid "$uuid" >/dev/null
aws lambda delete-function --function-name "$fn"
aws sqs delete-queue --queue-url "$queue"
aws sqs delete-queue --queue-url "$logq"
