import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe } from 'vitest';
import { MemoryStore } from '../../src/stores/memory.js';
import { SqliteStore } from '../../src/stores/sqlite.js';
import { storeContract } from './store-contract.js';

describe('MemoryStore contract', () => {
  storeContract(async () => {
    const store = new MemoryStore();
    await store.init();
    return store;
  });
});

describe('SqliteStore contract', () => {
  let n = 0;
  const dir = mkdtempSync(join(tmpdir(), 'porcelain-test-'));
  storeContract(async () => {
    const store = new SqliteStore(join(dir, `t${n++}.db`));
    await store.init();
    return store;
  });
});

// DynamoStore runs against DynamoDB Local when an endpoint is provided:
//   PORCELAIN_TEST_DYNAMO=http://localhost:8000 npm test
const dynamoEndpoint = process.env['PORCELAIN_TEST_DYNAMO'];

describe.skipIf(!dynamoEndpoint)('DynamoStore contract (DynamoDB Local)', () => {
  let n = 0;
  storeContract(async () => {
    const { DynamoDBClient, CreateTableCommand } = await import('@aws-sdk/client-dynamodb');
    const { DynamoStore } = await import('../../src/stores/dynamo.js');
    const client = new DynamoDBClient({
      endpoint: dynamoEndpoint,
      region: 'local',
      credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
    });
    const table = `porcelain-test-${Date.now()}-${n++}`;
    await client.send(
      new CreateTableCommand({
        TableName: table,
        BillingMode: 'PAY_PER_REQUEST',
        AttributeDefinitions: [
          { AttributeName: 'pk', AttributeType: 'S' },
          { AttributeName: 'sk', AttributeType: 'S' },
          { AttributeName: 'gsi1pk', AttributeType: 'S' },
          { AttributeName: 'gsi1sk', AttributeType: 'S' },
        ],
        KeySchema: [
          { AttributeName: 'pk', KeyType: 'HASH' },
          { AttributeName: 'sk', KeyType: 'RANGE' },
        ],
        GlobalSecondaryIndexes: [
          {
            IndexName: 'gsi1',
            KeySchema: [
              { AttributeName: 'gsi1pk', KeyType: 'HASH' },
              { AttributeName: 'gsi1sk', KeyType: 'RANGE' },
            ],
            Projection: { ProjectionType: 'ALL' },
          },
        ],
      }),
    );
    const store = new DynamoStore(table, 'local', client);
    await store.init();
    return store;
  });
});
