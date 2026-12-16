// A preview and its lease are one transaction.
//
// A second preview of the same conversion replaces the previewed row only.
// Another conversion's lease is left alone.

import { TransactWriteItemsCommand, type DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { marshall } from '@aws-sdk/util-dynamodb';

import type { ConversionRecord } from './contract-conversion-record.ts';

const LEASE = 'CONTRACT_CONVERSION_LEASE';

export async function writePreviewRecord(
  client: DynamoDBClient,
  tableName: string,
  record: ConversionRecord,
): Promise<void> {
  const prior = record.version - 1;
  await client.send(
    new TransactWriteItemsCommand({
      TransactItems: [
        {
          Put: {
            TableName: tableName,
            Item: marshall(
              {
                pk: `ORG#${record.orgId}`,
                sk: `CONTRACT_CONVERSION#${record.conversionId}`,
                ...record,
              },
              { removeUndefinedValues: true },
            ),
            ConditionExpression:
              'attribute_not_exists(sk) OR (#state = :previewed AND version = :prior)',
            ExpressionAttributeNames: { '#state': 'state' },
            ExpressionAttributeValues: marshall({ ':previewed': 'previewed', ':prior': prior }),
          },
        },
        {
          Put: {
            TableName: tableName,
            Item: marshall({
              pk: `ORG#${record.orgId}`,
              sk: LEASE,
              conversionId: record.conversionId,
            }),
            ConditionExpression:
              'attribute_not_exists(pk) OR conversionId = :id OR conversionId = :none OR attribute_not_exists(conversionId)',
            ExpressionAttributeValues: marshall({ ':id': record.conversionId, ':none': '' }),
          },
        },
      ],
    }),
  );
}
