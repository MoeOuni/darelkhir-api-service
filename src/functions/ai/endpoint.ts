import { Context } from 'aws-lambda';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { z } from 'zod';
import { middleware, ExtendedEvent } from '@libs/middleware';
import { byRoute } from '@libs/route';
import { getConfig } from '@libs/config';
import { requirePermission } from '@libs/auth/authorize';
import { IdGenerator } from '@/utils/IdGenerator';
import { defaultTurnDeps, isTurnJob, runTurn } from '@libs/assistant/turn';
import { ApplyImportSchema, IMPORT_MEDIA, ImportIdSchema, StartImportSchema } from '@/schemas/import.schema';
import { AssistantActionSchema, SendAssistantMessageSchema } from '@/schemas/assistant.schema';
import { apply, getImport, isReadJob, runRead, startImport } from './imports';
import { act, getThread, loadObject, sendMessage, staffGrant } from './assistant';
import { QuickSaleSchema, quickSaleRoute } from './quick-sale';

/**
 * The AI features, in one function: a supplier invoice read into products,
 * and the shop assistant with the counter sale its cards confirm.
 *
 * One function rather than three because the stack sits close to the 500
 * resources CloudFormation allows, and each function costs five on top of its
 * routes. Each route keeps its own permission, validation and journal entry;
 * the background work — reading an invoice, writing a reply — is this same
 * function invoked by itself.
 */

const s3 = new S3Client({});

const EXTENSION = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf', 'audio/wav': 'wav' } as const;

const UploadSchema = z.discriminatedUnion('purpose', [
  z.object({ purpose: z.literal('import'), mediaType: z.enum(IMPORT_MEDIA) }),
  z.object({ purpose: z.literal('assistant'), mediaType: z.enum(['image/jpeg', 'image/png', 'image/webp', 'audio/wav']) }),
]);

/**
 * A link to put one file in the bucket. Invoice pages go under imports/, for
 * whoever may import invoices; photos and voice notes under the person's own
 * assistant/ folder, which only they can send from.
 */
const uploadUrl = async (event: ExtendedEvent) => {
  const input = event.body as z.infer<typeof UploadSchema>;
  let key: string;
  if (input.purpose === 'import') {
    await requirePermission(event.user, 'products.import');
    key = `imports/${IdGenerator.generate()}.${EXTENSION[input.mediaType]}`;
  } else {
    await staffGrant(event);
    key = `assistant/${event.user!.sub}/${IdGenerator.generate()}.${EXTENSION[input.mediaType]}`;
  }
  const url = await getSignedUrl(s3, new PutObjectCommand({ Bucket: getConfig().s3BucketName, Key: key, ContentType: input.mediaType }), { expiresIn: 300 });
  return { statusCode: 200, body: JSON.stringify({ message: 'Upload URL created', data: { uploadUrl: url, key, expiresIn: 300 } }) };
};

const staff = { auth: true, cors: true } as const;
const id = { pathParameters: ImportIdSchema };

const http = byRoute({
  'POST /ai/upload-url': middleware({ ...staff, validation: { body: UploadSchema } })(uploadUrl),

  // Supplier invoices: creating products and changing prices and stock in one
  // go, so its own permission, given to the owner and kept from a counter hand.
  'POST /imports': middleware({ ...staff, requires: 'products.import', validation: { body: StartImportSchema } })(startImport),
  'GET /imports/{id}': middleware({ ...staff, requires: 'products.import', validation: id })(getImport),
  'POST /imports/{id}/apply': middleware({ ...staff, requires: 'products.import', audit: { action: 'product.import', entityType: 'product' }, validation: { ...id, body: ApplyImportSchema } })(apply),

  // The assistant: every staff member, each within their own role.
  'POST /assistant/messages': middleware({ ...staff, validation: { body: SendAssistantMessageSchema } })(sendMessage),
  'GET /assistant/thread': middleware(staff)(getThread),
  'POST /assistant/actions': middleware({ ...staff, validation: { body: AssistantActionSchema } })(act),

  // The counter sale the assistant's cards confirm: it issues an invoice, so
  // it is held to the permission that does.
  'POST /orders/quick-sale': middleware({ ...staff, requires: 'orders.confirm', audit: { action: 'order.quick_sale', entityType: 'order' }, validation: { body: QuickSaleSchema } })(quickSaleRoute),
});

export const handler = async (event: any, context: Context) => {
  if (isReadJob(event)) return runRead(event);
  if (isTurnJob(event)) return runTurn(event, defaultTurnDeps(loadObject));
  return http(event, context);
};
