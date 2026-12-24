import { isDeepStrictEqual } from "node:util"
import { MongoServerError, type CreateIndexesOptions, type Db } from "mongodb"
import { accountSchema, type Principal, type Vendor } from "../../../packages/core/src/model.ts"
import { invoiceStatuses } from "../../../packages/core/src/workflow.ts"

export const demoTenant = "maple-ridge"
export const demoPrincipals = {
  operator: { id: `${demoTenant}-operator`, role: "operator" },
  approver: { id: `${demoTenant}-approver`, role: "approver" },
  secondApprover: { id: `${demoTenant}-approver-2`, role: "approver" },
  agent: { id: `${demoTenant}-agent`, role: "agent" },
} as const
export const SECURITY_EVENT_TTL_SECONDS = 90 * 24 * 60 * 60

const collectionNames = ["principals", "vendors", "invoices", "security_events"]
const invoiceValidator = {
  $jsonSchema: {
    bsonType: "object",
    required: ["tenant", "revision", "status", "events", "sourceHash"],
    properties: {
      tenant: { bsonType: "string" },
      revision: { bsonType: "number", minimum: 0 },
      status: { enum: [...invoiceStatuses] },
      events: { bsonType: "array" },
    },
  },
}
type IndexSpec = {
  collection: string
  key: Record<string, 1 | -1>
  options: Pick<CreateIndexesOptions, "unique" | "partialFilterExpression" | "expireAfterSeconds">
}
const indexes: IndexSpec[] = [
  { collection: "invoices", key: { tenant: 1, submissionKey: 1 }, options: { unique: true } },
  { collection: "invoices", key: { tenant: 1, createdAt: -1, _id: -1 }, options: {} },
  { collection: "invoices", key: { tenant: 1, status: 1 }, options: {} },
  {
    collection: "invoices",
    key: { tenant: 1, "proposal.vendorId": 1, "proposal.invoiceNumber": 1 },
    options: {
      unique: true,
      partialFilterExpression: { "proposal.invoiceNumber": { $type: "string" } },
    },
  },
  { collection: "vendors", key: { tenant: 1, name: 1 }, options: { unique: true } },
  {
    collection: "security_events",
    key: { at: 1 },
    options: { expireAfterSeconds: SECURITY_EVENT_TTL_SECONDS },
  },
]
const indexName = (key: IndexSpec["key"]) =>
  Object.entries(key)
    .map(([field, direction]) => `${field}_${direction}`)
    .join("_")

/** Create or upgrade collections, validation rules, and indexes. Run by `pnpm seed`, not the API. */
export async function initializeDatabase(db: Db): Promise<void> {
  for (const name of collectionNames) {
    if (!(await db.listCollections({ name }).hasNext())) await db.createCollection(name)
  }
  await db.command({
    collMod: "invoices",
    validator: invoiceValidator,
    validationLevel: "strict",
    validationAction: "error",
  })
  for (const { collection, key, options } of indexes) {
    try {
      await db.collection(collection).createIndex(key, options)
    } catch (error) {
      const canRebuild =
        options.expireAfterSeconds !== undefined &&
        error instanceof MongoServerError &&
        error.code === 85
      if (!canRebuild) throw error
      await db.collection(collection).dropIndex(indexName(key))
      await db.collection(collection).createIndex(key, options)
    }
  }
}

/** Refuse to serve unless the database already has the rules and identities this build relies on. */
export async function verifyDatabase(db: Db): Promise<void> {
  const problems: string[] = []
  const collections = new Map(
    (await db.listCollections().toArray()).map((entry) => [
      entry.name,
      "options" in entry ? entry.options : undefined,
    ]),
  )
  for (const name of collectionNames)
    if (!collections.has(name)) problems.push(`collection ${name} is missing`)
  const invoiceOptions = collections.get("invoices")
  if (
    collections.has("invoices") &&
    (!isDeepStrictEqual(invoiceOptions?.validator, invoiceValidator) ||
      invoiceOptions?.validationLevel !== "strict" ||
      invoiceOptions?.validationAction !== "error")
  )
    problems.push("invoices validation rules are out of date")
  for (const { collection, key, options } of indexes) {
    if (!collections.has(collection)) continue
    const found = (await db.collection(collection).indexes()).find((index) =>
      isDeepStrictEqual(Object.entries(index.key), Object.entries(key)),
    )
    if (
      !found ||
      Boolean(found.unique) !== Boolean(options.unique) ||
      found.expireAfterSeconds !== options.expireAfterSeconds ||
      !isDeepStrictEqual(found.partialFilterExpression, options.partialFilterExpression)
    )
      problems.push(`index ${collection}.${indexName(key)} is missing or out of date`)
  }
  const principals = db.collection<Principal>("principals")
  for (const { id, role } of Object.values(demoPrincipals))
    if (!(await principals.findOne({ _id: id, tenant: demoTenant, role })))
      problems.push(`principal ${id} is missing`)
  if (problems.length > 0)
    throw new Error(
      `Database is not ready: ${problems.join("; ")}. Run pnpm seed, then start again`,
    )
}

export async function seedDatabase(db: Db): Promise<void> {
  for (const { id, role } of Object.values(demoPrincipals)) {
    const principal: Principal = {
      _id: id,
      id,
      tenant: demoTenant,
      role,
      enabled: true,
      policyRevision: 1,
      fence: 0,
      sessionEpoch: 0,
    }
    await db
      .collection<Principal>("principals")
      .updateOne({ _id: principal._id }, { $setOnInsert: principal }, { upsert: true })
  }
  const vendors: Vendor[] = [
    {
      _id: "cedar-supply",
      tenant: demoTenant,
      name: "Cedar Supply Co.",
      account: accountSchema.parse("CA-DEMO-001-0042"),
      contactRef: "cedar-finance",
      contactName: "Alex Chen / Accounts",
      contactPhone: "+1 (416) 555-0142",
      revision: 1,
      fence: 0,
    },
    {
      _id: "northline-electric",
      tenant: demoTenant,
      name: "Northline Electric",
      account: accountSchema.parse("CA-DEMO-002-0086"),
      contactRef: "northline-finance",
      contactName: "Sam Patel / Office",
      contactPhone: "+1 (416) 555-0186",
      revision: 1,
      fence: 0,
    },
  ]
  for (const vendor of vendors)
    await db
      .collection<Vendor>("vendors")
      .updateOne({ _id: vendor._id }, { $setOnInsert: vendor }, { upsert: true })
}
