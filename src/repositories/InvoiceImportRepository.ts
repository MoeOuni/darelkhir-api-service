import { UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { DataType } from '@libs/enums';
import { getConfig } from '@libs/config';
import { Repository } from './Repository';
import { InvoiceImportEntity, type ImportStatus } from '@/entities/InvoiceImportEntity';

export class InvoiceImportRepository extends Repository<InvoiceImportEntity> {
  protected dataType = DataType.INVOICE_IMPORT;
  protected tableName = getConfig().catalogTableName;

  protected getEntity(attr: Record<string, any>): InvoiceImportEntity {
    return new InvoiceImportEntity(attr);
  }

  findByUuid(uuid: string): Promise<InvoiceImportEntity | null> {
    return this.findById(DataType.INVOICE_IMPORT, `${DataType.INVOICE_IMPORT}#${uuid}`);
  }

  /**
   * Moves an import on, only from the state it is expected to be in.
   *
   * Two taps on "Enregistrer", or two tablets on the same import, would
   * otherwise both save every line. The condition lets one through.
   */
  async claim(uuid: string, from: ImportStatus[], to: ImportStatus): Promise<boolean> {
    try {
      await this.client.send(new UpdateCommand({
        TableName: this.tableName,
        Key: { id: DataType.INVOICE_IMPORT, sk: `${DataType.INVOICE_IMPORT}#${uuid}` },
        UpdateExpression: 'SET #status = :to, #updatedAt = :now',
        ConditionExpression: from.map((_, i) => `#status = :from${i}`).join(' OR '),
        ExpressionAttributeNames: { '#status': 'status', '#updatedAt': 'updatedAt' },
        ExpressionAttributeValues: {
          ':to': to,
          ':now': new Date().toISOString(),
          ...Object.fromEntries(from.map((s, i) => [`:from${i}`, s])),
        },
      }));
      return true;
    } catch (err) {
      if ((err as { name?: string })?.name === 'ConditionalCheckFailedException') return false;
      throw err;
    }
  }
}
