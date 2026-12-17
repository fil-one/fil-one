// A terminal conversion and its lease are one transaction.
//
// If that transaction is lost after the record was written, a replay clears
// a lease that still names this conversion.

import {
  GetItemCommand,
  TransactWriteItemsCommand,
  UpdateItemCommand,
  type DynamoDBClient,
} from '@aws-sdk/client-dynamodb';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';

import { auditPut, storedAuditState, writeAudit } from './contract-conversion-record-audit.ts';
import type {
  ConversionAudit,
  ConversionRecord,
  ConversionState,
} from './contract-conversion-record.ts';
import { refuseConversion } from './contract-conversion-terms.ts';

const LEASE = 'CONTRACT_CONVERSION_LEASE';

export async function assertStoredTerminal(
  client: DynamoDBClient,
  tableName: string,
  record: ConversionRecord,
  kind: 'close' | 'resolve',
): Promise<void> {
  const actorId = record.state === 'closed' ? record.closedBy : record.resolvedBy;
  const at = record.state === 'closed' ? record.closedAt : record.resolvedAt;
  const outcome = record.state;
  if (!actorId || !at || !record.terminalOperationId) {
    refuseTerminalReplay(record, kind);
  }
  const audit: ConversionAudit = {
    orgId: record.orgId,
    conversionId: record.conversionId,
    previewHash: record.previewHash,
    requesterId: record.requesterId,
    kind,
    actorId,
    at,
    outcome,
    attempt: record.attempt,
    operationId: record.terminalOperationId,
    ...(kind === 'resolve' ? { approverId: actorId } : {}),
  };
  if ((await storedAuditState(client, tableName, audit)) !== 'match') {
    refuseTerminalReplay(record, kind);
  }
}

function refuseTerminalReplay(record: ConversionRecord, kind: 'close' | 'resolve'): never {
  refuseConversion(
    kind === 'close' ? 'not_safe_to_close' : 'resolve_not_failed',
    kind === 'close'
      ? 'The stored close does not match its audit.'
      : 'The stored resolve does not match its audit.',
    record.attempt,
  );
}

export async function finishStoredTerminal(
  client: DynamoDBClient,
  tableName: string,
  input: {
    orgId: string;
    conversionId: string;
    version: number;
    from: ConversionState;
    state: 'closed' | 'abandoned' | 'superseded' | 'succeeded';
    actorId: string;
    at: string;
    requireNothingWritten: boolean;
    closeDisposition?: 'nothing_applied' | 'cleaned_up';
    resolveResidual?: ConversionRecord['resolveResidual'];
    resolveResult?: ConversionRecord['resolveResult'];
    /** Written in the same transaction as the state change. A retry proves the stored one. */
    audit?: ConversionAudit;
  },
): Promise<TerminalProof | false> {
  try {
    await client.send(
      new TransactWriteItemsCommand({
        TransactItems: terminalItems(tableName, input),
      }),
    );
    return proofFrom(input);
  } catch (error) {
    if (!isCanceled(error)) throw error;
    return repairTerminal(client, tableName, input);
  }
}

export type TerminalProof = {
  actorId: string;
  at: string;
  operationId: string;
  written: boolean;
};

function proofFrom(input: {
  actorId: string;
  at: string;
  audit?: ConversionAudit;
  state: string;
}): TerminalProof {
  return {
    actorId: input.actorId,
    at: input.at,
    operationId: input.audit?.operationId ?? `${input.state}-${input.at}`,
    written: true,
  };
}

function terminalItems(
  tableName: string,
  input: {
    orgId: string;
    conversionId: string;
    version: number;
    from: ConversionState;
    state: 'closed' | 'abandoned' | 'superseded' | 'succeeded';
    actorId: string;
    at: string;
    requireNothingWritten: boolean;
    closeDisposition?: 'nothing_applied' | 'cleaned_up';
    resolveResidual?: ConversionRecord['resolveResidual'];
    resolveResult?: ConversionRecord['resolveResult'];
    audit?: ConversionAudit;
  },
): object[] {
  const items: object[] = [recordUpdate(tableName, input), leaseUpdate(tableName, input)];
  if (input.audit) items.push(auditPut(tableName, input.audit));
  return items;
}

function recordUpdate(
  tableName: string,
  input: {
    orgId: string;
    conversionId: string;
    version: number;
    from: ConversionState;
    state: ConversionState;
    actorId: string;
    at: string;
    requireNothingWritten: boolean;
    closeDisposition?: 'nothing_applied' | 'cleaned_up';
    resolveResidual?: ConversionRecord['resolveResidual'];
    resolveResult?: ConversionRecord['resolveResult'];
    audit?: ConversionAudit;
  },
) {
  const names: Record<string, string> = { '#version': 'version', '#state': 'state' };
  const operationId = input.audit?.operationId ?? `${input.state}-${input.at}`;
  const values: Record<string, unknown> = {
    ':seen': input.version,
    ':from': input.from,
    ':state': input.state,
    ':actor': input.actorId,
    ':at': input.at,
    ':next': input.version + 1,
    ':operation': operationId,
  };
  let condition = '#version = :seen AND #state = :from';
  if (input.requireNothingWritten) {
    condition += ' AND anythingWritten = :nothing AND outcomeUncertain = :certain';
    values[':nothing'] = false;
    values[':certain'] = false;
  }
  const actorField = input.state === 'closed' ? 'closedBy' : 'resolvedBy';
  const atField = input.state === 'closed' ? 'closedAt' : 'resolvedAt';
  let expression = `SET #state = :state, ${actorField} = :actor, ${atField} = :at, terminalOperationId = :operation, #version = :next`;
  if (input.closeDisposition) {
    values[':disposition'] = input.closeDisposition;
    expression += ', closeDisposition = :disposition';
  }
  if (input.resolveResidual) {
    values[':residual'] = input.resolveResidual;
    expression += ', resolveResidual = :residual';
  }
  if (input.resolveResult) {
    values[':result'] = input.resolveResult;
    expression += ', resolveResult = :result';
  }
  return {
    Update: {
      TableName: tableName,
      Key: marshall(recordKey(input.orgId, input.conversionId)),
      ConditionExpression: condition,
      UpdateExpression: expression,
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: marshall(values),
    },
  };
}

function leaseUpdate(tableName: string, input: { orgId: string; conversionId: string }) {
  return {
    Update: {
      TableName: tableName,
      Key: marshall({ pk: `ORG#${input.orgId}`, sk: LEASE }),
      ConditionExpression: 'conversionId = :id',
      UpdateExpression: 'SET conversionId = :none',
      ExpressionAttributeValues: marshall({ ':id': input.conversionId, ':none': '' }),
    },
  };
}

async function repairTerminal(
  client: DynamoDBClient,
  tableName: string,
  input: {
    orgId: string;
    conversionId: string;
    version: number;
    from: ConversionState;
    state: 'closed' | 'abandoned' | 'superseded' | 'succeeded';
    actorId: string;
    at: string;
    requireNothingWritten: boolean;
    closeDisposition?: 'nothing_applied' | 'cleaned_up';
    audit?: ConversionAudit;
  },
): Promise<TerminalProof | false> {
  const current = await readRecord(client, tableName, input.orgId, input.conversionId);
  if (!current) return false;
  if (current.state === input.state) return repairCommitted(client, tableName, current, input);
  if (current.version !== input.version || current.state !== input.from) return false;
  if (input.requireNothingWritten && (current.anythingWritten || current.outcomeUncertain)) {
    return false;
  }
  const lease = await readLease(client, tableName, input.orgId);
  if (lease?.conversionId !== input.conversionId) return false;
  try {
    await client.send(
      new TransactWriteItemsCommand({
        TransactItems: terminalItems(tableName, { ...input, version: current.version }),
      }),
    );
    return proofFrom(input);
  } catch (error) {
    if (!isCanceled(error)) throw error;
    const again = await readRecord(client, tableName, input.orgId, input.conversionId);
    if (!again || again.state !== input.state) return false;
    return repairCommitted(client, tableName, again, input);
  }
}

async function repairCommitted(
  client: DynamoDBClient,
  tableName: string,
  current: ConversionRecord,
  input: {
    orgId: string;
    conversionId: string;
    state: 'closed' | 'abandoned' | 'superseded' | 'succeeded';
    audit?: ConversionAudit;
  },
): Promise<TerminalProof | false> {
  const committed = committedProof(current, input.state);
  if (!committed || !input.audit) return false;
  const audit = { ...input.audit, ...committed, outcome: input.state, attempt: current.attempt };
  const found = await storedAuditState(client, tableName, audit);
  if (found === 'conflict') return false;
  if (found === 'missing') {
    await writeRepairAudit(client, tableName, audit);
    if ((await storedAuditState(client, tableName, audit)) !== 'match') return false;
  }
  await clearLease(client, tableName, input.orgId, input.conversionId);
  return committed;
}

function committedProof(
  current: ConversionRecord,
  state: 'closed' | 'abandoned' | 'superseded' | 'succeeded',
): TerminalProof | undefined {
  const actorId = state === 'closed' ? current.closedBy : current.resolvedBy;
  const at = state === 'closed' ? current.closedAt : current.resolvedAt;
  if (!actorId || !at || !current.terminalOperationId) return undefined;
  return { actorId, at, operationId: current.terminalOperationId, written: false };
}

async function writeRepairAudit(
  client: DynamoDBClient,
  tableName: string,
  audit: ConversionAudit | undefined,
): Promise<void> {
  if (!audit) return;
  await writeAudit(client, tableName, audit);
}

async function readLease(
  client: DynamoDBClient,
  tableName: string,
  orgId: string,
): Promise<{ conversionId?: string } | undefined> {
  const response = await client.send(
    new GetItemCommand({
      TableName: tableName,
      Key: marshall({ pk: `ORG#${orgId}`, sk: LEASE }),
      ConsistentRead: true,
    }),
  );
  if (!response.Item) return undefined;
  return unmarshall(response.Item) as { conversionId?: string };
}

async function clearLease(
  client: DynamoDBClient,
  tableName: string,
  orgId: string,
  conversionId: string,
): Promise<void> {
  try {
    await client.send(
      new UpdateItemCommand({
        TableName: tableName,
        Key: marshall({ pk: `ORG#${orgId}`, sk: LEASE }),
        ConditionExpression: 'conversionId = :id',
        UpdateExpression: 'SET conversionId = :none',
        ExpressionAttributeValues: marshall({ ':id': conversionId, ':none': '' }),
      }),
    );
  } catch (error) {
    if (isConditional(error)) return;
    throw error;
  }
}

function recordKey(orgId: string, conversionId: string) {
  return { pk: `ORG#${orgId}`, sk: `CONTRACT_CONVERSION#${conversionId}` };
}

async function readRecord(
  client: DynamoDBClient,
  tableName: string,
  orgId: string,
  conversionId: string,
): Promise<ConversionRecord | undefined> {
  const response = await client.send(
    new GetItemCommand({
      TableName: tableName,
      Key: marshall(recordKey(orgId, conversionId)),
      ConsistentRead: true,
    }),
  );
  if (!response.Item) return undefined;
  const record = unmarshall(response.Item) as ConversionRecord & { pk?: string; sk?: string };
  delete record.pk;
  delete record.sk;
  return record;
}

function isCanceled(error: unknown): boolean {
  return named(error, 'TransactionCanceledException');
}

function isConditional(error: unknown): boolean {
  return named(error, 'ConditionalCheckFailedException');
}

function named(error: unknown, name: string): boolean {
  return typeof error === 'object' && error !== null && 'name' in error && error.name === name;
}
