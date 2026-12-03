import { z } from 'zod';

/** Photos for the assistant to read, and voice notes, recorded as WAV by the dashboard. */
export const ASSISTANT_MEDIA = ['image/jpeg', 'image/png', 'image/webp', 'audio/wav'] as const;

export const AssistantUploadSchema = z.object({
  mediaType: z.enum(ASSISTANT_MEDIA),
});

/** Only a key this API handed out: assistant/<person>/<id>.<ext>. Whose it is gets checked too. */
const key = z.string().regex(/^assistant\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.(jpg|png|webp|wav)$/);

export const SendAssistantMessageSchema = z
  .object({
    text: z.string().trim().max(2000).optional(),
    images: z.array(key).max(4).optional(),
    audio: z
      .object({
        key,
        /** About two minutes of speech: past that, a note should be split. */
        seconds: z.number().min(0).max(180).optional(),
      })
      .optional(),
  })
  .refine((m) => !!(m.text || m.images?.length || m.audio), { message: 'Message vide' });

export const AssistantActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('confirm'), messageSk: z.string().min(10).max(300), actionId: z.string().uuid() }),
  z.object({ type: z.literal('cancel'), messageSk: z.string().min(10).max(300), actionId: z.string().uuid() }),
  /** Starts a fresh conversation. */
  z.object({ type: z.literal('clear') }),
]);

export type SendAssistantMessageInput = z.infer<typeof SendAssistantMessageSchema>;
export type AssistantActionInput = z.infer<typeof AssistantActionSchema>;
