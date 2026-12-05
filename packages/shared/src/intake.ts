import { z } from 'zod';

const id = z.uuid();
const version = z.int().positive();
const timestamp = z.int().min(0).max(253402300799);
const userId = z.string().min(1).max(128);
const contactEmail = z.string().trim().max(254).pipe(z.email()).transform((value) => value.toLowerCase());

export function plainText(max: number, min = 1) {
  return z.string().trim().normalize().min(min).max(max).refine(
    (value) => !/[<>]/.test(value) && !Array.from(value).some((char) => {
      const code = char.charCodeAt(0);
      return (code < 32 && char !== '\n' && char !== '\t' && char !== '\r') || code === 127;
    }),
    { message: 'Plain text required' },
  );
}

export function phoneKey(phone: string) {
  return phone.trim().replace(/[ ().-]/g, '').replace(/^\+/, '');
}

const contactPhone = z.string().trim().max(40).refine(
  (value) => /^\+?[0-9 ().-]+$/.test(value) && /^[0-9]{7,15}$/.test(phoneKey(value)),
  { message: 'Enter a phone number containing 7 to 15 digits' },
);

const attributes = {
  name: plainText(120),
  companyEnabled: z.boolean(),
  utmEnabled: z.boolean(),
  consentText: plainText(1000),
  active: z.boolean(),
};
const record = { id, createdAt: timestamp, updatedAt: timestamp };

export const createSourceSchema = z.strictObject({
  ...attributes,
  companyEnabled: z.boolean().default(true),
  utmEnabled: z.boolean().default(false),
  active: z.boolean().default(false),
});
export const updateSourceSchema = z.strictObject(attributes).partial().extend({ version }).refine(
  (values) => Object.keys(values).some((field) => field !== 'version'),
  { message: 'At least one source field must change' },
);
export const sourceSchema = z.strictObject({ ...record, ...attributes, version });
export type Source = z.infer<typeof sourceSchema>;

export const publicFormSchema = z.strictObject({
  id,
  name: attributes.name,
  companyEnabled: z.boolean(),
  utmEnabled: z.boolean(),
  consentText: attributes.consentText,
  formVersion: version,
  siteKey: z.string().nullable(),
});

const utmValue = plainText(120);
export const utmSchema = z.strictObject({
  source: utmValue.optional(),
  medium: utmValue.optional(),
  campaign: utmValue.optional(),
  term: utmValue.optional(),
  content: utmValue.optional(),
});
export const publicLeadSchema = z.strictObject({
  name: plainText(160),
  email: contactEmail.nullish(),
  phone: contactPhone.nullish(),
  company: plainText(160).nullish(),
  subject: plainText(180),
  message: plainText(2000),
  utm: utmSchema.optional(),
  consent: z.literal(true),
  formVersion: version,
  turnstileToken: z.string().min(1).max(2048).optional(),
  website: z.string().max(120).optional(),
}).refine(({ email, phone }) => Boolean(email || phone), { message: 'Contact information is required' });

export function publicLeadData(input: z.infer<typeof publicLeadSchema>) {
  const { name, subject, message, consent, formVersion } = input;
  const { source, medium, campaign, term, content } = input.utm ?? {};
  return {
    name,
    email: input.email ?? null,
    phone: input.phone ?? null,
    company: input.company ?? null,
    subject,
    message,
    utm: { source, medium, campaign, term, content },
    consent,
    formVersion,
  };
}
export const acceptedLeadSchema = z.strictObject({ accepted: z.literal(true) });

export const leadStatuses = ['pending', 'processed', 'review'] as const;
export const leadStatusSchema = z.enum(leadStatuses);
export const leadSchema = z.strictObject({
  ...record,
  sourceId: id,
  name: z.string(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  company: z.string().nullable(),
  subject: z.string(),
  message: z.string(),
  utm: utmSchema,
  consentText: z.string(),
  formVersion: version,
  status: leadStatusSchema,
  clientId: id.nullable(),
  dealId: id.nullable(),
});
export type Lead = z.infer<typeof leadSchema>;

export const eventStatuses = ['queued', 'processing', 'completed', 'failed'] as const;
export const eventStatusSchema = z.enum(eventStatuses);
export const eventSchema = z.strictObject({
  ...record,
  type: z.literal('lead.received'),
  schemaVersion: z.literal(1),
  resourceId: id,
  correlationId: id,
  status: eventStatusSchema,
  attempts: z.int().nonnegative(),
  nextAttemptAt: timestamp,
  lastError: z.string().nullable(),
});
export type AutomationEvent = z.infer<typeof eventSchema>;

export const taskStatuses = ['open', 'in_progress', 'completed'] as const;
export const taskPriorities = ['low', 'normal', 'high', 'urgent'] as const;
export const taskStatusSchema = z.enum(taskStatuses);
export const taskPrioritySchema = z.enum(taskPriorities);

const taskFields = {
  title: plainText(200),
  description: plainText(2000, 0),
  status: taskStatusSchema,
  priority: taskPrioritySchema,
  assigneeId: userId.nullable(),
  clientId: id.nullable(),
  leadId: id.nullable(),
  dealId: id.nullable(),
  dueAt: timestamp.nullable(),
};
export const createTaskSchema = z.strictObject({
  ...taskFields,
  description: taskFields.description.default(''),
  status: taskStatusSchema.default('open'),
  priority: taskPrioritySchema.default('normal'),
  assigneeId: taskFields.assigneeId.default(null),
  clientId: taskFields.clientId.default(null),
  leadId: taskFields.leadId.default(null),
  dealId: taskFields.dealId.default(null),
  dueAt: taskFields.dueAt.default(null),
});
export const updateTaskSchema = z.strictObject(taskFields).partial().extend({ version }).refine(
  (values) => Object.keys(values).some((field) => field !== 'version'),
  { message: 'At least one task field must change' },
);
export const taskSchema = z.strictObject({
  ...record,
  ...taskFields,
  origin: z.enum(['manual', 'lead']),
  version,
});
export type Task = z.infer<typeof taskSchema>;

function list<S extends z.ZodType>(shape: S) {
  return z.strictObject({ items: z.array(shape), nextCursor: z.string().nullable() });
}
export const sourceListSchema = list(sourceSchema);
export const leadListSchema = list(leadSchema);
export const eventListSchema = list(eventSchema);
export const taskListSchema = list(taskSchema);
export const assigneesSchema = z.strictObject({ items: z.array(z.strictObject({ id: userId, name: z.string() })) });
export const intakeMetricsSchema = z.strictObject({
  accepted: z.int().nonnegative(),
  processed: z.int().nonnegative(),
  pending: z.int().nonnegative(),
  failed: z.int().nonnegative(),
  review: z.int().nonnegative(),
  createdDeals: z.int().nonnegative(),
  openTasks: z.int().nonnegative(),
  completedTasks: z.int().nonnegative(),
});
