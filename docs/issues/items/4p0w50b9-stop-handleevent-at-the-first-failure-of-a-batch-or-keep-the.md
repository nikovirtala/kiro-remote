# Stop handleEvent at the first failure of a batch, or keep the batch size at 1

## Goal
handleEvent keeps the order of a FIFO group when a record fails, or the code says that it relies on a batch size of 1.

## Notes
Found in the review of pull request 97. LambdaConsumer.handleEvent goes on with the records after one that failed. The event source mapping has batch size 1 (packages/cdk/src/construct.ts), so it is harmless today; AWS says that a function on a FIFO queue should stop after the first failure and report it and the rest as failed. Either stop and report the rest as failures, or pin the batch size of 1 in a test of the construct and say so in the code.

## Done when
- handleEvent reports every record after a failure as failed without handling it, or a test of the construct pins batchSize 1
- A test
