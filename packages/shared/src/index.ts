import { z } from 'zod';

export const roles = ['owner', 'admin', 'manager', 'support', 'analyst', 'viewer', 'demo'] as const;
export const roleSchema = z.enum(roles);
export type Role = z.infer<typeof roleSchema>;

export const accessKeySchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const loginSchema = z.strictObject({ accessKey: accessKeySchema });

export const sessionSchema = z.strictObject({
  user: z.strictObject({ id: z.string(), displayName: z.string() }),
  organization: z.strictObject({ id: z.string(), name: z.string() }),
  role: roleSchema,
});
export type Session = z.infer<typeof sessionSchema>;

export const errorSchema = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
});

export const dealStages = ['new', 'qualified', 'proposal', 'won', 'lost'] as const;
export const dealStageSchema = z.enum(dealStages);
export type DealStage = z.infer<typeof dealStageSchema>;

const name = z.string().trim().min(1).max(160);
const email = z.string().trim().max(254).pipe(z.email()).transform((value) => value.toLowerCase());
const phone = z.string().trim().min(1).max(40);
const company = z.string().trim().min(1).max(160);
const title = z.string().trim().min(1).max(200);
const amount = z.int().min(0).max(1_000_000_000_000);
const id = z.uuid();
const version = z.int().positive();

const clientFields = {
  name,
  email: email.nullable(),
  phone: phone.nullable(),
  company: company.nullable(),
};

export const createClientSchema = z.strictObject({
  name,
  email: clientFields.email.optional(),
  phone: clientFields.phone.optional(),
  company: clientFields.company.optional(),
});

export const updateClientSchema = createClientSchema.partial().extend({ version }).refine(
  ({ name, email, phone, company }) => [name, email, phone, company].some((field) => field !== undefined),
  { message: 'At least one client field must change' },
);

const dealFields = { clientId: id, title, amount, stage: dealStageSchema };

export const createDealSchema = z.strictObject({
  ...dealFields,
  stage: dealStageSchema.default('new'),
});

export const updateDealSchema = z.strictObject(dealFields).partial().extend({ version }).refine(
  ({ clientId, title, amount, stage }) => [clientId, title, amount, stage].some((field) => field !== undefined),
  { message: 'At least one deal field must change' },
);

const recordFields = {
  id,
  version,
  createdAt: z.int().nonnegative(),
  updatedAt: z.int().nonnegative(),
};

export const clientSchema = z.strictObject({ ...recordFields, ...clientFields });
export const dealSchema = z.strictObject({ ...recordFields, ...dealFields, clientName: name });

export type Client = z.infer<typeof clientSchema>;
export type Deal = z.infer<typeof dealSchema>;

export const summarySchema = z.strictObject({
  clients: z.int().nonnegative(),
  deals: z.int().nonnegative(),
  byStage: z.record(dealStageSchema, z.int().nonnegative()),
});
export type Summary = z.infer<typeof summarySchema>;

export const clientListSchema = z.strictObject({
  items: z.array(clientSchema),
  nextCursor: z.string().nullable(),
});

export const dealListSchema = z.strictObject({
  items: z.array(dealSchema),
  nextCursor: z.string().nullable(),
});
