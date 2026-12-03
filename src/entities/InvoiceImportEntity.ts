import { Entity } from './Entity';
import { DataType } from '@libs/enums';
import type { InvoiceReading } from '@libs/invoice-reading';
import type { Match, TotalsCheck } from '@libs/invoice-import';

export type ImportStatus = 'reading' | 'ready' | 'applying' | 'applied' | 'failed';

export type ImportFile = { key: string; mediaType: 'image/jpeg' | 'image/png' | 'image/webp' | 'application/pdf' };

/** What became of one line once saved: the product it made or changed, or why it could not. */
export type AppliedLine = { index: number; action: 'create' | 'update' | 'skip'; productId?: string; error?: string; /** The code given when the one asked for was taken. */ code?: string };

export interface IInvoiceImport {
  id: string;
  sk: string;
  dataType: DataType;
  status: ImportStatus;
  files: ImportFile[];
  reading?: InvoiceReading;
  /** One per line, in order: the product it most likely is, if any. */
  matches?: (Match | null)[];
  totals?: TotalsCheck;
  /** One per line: the net cost HT worked out from what was read, null when unreadable. */
  costs?: (number | null)[];
  /** One per line: the supplier's code, or one made from the name for a new product. */
  codes?: string[];
  error?: string;
  applied?: AppliedLine[];
  appliedAt?: string;
  createdBy?: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * A supplier invoice on its way into the catalogue.
 *
 * It lives from the upload to the last saved line: reading while the model
 * works, ready for review, applied once every line is saved. Lines already
 * saved are remembered, so saving again after a failed line never creates the
 * same product twice.
 */
export class InvoiceImportEntity extends Entity<IInvoiceImport> implements IInvoiceImport {
  readonly id: string;
  readonly sk: string;
  readonly dataType: DataType;
  status: ImportStatus;
  files: ImportFile[];
  reading?: InvoiceReading;
  matches?: (Match | null)[];
  totals?: TotalsCheck;
  costs?: (number | null)[];
  codes?: string[];
  error?: string;
  applied?: AppliedLine[];
  appliedAt?: string;
  createdBy?: string;
  createdAt: string;
  updatedAt: string;

  constructor(attr: Partial<IInvoiceImport>) {
    super(attr);
    this.id = (attr.id as string) ?? DataType.INVOICE_IMPORT;
    this.sk = attr.sk as string;
    this.dataType = DataType.INVOICE_IMPORT;
    this.status = attr.status ?? 'reading';
    this.files = attr.files ?? [];
    this.reading = attr.reading;
    this.matches = attr.matches;
    this.totals = attr.totals;
    this.costs = attr.costs;
    this.codes = attr.codes;
    this.error = attr.error;
    this.applied = attr.applied;
    this.appliedAt = attr.appliedAt;
    this.createdBy = attr.createdBy;
    this.createdAt = attr.createdAt as string;
    this.updatedAt = attr.updatedAt as string;
  }

  protected getIndexMap() {
    return { sihk: ['createdAt'] };
  }

  toPublicDTO(): Record<string, any> {
    const { tk, fk, fhk, sihk, sehk, searchKey, ...rest } = this.valueOf() as any;
    return { ...rest, id: String(this.sk).split('#')[1], status: this.status, applied: this.applied ?? [] };
  }
}
